#!/usr/bin/env node

import { execSync, spawnSync } from 'child_process';
import { existsSync } from 'fs';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);

const colors = {
  reset: '\x1b[0m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  cyan: '\x1b[36m',
  dim: '\x1b[2m',
};

function log(message, color = 'reset') {
  console.log(`${colors[color]}${message}${colors.reset}`);
}

function checkCommand(cmd) {
  try {
    execSync(`which ${cmd}`, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function runCommand(cmd, description) {
  log(`  → ${description}...`, 'dim');
  try {
    execSync(cmd, { stdio: 'inherit' });
    return true;
  } catch (error) {
    return false;
  }
}

async function main() {
  log('\n🔍 VRT MCP Setup\n', 'cyan');

  let allGood = true;

  // Check Node.js version
  const nodeVersion = process.version;
  const majorVersion = parseInt(nodeVersion.slice(1).split('.')[0]);
  if (majorVersion >= 18) {
    log(`✓ Node.js ${nodeVersion}`, 'green');
  } else {
    log(`✗ Node.js ${nodeVersion} (requires >= 18)`, 'red');
    allGood = false;
  }

  // Check odiff
  log('\nChecking odiff...', 'dim');
  if (checkCommand('odiff')) {
    log('✓ odiff installed', 'green');
  } else {
    log('⚠ odiff not found, installing...', 'yellow');
    if (runCommand('npm install -g odiff-bin', 'Installing odiff-bin globally')) {
      log('✓ odiff installed', 'green');
    } else {
      log('✗ Failed to install odiff. Try manually: npm install -g odiff-bin', 'red');
      allGood = false;
    }
  }

  // Check Playwright browsers
  log('\nChecking Playwright Chromium...', 'dim');
  try {
    const playwrightPath = require.resolve('playwright');
    const browsersPath = playwrightPath.replace(/node_modules\/playwright\/.*/, 'node_modules/playwright/.local-browsers');

    // Try to check if chromium is installed by running playwright
    const result = spawnSync('npx', ['playwright', 'install', '--dry-run', 'chromium'], {
      encoding: 'utf-8',
      stdio: 'pipe'
    });

    // If dry-run suggests installation needed, or we can't determine, try to install
    if (result.status !== 0 || !existsSync(browsersPath)) {
      log('⚠ Chromium browser may not be installed, installing...', 'yellow');
      if (runCommand('npx playwright install chromium', 'Installing Playwright Chromium')) {
        log('✓ Playwright Chromium installed', 'green');
      } else {
        log('✗ Failed to install Chromium. Try manually: npx playwright install chromium', 'red');
        allGood = false;
      }
    } else {
      log('✓ Playwright Chromium available', 'green');
    }
  } catch (error) {
    log('⚠ Installing Playwright Chromium...', 'yellow');
    if (runCommand('npx playwright install chromium', 'Installing Playwright Chromium')) {
      log('✓ Playwright Chromium installed', 'green');
    } else {
      log('✗ Failed to install Chromium', 'red');
      allGood = false;
    }
  }

  // Check FIGMA_TOKEN
  log('\nChecking environment...', 'dim');
  if (process.env.FIGMA_TOKEN) {
    log('✓ FIGMA_TOKEN is set', 'green');
  } else {
    log('⚠ FIGMA_TOKEN not set (optional, needed for Figma source)', 'yellow');
  }

  // Summary
  log('\n' + '─'.repeat(40), 'dim');
  if (allGood) {
    log('✓ Setup complete! VRT MCP is ready to use.\n', 'green');
  } else {
    log('⚠ Setup completed with warnings. Check errors above.\n', 'yellow');
  }

  // Usage hint
  log('Usage:', 'cyan');
  log('  Add to Claude Desktop config:', 'dim');
  log(`
  {
    "mcpServers": {
      "vrt": {
        "command": "node",
        "args": ["${process.cwd()}/dist/index.js"],
        "env": {
          "FIGMA_TOKEN": "your-token-here"
        }
      }
    }
  }
`, 'dim');
}

main().catch(console.error);
