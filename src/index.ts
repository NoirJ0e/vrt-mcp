#!/usr/bin/env node

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { chromium, Browser, Page } from "playwright";
import { execSync } from "child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, statSync, rmSync } from "fs";
import { join } from "path";
import { v4 as uuidv4 } from "uuid";
import sharp from "sharp";

// Types for pre_actions
type PreAction = {
  type: 'click' | 'scroll' | 'type' | 'wait';
  selector?: string;
  value?: string | number;
};

// Types for analysis
type AnalysisSeverity = 'minor' | 'moderate' | 'major';
type Analysis = {
  likely_causes: string[];
  severity: AnalysisSeverity;
};

// Types for cache info
type CacheInfo = {
  design_cached: boolean;
  cache_path: string;
  created_at: string;
};

// Get PNG image dimensions from file header
function getImageDimensions(filePath: string): { width: number; height: number } {
  const buffer = readFileSync(filePath);

  // PNG signature: 89 50 4E 47 0D 0A 1A 0A
  // IHDR chunk starts at byte 8: 4 bytes length + 4 bytes "IHDR" + 4 bytes width + 4 bytes height
  if (buffer[0] !== 0x89 || buffer[1] !== 0x50 || buffer[2] !== 0x4e || buffer[3] !== 0x47) {
    throw new Error("Not a valid PNG file");
  }

  // Width is at bytes 16-19, Height is at bytes 20-23 (big-endian)
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);

  return { width, height };
}

// Session management with enhanced metadata
const sessions = new Map<string, { dir: string; designPath?: string; createdAt: Date; figmaScale?: number }>();

function getSessionDir(sessionId?: string): { id: string; dir: string; createdAt: Date; figmaScale?: number } {
  const id = sessionId || uuidv4().slice(0, 8);

  if (!sessions.has(id)) {
    const dir = join("/tmp", `vrt-${id}`);
    mkdirSync(dir, { recursive: true });
    const createdAt = new Date();
    sessions.set(id, { dir, createdAt });
  }

  const session = sessions.get(id)!;
  return { id, dir: session.dir, createdAt: session.createdAt, figmaScale: session.figmaScale };
}

function setSessionFigmaScale(sessionId: string, scale: number): void {
  const session = sessions.get(sessionId);
  if (session) {
    session.figmaScale = scale;
  }
}

