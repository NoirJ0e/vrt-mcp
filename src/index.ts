#!/usr/bin/env node

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { chromium, Browser, Page } from "playwright";
import { execSync, spawn } from "child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { v4 as uuidv4 } from "uuid";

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

// Session management
const sessions = new Map<string, { dir: string; designPath?: string }>();

function getSessionDir(sessionId?: string): { id: string; dir: string } {
  const id = sessionId || uuidv4().slice(0, 8);

  if (!sessions.has(id)) {
    const dir = join("/tmp", `vrt-${id}`);
    mkdirSync(dir, { recursive: true });
    sessions.set(id, { dir });
  }

  return { id, dir: sessions.get(id)!.dir };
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

// Capture screenshot using Playwright
async function captureScreenshot(
  url: string,
  outputPath: string,
  viewport: { width: number; height: number } = { width: 1920, height: 1080 },
  waitFor?: string
): Promise<void> {
  let browser: Browser | null = null;

  try {
    browser = await chromium.launch({ headless: true });
    const page: Page = await browser.newPage();
    await page.setViewportSize(viewport);
    await page.goto(url, { waitUntil: "networkidle" });

    if (waitFor) {
      await page.waitForSelector(waitFor, { timeout: 10000 });
    }

    // Wait a bit for any animations
    await page.waitForTimeout(500);

    await page.screenshot({ path: outputPath, fullPage: false });
  } finally {
    if (browser) {
      await browser.close();
    }
  }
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

// MCP Server setup
const server = new Server(
  {
    name: "vrt-mcp",
    version: "1.0.0",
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
Returns diff percentage and path to diff image for AI feedback loop.

Workflow:
1. Provide design source (Figma or local file path)
2. Tool captures page screenshot
3. Compares using odiff
4. Returns diff result with percentage and diff image path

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
              description: "CSS selector to wait for before capturing",
            },
            antialiasing: {
              type: "boolean",
              description: "Enable antialiasing tolerance in odiff",
              default: false,
            },
          },
          required: ["page_url", "design_source"],
        },
      },
    ],
  };
});

// Handle tool calls
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  if (request.params.name !== "vrt_compare") {
    throw new Error(`Unknown tool: ${request.params.name}`);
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

    // Step 1: Get design reference
    if (!args.skip_design_fetch || !existsSync(designPath)) {
      if (args.design_source.type === "figma") {
        if (!args.design_source.file_key || !args.design_source.node_id) {
          throw new Error("Figma source requires file_key and node_id");
        }
        await fetchFigmaDesign(
          args.design_source.file_key,
          args.design_source.node_id,
          designPath,
          args.design_source.scale || 2
        );
      } else if (args.design_source.type === "file") {
        if (!args.design_source.path || !existsSync(args.design_source.path)) {
          throw new Error(`Design file not found: ${args.design_source.path}`);
        }
        // Copy to session dir
        const content = readFileSync(args.design_source.path);
        writeFileSync(designPath, content);
      }
    }

    // Step 2: Determine viewport size
    let viewport: { width: number; height: number };
    let viewportSource: string;

    if (args.viewport && args.viewport.width && args.viewport.height) {
      // Use explicit viewport if provided
      viewport = args.viewport;
      viewportSource = "explicit";
    } else if (args.auto_match_viewport !== false) {
      // Auto-match design dimensions (default behavior)
      const designDimensions = getImageDimensions(designPath);
      viewport = designDimensions;
      viewportSource = "auto-matched from design";
    } else {
      // Fallback to default
      viewport = { width: 1920, height: 1080 };
      viewportSource = "default";
    }

    // Step 3: Capture screenshot
    await captureScreenshot(
      args.page_url,
      screenshotPath,
      viewport,
      args.wait_for_selector
    );

    // Step 4: Run comparison
    const thresholdDecimal = (args.threshold || 1) / 100;
    const result = runOdiff(
      designPath,
      screenshotPath,
      diffPath,
      thresholdDecimal,
      args.antialiasing || false
    );

    // Step 5: Return result
    const response = {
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
      },
      message: result.match
        ? `Images match within threshold. Viewport: ${viewport.width}x${viewport.height} (${viewportSource})`
        : `Diff: ${result.diffPercentage.toFixed(2)}% (${result.pixelCount} pixels). Viewport: ${viewport.width}x${viewport.height} (${viewportSource}). Review ${diffPath} for visual differences.`,
    };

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