// Check if odiff is installed
function checkOdiff(): boolean {
  try {
    execSync("which odiff", { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

// Fetch design from Figma API
async function fetchFigmaDesign(
  fileKey: string,
  nodeId: string,
  outputPath: string,
  scale: number = 2
): Promise<void> {
  const token = process.env.FIGMA_TOKEN;
  if (!token) {
    throw new Error("FIGMA_TOKEN environment variable not set");
  }

  const encodedNodeId = nodeId.replace(":", "%3A");
  const apiUrl = `https://api.figma.com/v1/images/${fileKey}?ids=${encodedNodeId}&scale=${scale}&format=png`;

  const response = await fetch(apiUrl, {
    headers: { "X-Figma-Token": token },
  });

  if (!response.ok) {
    throw new Error(`Figma API error: ${response.status} ${response.statusText}`);
  }

  const data = await response.json();
  const imageUrl = data.images?.[nodeId];

  if (!imageUrl) {
    throw new Error(`No image found for node ${nodeId}`);
  }

  const imageResponse = await fetch(imageUrl);
  const buffer = Buffer.from(await imageResponse.arrayBuffer());
  writeFileSync(outputPath, buffer);
}

// Execute pre-actions on page
async function executePreActions(page: Page, actions: PreAction[]): Promise<string[]> {
  const warnings: string[] = [];

  for (const action of actions) {
    try {
      switch (action.type) {
        case 'click':
          if (!action.selector) {
            warnings.push(`click action missing selector, skipped`);
            continue;
          }
          await page.click(action.selector, { timeout: 5000 });
          break;

        case 'scroll':
          if (action.selector) {
            const element = await page.$(action.selector);
            if (element) {
              await element.scrollIntoViewIfNeeded();
            } else {
              warnings.push(`scroll: element not found: ${action.selector}`);
            }
          } else if (typeof action.value === 'number') {
            await page.evaluate((scrollY) => window.scrollTo(0, scrollY), action.value);
          } else {
            warnings.push(`scroll action needs selector or value (number), skipped`);
          }
          break;

        case 'type':
          if (!action.selector || typeof action.value !== 'string') {
            warnings.push(`type action needs selector and string value, skipped`);
            continue;
          }
          await page.fill(action.selector, action.value);
          break;

        case 'wait':
          if (typeof action.value === 'number') {
            await page.waitForTimeout(action.value);
          } else if (typeof action.value === 'string') {
            await page.waitForSelector(action.value, { timeout: 10000 });
          } else {
            warnings.push(`wait action needs value (number for ms or string for selector), skipped`);
          }
          break;

        default:
          warnings.push(`unknown action type: ${(action as any).type}`);
      }
    } catch (error: any) {
      warnings.push(`action ${action.type} failed: ${error.message}`);
    }
  }

  return warnings;
}

// Capture screenshot using Playwright with enhanced options
async function captureScreenshot(
  url: string,
  outputPath: string,
  options: {
    viewport?: { width: number; height: number };
    deviceScaleFactor?: number;
    waitFor?: string;
    waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' | 'commit';
    retryCount?: number;
    retryDelay?: number;
    cropToElement?: string;
    preActions?: PreAction[];
  } = {}
): Promise<{ warnings: string[] }> {
  const {
    viewport = { width: 1920, height: 1080 },
    deviceScaleFactor = 1,
    waitFor,
    waitUntil = 'networkidle',
    retryCount = 1,
    retryDelay = 1000,
    cropToElement,
    preActions,
  } = options;

  let browser: Browser | null = null;
  const warnings: string[] = [];
  let lastError: Error | null = null;

  const maxRetries = Math.min(Math.max(retryCount, 1), 3); // Clamp to 1-3

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      browser = await chromium.launch({ headless: true });
      const context = await browser.newContext({
        viewport,
        deviceScaleFactor,
      });
      const page: Page = await context.newPage();
      await page.goto(url, { waitUntil });

      // Execute pre-actions if provided
      if (preActions && preActions.length > 0) {
        const actionWarnings = await executePreActions(page, preActions);
        warnings.push(...actionWarnings);
      }

      // Wait for selector with graceful degradation
      if (waitFor) {
        try {
          await page.waitForSelector(waitFor, { timeout: 10000 });
        } catch (selectorError: any) {
          warnings.push(`wait_for_selector '${waitFor}' failed: ${selectorError.message}. Continuing anyway.`);
        }
      }

      // Wait a bit for any animations
      await page.waitForTimeout(500);

      // Capture screenshot (element or full viewport)
      if (cropToElement) {
        const element = await page.$(cropToElement);
        if (element) {
          await element.screenshot({ path: outputPath });
        } else {
          warnings.push(`crop_to_element '${cropToElement}' not found, capturing full viewport`);
          await page.screenshot({ path: outputPath, fullPage: false });
        }
      } else {
        await page.screenshot({ path: outputPath, fullPage: false });
      }

      // Success - break out of retry loop
      lastError = null;
      break;
    } catch (error: any) {
      lastError = error;
      if (attempt < maxRetries) {
        warnings.push(`Attempt ${attempt} failed: ${error.message}. Retrying in ${retryDelay}ms...`);
        await new Promise(resolve => setTimeout(resolve, retryDelay));
      }
    } finally {
      if (browser) {
        await browser.close();
        browser = null;
      }
    }
  }

  if (lastError) {
    throw lastError;
  }

  return { warnings };
}

// Run odiff comparison
function runOdiff(
  designPath: string,
  screenshotPath: string,
  diffPath: string,
  threshold: number = 0.01,
  antialiasing: boolean = false
): { match: boolean; diffPercentage: number; pixelCount: number } {
  const args = [designPath, screenshotPath, diffPath, "--threshold", threshold.toString()];
  if (antialiasing) {
    args.push("--antialiasing");
  }

  try {
    const output = execSync(`odiff ${args.join(" ")} 2>&1`, { encoding: "utf-8" });
    // Success - images match
    return { match: true, diffPercentage: 0, pixelCount: 0 };
  } catch (error: any) {
    // odiff exits with code 1 when images differ
    const output = error.stdout || error.message || "";

    // Parse output like: "Different pixels: 1234 (1.23%)"
    const percentMatch = output.match(/\((\d+\.?\d*)%\)/);
    const pixelMatch = output.match(/Different pixels:\s*(\d+)/);

    const diffPercentage = percentMatch ? parseFloat(percentMatch[1]) : -1;
    const pixelCount = pixelMatch ? parseInt(pixelMatch[1]) : -1;

    return { match: false, diffPercentage, pixelCount };
  }
}

// Generate smart analysis based on diff percentage
function generateAnalysis(diffPercentage: number, viewport: { width: number; height: number }, designDimensions?: { width: number; height: number }): Analysis | undefined {
  if (diffPercentage < 5) {
    return undefined; // Minor diff, no analysis needed
  }

  const likelyCauses: string[] = [];
  let severity: AnalysisSeverity = 'minor';

  if (diffPercentage >= 90) {
    severity = 'major';
    likelyCauses.push("Page may not have loaded completely - consider using wait_for_selector or wait_until='networkidle'");
    likelyCauses.push("The page content might be significantly different from the design");
  } else if (diffPercentage >= 50) {
    severity = 'major';
    likelyCauses.push("Major layout differences detected");
  } else if (diffPercentage >= 20) {
    severity = 'moderate';
    likelyCauses.push("Moderate visual differences - check for dynamic content or timing issues");
  } else {
    severity = 'minor';
    likelyCauses.push("Minor visual differences - could be font rendering or anti-aliasing");
  }

  // Check viewport mismatch
  if (designDimensions &&
      (viewport.width !== designDimensions.width || viewport.height !== designDimensions.height)) {
    likelyCauses.push(`Viewport mismatch: screenshot ${viewport.width}x${viewport.height} vs design ${designDimensions.width}x${designDimensions.height}`);
    if (severity === 'minor') severity = 'moderate';
  }

  return { likely_causes: likelyCauses, severity };
}

// Generate side-by-side comparison image
async function generateSideBySideImage(
  designPath: string,
  screenshotPath: string,
  diffPath: string,
  outputPath: string
): Promise<void> {
  const design = sharp(designPath);
  const screenshot = sharp(screenshotPath);

  const [designMeta, screenshotMeta] = await Promise.all([
    design.metadata(),
    screenshot.metadata(),
  ]);

  // Determine common height
  const height = Math.max(designMeta.height || 0, screenshotMeta.height || 0);
  const designWidth = designMeta.width || 0;
  const screenshotWidth = screenshotMeta.width || 0;

  // Prepare images with consistent height
  const designResized = await sharp(designPath)
    .resize({ height, fit: 'contain', background: { r: 255, g: 255, b: 255, alpha: 1 } })
    .toBuffer();

  const screenshotResized = await sharp(screenshotPath)
    .resize({ height, fit: 'contain', background: { r: 255, g: 255, b: 255, alpha: 1 } })
    .toBuffer();

  let diffResized: Buffer;
  if (existsSync(diffPath)) {
    diffResized = await sharp(diffPath)
      .resize({ height, fit: 'contain', background: { r: 255, g: 255, b: 255, alpha: 1 } })
      .toBuffer();
  } else {
    // Create empty placeholder if no diff
    diffResized = await sharp({
      create: { width: screenshotWidth, height, channels: 4, background: { r: 200, g: 200, b: 200, alpha: 1 } }
    }).png().toBuffer();
  }

  // Get resized dimensions
  const [d, s, df] = await Promise.all([
    sharp(designResized).metadata(),
    sharp(screenshotResized).metadata(),
    sharp(diffResized).metadata(),
  ]);

  const totalWidth = (d.width || 0) + (s.width || 0) + (df.width || 0);

  // Composite horizontally: design | screenshot | diff
  await sharp({
    create: {
      width: totalWidth,
      height,
      channels: 4,
      background: { r: 255, g: 255, b: 255, alpha: 1 },
    },
  })
    .composite([
      { input: designResized, left: 0, top: 0 },
      { input: screenshotResized, left: d.width || 0, top: 0 },
      { input: diffResized, left: (d.width || 0) + (s.width || 0), top: 0 },
    ])
    .png()
    .toFile(outputPath);
}

// MCP Server setup
const server = new Server(
  {
    name: "vrt-mcp",
    version: "1.2.0",
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

// List available tools
server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: "vrt_compare",
        description: `Visual regression test: compare a page screenshot against a design reference.
Captures screenshot of URL, compares with Figma design or local image using odiff.
Returns diff percentage, path to diff image, and analysis for AI feedback loop.

Workflow:
1. Provide design source (Figma or local file path)
2. Tool captures page screenshot (with optional pre-actions)
3. Compares using odiff
4. Returns diff result with percentage, diff image, and diagnostic analysis

Features:
- Retry with configurable wait strategy
- Pre-actions (click, scroll, type, wait) before capture
- Crop to specific element
- Side-by-side comparison image
- Smart analysis for high diff percentages

Use session_id to reuse cached design across iterations.`,
        inputSchema: {
          type: "object",
          properties: {
            page_url: {
              type: "string",
              description: "URL of the page to capture screenshot from",
            },
            design_source: {
              type: "object",
              description: "Design reference source",
              properties: {
                type: {
                  type: "string",
                  enum: ["figma", "file"],
                  description: "Source type: 'figma' for Figma API, 'file' for local path",
                },
                file_key: {
                  type: "string",
                  description: "Figma file key (required if type is 'figma')",
                },
                node_id: {
                  type: "string",
                  description: "Figma node ID (required if type is 'figma')",
                },
                path: {
                  type: "string",
                  description: "Local file path (required if type is 'file')",
                },
                scale: {
                  type: "number",
                  description: "Figma export scale (1-4, default: 2)",
                  default: 2,
                },
              },
              required: ["type"],
            },
            viewport: {
              type: "object",
              description: "Browser viewport size. If not provided, auto-matches design image dimensions.",
              properties: {
                width: { type: "number" },
                height: { type: "number" },
              },
            },
            auto_match_viewport: {
              type: "boolean",
              description: "Automatically set viewport to match design image dimensions. Default: true when viewport not specified.",
              default: true,
            },
            threshold: {
              type: "number",
              description: "Diff threshold percentage (default: 1 means 1%)",
              default: 1,
            },
            session_id: {
              type: "string",
              description: "Session ID for caching. Reuse to skip re-fetching design.",
            },
            skip_design_fetch: {
              type: "boolean",
              description: "Skip fetching design, use cached version from session",
              default: false,
            },
            wait_for_selector: {
              type: "string",
              description: "CSS selector to wait for before capturing (graceful degradation on failure)",
            },
            antialiasing: {
              type: "boolean",
              description: "Enable antialiasing tolerance in odiff",
              default: false,
            },
            wait_until: {
              type: "string",
              enum: ["load", "domcontentloaded", "networkidle", "commit"],
              description: "Page load strategy (default: 'networkidle')",
              default: "networkidle",
            },
            retry_count: {
              type: "number",
              description: "Number of retry attempts (1-3, default: 1)",
              default: 1,
            },
            retry_delay: {
              type: "number",
              description: "Delay between retries in ms (default: 1000)",
              default: 1000,
            },
            crop_to_element: {
              type: "string",
              description: "CSS selector of element to crop screenshot to",
            },
            pre_actions: {
              type: "array",
              description: "Actions to perform before capturing screenshot",
              items: {
                type: "object",
                properties: {
                  type: {
                    type: "string",
                    enum: ["click", "scroll", "type", "wait"],
                    description: "Action type",
                  },
                  selector: {
                    type: "string",
                    description: "CSS selector for click/type/scroll actions",
                  },
                  value: {
                    oneOf: [{ type: "string" }, { type: "number" }],
                    description: "Value for type (string), scroll (number for Y position), or wait (number for ms, string for selector)",
                  },
                },
                required: ["type"],
              },
            },
            generate_side_by_side: {
              type: "boolean",
              description: "Generate a side-by-side comparison image (design | screenshot | diff)",
              default: false,
            },
          },
          required: ["page_url", "design_source"],
        },
      },
      {
        name: "vrt_session_info",
        description: `Query or manage VRT sessions and cache.
Use to inspect cached designs, list active sessions, or clean up old sessions.`,
        inputSchema: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["list", "get", "clear", "clear_all"],
              description: "Action: 'list' all sessions, 'get' specific session info, 'clear' specific session, 'clear_all' sessions",
            },
            session_id: {
              type: "string",
              description: "Session ID (required for 'get' and 'clear' actions)",
            },
          },
          required: ["action"],
        },
      },
    ],
  };
});

// Handle tool calls
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const toolName = request.params.name;

  // Handle vrt_session_info tool
  if (toolName === "vrt_session_info") {
    const args = request.params.arguments as {
      action: 'list' | 'get' | 'clear' | 'clear_all';
      session_id?: string;
    };

    try {
      switch (args.action) {
        case 'list': {
          const sessionList = Array.from(sessions.entries()).map(([id, data]) => {
            const designExists = existsSync(join(data.dir, 'design.png'));
            return {
              session_id: id,
              cache_path: data.dir,
              design_cached: designExists,
              created_at: data.createdAt.toISOString(),
            };
          });
          return {
            content: [{
              type: "text",
              text: JSON.stringify({ success: true, sessions: sessionList }, null, 2),
            }],
          };
        }

        case 'get': {
          if (!args.session_id) {
            throw new Error("session_id required for 'get' action");
          }
          const session = sessions.get(args.session_id);
          if (!session) {
            return {
              content: [{
                type: "text",
                text: JSON.stringify({ success: false, error: `Session '${args.session_id}' not found` }),
              }],
            };
          }
          const designPath = join(session.dir, 'design.png');
          const designExists = existsSync(designPath);
          const files = existsSync(session.dir) ? readdirSync(session.dir) : [];
          return {
            content: [{
              type: "text",
              text: JSON.stringify({
                success: true,
                session: {
                  session_id: args.session_id,
                  cache_path: session.dir,
                  design_cached: designExists,
                  created_at: session.createdAt.toISOString(),
                  files,
                },
              }, null, 2),
            }],
          };
        }

        case 'clear': {
          if (!args.session_id) {
            throw new Error("session_id required for 'clear' action");
          }
          const session = sessions.get(args.session_id);
          if (session && existsSync(session.dir)) {
            rmSync(session.dir, { recursive: true, force: true });
          }
          sessions.delete(args.session_id);
          return {
            content: [{
              type: "text",
              text: JSON.stringify({ success: true, message: `Session '${args.session_id}' cleared` }),
            }],
          };
        }

        case 'clear_all': {
          let cleared = 0;
          for (const [id, data] of sessions.entries()) {
            if (existsSync(data.dir)) {
              rmSync(data.dir, { recursive: true, force: true });
            }
            cleared++;
          }
          sessions.clear();
          return {
            content: [{
              type: "text",
              text: JSON.stringify({ success: true, message: `Cleared ${cleared} sessions` }),
            }],
          };
        }

        default:
          throw new Error(`Unknown action: ${args.action}`);
      }
    } catch (error: any) {
      return {
        content: [{
          type: "text",
          text: JSON.stringify({ success: false, error: error.message }),
        }],
      };
    }
  }

  // Handle vrt_compare tool
  if (toolName !== "vrt_compare") {
    throw new Error(`Unknown tool: ${toolName}`);
  }

  const args = request.params.arguments as {
    page_url: string;
    design_source: {
      type: "figma" | "file";
      file_key?: string;
      node_id?: string;
      path?: string;
      scale?: number;
    };
    viewport?: { width: number; height: number };
    auto_match_viewport?: boolean;
    threshold?: number;
    session_id?: string;
    skip_design_fetch?: boolean;
    wait_for_selector?: string;
    antialiasing?: boolean;
    wait_until?: 'load' | 'domcontentloaded' | 'networkidle' | 'commit';
    retry_count?: number;
    retry_delay?: number;
    crop_to_element?: string;
    pre_actions?: PreAction[];
    generate_side_by_side?: boolean;
  };

  // Check odiff installation
  if (!checkOdiff()) {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            success: false,
            error: "odiff not installed. Install with: npm install -g odiff-bin",
          }),
        },
      ],
    };
  }

  try {
    // Get or create session
    const session = getSessionDir(args.session_id);
    const designPath = join(session.dir, "design.png");
    const screenshotPath = join(session.dir, "screenshot.png");
    const diffPath = join(session.dir, "diff.png");
    const sideBySidePath = join(session.dir, "side-by-side.png");

    const warnings: string[] = [];

    // Step 1: Get design reference
    let designWasCached = existsSync(designPath);
    let figmaScale: number | undefined = session.figmaScale;

    if (!args.skip_design_fetch || !designWasCached) {
      if (args.design_source.type === "figma") {
        if (!args.design_source.file_key || !args.design_source.node_id) {
          throw new Error("Figma source requires file_key and node_id");
        }
        figmaScale = args.design_source.scale || 2;
        await fetchFigmaDesign(
          args.design_source.file_key,
          args.design_source.node_id,
          designPath,
          figmaScale
        );
        setSessionFigmaScale(session.id, figmaScale);
        designWasCached = false;
      } else if (args.design_source.type === "file") {
        if (!args.design_source.path || !existsSync(args.design_source.path)) {
          throw new Error(`Design file not found: ${args.design_source.path}`);
        }
        // Copy to session dir
        const content = readFileSync(args.design_source.path);
        writeFileSync(designPath, content);
        designWasCached = false;
        figmaScale = undefined; // Not from Figma
      }
    }

    // Step 2: Determine viewport size
    let viewport: { width: number; height: number };
    let viewportSource: string;
    let designDimensions: { width: number; height: number } | undefined;

    if (args.viewport && args.viewport.width && args.viewport.height) {
      // Use explicit viewport if provided
      viewport = args.viewport;
      viewportSource = "explicit";
      designDimensions = getImageDimensions(designPath);
    } else if (args.auto_match_viewport !== false) {
      // Auto-match design dimensions (default behavior)
      designDimensions = getImageDimensions(designPath);

      // For Figma sources, divide by scale to get original design dimensions
      if (figmaScale && figmaScale > 1) {
        viewport = {
          width: Math.round(designDimensions.width / figmaScale),
          height: Math.round(designDimensions.height / figmaScale),
        };
        viewportSource = `auto-matched from design (${designDimensions.width}x${designDimensions.height} / scale=${figmaScale})`;
      } else {
        viewport = designDimensions;
        viewportSource = "auto-matched from design";
      }
    } else {
      // Fallback to default
      viewport = { width: 1920, height: 1080 };
      viewportSource = "default";
      designDimensions = getImageDimensions(designPath);
    }

    // Step 3: Capture screenshot with enhanced options
    const captureResult = await captureScreenshot(args.page_url, screenshotPath, {
      viewport,
      deviceScaleFactor: figmaScale || 1,
      waitFor: args.wait_for_selector,
      waitUntil: args.wait_until,
      retryCount: args.retry_count,
      retryDelay: args.retry_delay,
      cropToElement: args.crop_to_element,
      preActions: args.pre_actions,
    });
    warnings.push(...captureResult.warnings);

    // Step 4: Run comparison
    const thresholdDecimal = (args.threshold || 1) / 100;
    const result = runOdiff(
      designPath,
      screenshotPath,
      diffPath,
      thresholdDecimal,
      args.antialiasing || false
    );

    // Step 5: Generate analysis for high diff percentages
    const analysis = generateAnalysis(result.diffPercentage, viewport, designDimensions);

    // Step 6: Generate side-by-side image if requested or diff is significant
    let sideBySideGenerated = false;
    if (args.generate_side_by_side || (result.diffPercentage >= 5 && !result.match)) {
      try {
        await generateSideBySideImage(designPath, screenshotPath, diffPath, sideBySidePath);
        sideBySideGenerated = true;
      } catch (e: any) {
        warnings.push(`Failed to generate side-by-side image: ${e.message}`);
      }
    }

    // Step 7: Build cache info
    const cacheInfo: CacheInfo = {
      design_cached: designWasCached,
      cache_path: session.dir,
      created_at: session.createdAt.toISOString(),
    };

    // Step 8: Return result
    const response: any = {
      success: true,
      session_id: session.id,
      match: result.match,
      diff_percentage: result.diffPercentage,
      threshold: args.threshold || 1,
      passed: result.match || result.diffPercentage <= (args.threshold || 1),
      viewport: {
        width: viewport.width,
        height: viewport.height,
        source: viewportSource,
      },
      files: {
        design: designPath,
        screenshot: screenshotPath,
        diff: result.match ? null : diffPath,
        side_by_side: sideBySideGenerated ? sideBySidePath : null,
      },
      cache_info: cacheInfo,
      message: result.match
        ? `Images match within threshold. Viewport: ${viewport.width}x${viewport.height} (${viewportSource})`
        : `Diff: ${result.diffPercentage.toFixed(2)}% (${result.pixelCount} pixels). Viewport: ${viewport.width}x${viewport.height} (${viewportSource}). Review ${diffPath} for visual differences.`,
    };

    // Add analysis if present
    if (analysis) {
      response.analysis = analysis;
    }

    // Add warnings if any
    if (warnings.length > 0) {
      response.warnings = warnings;
    }

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(response, null, 2),
        },
      ],
    };
  } catch (error: any) {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            success: false,
            error: error.message,
          }),
        },
      ],
    };
  }
});

// Start server
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("VRT MCP Server running on stdio");
}

main().catch(console.error);
