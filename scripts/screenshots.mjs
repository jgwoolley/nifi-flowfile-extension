// Regenerates the README screenshots in media/ by driving a real VS Code with this extension loaded from source.
//
//   npm run screenshots                      dark theme
//   npm run screenshots -- --theme=light     light theme (files get a "-light" suffix)
//   npm run screenshots -- --theme=both
//   SCREENSHOT_THEME=both npm run screenshots
//
// On Linux without a display: xvfb-run -a -s "-screen 0 2560x1600x24" npm run screenshots (the window is 1280x800 at 2x)
import { createRequire } from 'node:module';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { downloadAndUnzipVSCode } from '@vscode/test-electron';
import { _electron as electron } from 'playwright-core';

// Pinned so the output is reproducible; bump deliberately.
const VSCODE_VERSION = '1.143.1';
const WINDOW = { width: 1280, height: 800 };
const TIMEOUT = 30_000;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpDir = path.join(root, '.tmp');
const samplesDir = path.join(tmpDir, 'samples');
const mediaDir = path.join(root, 'media');

const THEMES = { dark: 'Default Dark Modern', light: 'Default Light Modern' };

function parseThemes() {
  const arg = process.argv.find((a) => a.startsWith('--theme='))?.slice('--theme='.length);
  const choice = arg ?? process.env.SCREENSHOT_THEME ?? 'dark';
  if (choice === 'both') {
    return ['dark', 'light'];
  }
  if (!(choice in THEMES)) {
    throw new Error(`Unknown theme '${choice}'. Use dark, light or both.`);
  }
  return [choice];
}

// ---------------------------------------------------------------------------
// Sample data
// ---------------------------------------------------------------------------

async function writeSamples() {
  const require = createRequire(import.meta.url);
  // Reuse the extension's own serializer (compiled by `npm run compile`).
  const { serializeFlowFileStream } = require(path.join(root, 'dist', 'utils.js'));
  const encoder = new TextEncoder();

  const orders = [
    { id: 1001, customer: 'Acme Corp', total: 249.5, status: 'shipped' },
    { id: 1002, customer: 'Globex', total: 89.99, status: 'pending' },
    { id: 1003, customer: 'Initech', total: 1320, status: 'delivered' }
  ];
  const records = orders.map((order, i) => ({
    attributes: [
      ['filename', `order-${order.id}.json`],
      ['path', './orders/2025/'],
      ['uuid', `3f2b8c1e-7a4d-4e0b-9c55-0d1e2f3a4b5${i}`],
      ['mime.type', 'application/json']
    ],
    contentBytes: encoder.encode(JSON.stringify(order, null, 2))
  }));

  await mkdir(samplesDir, { recursive: true });
  await writeFile(path.join(samplesDir, 'orders.flowfile'), serializeFlowFileStream(records));
  await writeFile(path.join(samplesDir, 'orders-flow.json'), JSON.stringify(flowDefinition(), null, 2));
}

function flowDefinition() {
  const bundle = { group: 'org.apache.nifi', artifact: 'nifi-standard-nar', version: '2.0.0' };
  const processor = (identifier, name, type, x, y, period) => ({
    identifier,
    name,
    type: `org.apache.nifi.processors.standard.${type}`,
    bundle,
    position: { x, y },
    schedulingStrategy: 'TIMER_DRIVEN',
    schedulingPeriod: period,
    scheduledState: 'RUNNING',
    properties: {}
  });
  const connection = (identifier, source, destination, relationship) => ({
    identifier,
    source: { id: source, type: 'PROCESSOR', groupId: 'root' },
    destination: { id: destination, type: 'PROCESSOR', groupId: 'root' },
    selectedRelationships: [relationship]
  });
  return {
    flowContents: {
      identifier: 'root',
      name: 'Order Ingest',
      componentType: 'PROCESS_GROUP',
      processors: [
        processor('p-generate', 'Generate Orders', 'GenerateFlowFile', 0, 0, '30 sec'),
        processor('p-attrs', 'Set Order Attributes', 'UpdateAttribute', 440, 0, '0 sec'),
        processor('p-route', 'Route By Status', 'RouteOnAttribute', 440, 210, '0 sec'),
        processor('p-put', 'Write Orders', 'PutFile', 0, 210, '0 sec')
      ],
      connections: [
        connection('c1', 'p-generate', 'p-attrs', 'success'),
        connection('c2', 'p-attrs', 'p-route', 'success'),
        connection('c3', 'p-route', 'p-put', 'shipped')
      ],
      processGroups: [],
      labels: []
    }
  };
}

// ---------------------------------------------------------------------------
// UI helpers
// ---------------------------------------------------------------------------

async function writeSettings(userDataDir, theme) {
  const userDir = path.join(userDataDir, 'User');
  await mkdir(userDir, { recursive: true });
  const settings = {
    'workbench.colorTheme': THEMES[theme],
    'editor.minimap.enabled': false,
    'workbench.startupEditor': 'none',
    'telemetry.telemetryLevel': 'off',
    'update.mode': 'none',
    'workbench.statusBar.visible': false,
    'workbench.activityBar.location': 'hidden',
    'workbench.tips.enabled': false,
    'workbench.layoutControl.enabled': false,
    'window.commandCenter': false,
    'security.workspace.trust.enabled': false,
    'extensions.ignoreRecommendations': true,
    'chat.disableAIFeatures': true,
    // The repo itself is a git repository, which would otherwise raise a toast about the samples folder.
    'git.enabled': false,
    'git.openRepositoryInParentFolders': 'never',
    'breadcrumbs.enabled': false,
    // No Chat view or title bar entry. (Don't set window.zoomLevel: it skews Playwright's clip coordinates.)
    'workbench.secondarySideBar.defaultVisibility': 'hidden',
    'chat.commandCenter.enabled': false
  };
  await writeFile(path.join(userDir, 'settings.json'), JSON.stringify(settings, null, 2));
}

class ScreenshotError extends Error {}

function createSession(page) {
  /** Fail with a clear message and a debug screenshot (outside media/) instead of saving a bad image. */
  async function fail(what, cause) {
    const debugFile = path.join(tmpDir, `failure-${Date.now()}.png`);
    await page.screenshot({ path: debugFile }).catch(() => undefined);
    const detail = cause instanceof Error ? `\n  ${cause.message.split('\n')[0]}` : '';
    throw new ScreenshotError(`Expected UI element did not appear: ${what}.${detail}\n  Debug screenshot: ${debugFile}`);
  }

  async function waitFor(what, locator) {
    try {
      await locator.first().waitFor({ state: 'visible', timeout: TIMEOUT });
    } catch (error) {
      await fail(what, error);
    }
  }

  /** Polls a predicate until it is truthy. */
  async function waitUntil(what, predicate) {
    const deadline = Date.now() + TIMEOUT;
    while (Date.now() < deadline) {
      if (await predicate().catch(() => false)) {
        return;
      }
      await page.waitForTimeout(200);
    }
    await fail(what);
  }

  const quickInput = () => page.locator('.quick-input-widget');

  async function closeQuickInput(what) {
    await waitUntil(`${what} to close`, async () => !(await quickInput().isVisible()));
  }

  async function openPalette(query) {
    // A keypress sent while a previous quick input is still closing is lost, so retry once.
    for (let attempt = 1; ; attempt++) {
      await page.keyboard.press('F1');
      const input = page.locator('.quick-input-widget input.input');
      await waitFor('command palette input', input);
      await input.fill(`>${query}`);
      const row = page.locator('.quick-input-list .monaco-list-row', { hasText: query });
      try {
        await row.first().waitFor({ state: 'visible', timeout: attempt === 1 ? 5_000 : TIMEOUT });
        return;
      } catch (error) {
        if (attempt > 1) {
          await fail(`command palette entry '${query}'`, error);
        }
        await page.keyboard.press('Escape');
        await closeQuickInput('command palette');
      }
    }
  }

  async function runCommand(query) {
    await openPalette(query);
    await page.keyboard.press('Enter');
    await closeQuickInput('command palette');
  }

  async function quickOpen(fileName) {
    await page.keyboard.press('Control+P');
    const input = page.locator('.quick-input-widget input.input');
    await waitFor('quick open input', input);
    await input.fill(fileName);
    await waitFor(`quick open entry '${fileName}'`, page.locator('.quick-input-list .monaco-list-row', { hasText: fileName }));
    await page.keyboard.press('Enter');
    await closeQuickInput('quick open');
    await waitFor(`editor tab '${fileName}'`, page.locator('.tabs-container .tab', { hasText: fileName }));
  }

  /** The content of the visible custom editor, which lives in nested webview iframes. */
  const webview = () => page.frameLocator('iframe.webview:visible').frameLocator('iframe#active-frame');

  /** Screenshot of the editor part from its top edge down to `bottom` (page coordinates). */
  async function saveEditorClip(file, bottom) {
    await clearNotifications();
    const editor = await page.locator('.part.editor').boundingBox();
    if (!editor) {
      await fail('editor part');
    }
    const height = Math.min(editor.height, bottom - editor.y);
    await page.screenshot({
      path: file,
      type: 'png',
      clip: { x: editor.x, y: editor.y, width: editor.width, height }
    });
    console.log(`  saved ${path.relative(root, file)}`);
  }

  /** Dismiss any toast so it cannot end up in a screenshot. */
  async function clearNotifications() {
    const toast = page.locator('.notification-toast');
    if ((await toast.count()) === 0) {
      return;
    }
    await runCommand('Clear All Notifications');
    await waitUntil('notification toasts to clear', async () => (await toast.count()) === 0);
  }

  return { clearNotifications, waitFor, waitUntil, openPalette, runCommand, quickOpen, webview, saveEditorClip };
}

// ---------------------------------------------------------------------------
// Capture
// ---------------------------------------------------------------------------

async function capture(executablePath, theme) {
  const suffix = theme === 'light' ? '-light' : '';
  const out = (name) => path.join(mediaDir, `${name}${suffix}.png`);
  const userDataDir = path.join(tmpDir, 'user-data', theme);
  const extensionsDir = path.join(tmpDir, 'extensions', theme);
  await rm(userDataDir, { recursive: true, force: true });
  await rm(extensionsDir, { recursive: true, force: true });
  await mkdir(extensionsDir, { recursive: true });
  await writeSettings(userDataDir, theme);

  console.log(`Capturing ${theme} theme`);
  const app = await electron.launch({
    executablePath,
    args: [
      samplesDir,
      `--extensionDevelopmentPath=${root}`,
      `--user-data-dir=${userDataDir}`,
      `--extensions-dir=${extensionsDir}`,
      '--disable-workspace-trust',
      '--skip-welcome',
      '--skip-release-notes',
      '--disable-updates',
      '--force-device-scale-factor=2',
      '--no-sandbox',
      '--disable-gpu'
    ]
  });

  try {
    const page = await app.firstWindow();
    await app.evaluate(({ BrowserWindow }, size) => {
      const win = BrowserWindow.getAllWindows()[0];
      win.unmaximize();
      win.setFullScreen(false);
      win.setContentSize(size.width, size.height);
      win.center();
    }, WINDOW);
    const ui = createSession(page);
    // Measured in the main process, where the window size is authoritative.
    await ui.waitUntil(`window size ${WINDOW.width}x${WINDOW.height}`, async () => {
      const [width, height] = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getContentSize());
      return Math.abs(width - WINDOW.width) <= 2 && Math.abs(height - WINDOW.height) <= 2;
    });

    await ui.waitFor('workbench', page.locator('.monaco-workbench'));
    // Hide the explorer so the editor gets the full width.
    if (await page.locator('.part.sidebar').isVisible()) {
      await page.keyboard.press('Control+B');
    }
    await ui.waitUntil('side bar to hide', async () => !(await page.locator('.part.sidebar').isVisible()));
    // The secondary side bar (Chat) can still open on first launch.
    if (await page.locator('.part.auxiliarybar').isVisible()) {
      await ui.runCommand('Toggle Secondary Side Bar Visibility');
    }
    await ui.waitUntil('secondary side bar to hide', async () => !(await page.locator('.part.auxiliarybar').isVisible()));

    // 1. Multi-record editor.
    await ui.quickOpen('orders.flowfile');
    const editor = ui.webview();
    await ui.waitFor("'Attributes' heading", editor.getByRole('heading', { name: 'Attributes' }));
    await ui.waitUntil('3 records in the record selector', async () => (await editor.locator('#record-select option').count()) === 3);
    await ui.waitUntil('attribute rows', async () => (await editor.locator('.attribute-row').count()) === 4);
    await ui.waitFor('main editor content', editor.locator('main'));
    const mainBox = async () => {
      const box = await editor.locator('main').boundingBox();
      if (!box) {
        throw new ScreenshotError('Editor content has no bounding box.');
      }
      return box.y + box.height + 16;
    };
    await ui.saveEditorClip(out('Screenshot01'), await mainBox());

    // 2. Command palette.
    await ui.openPalette('NiFi: Create FlowFile v3');
    await page.waitForTimeout(800);
    const widget = await page.locator('.quick-input-widget').boundingBox();
    if (!widget) {
      throw new ScreenshotError('Command palette has no bounding box.');
    }
    const pad = 24;
    const clip = {
      x: Math.max(0, widget.x - pad),
      y: Math.max(0, widget.y - pad),
      width: Math.min(WINDOW.width - Math.max(0, widget.x - pad), widget.width + pad * 2),
      height: widget.height + pad * 2
    };
    await page.screenshot({ path: out('Screenshot02'), type: 'png', clip });
    console.log(`  saved ${path.relative(root, out('Screenshot02'))}`);
    await page.keyboard.press('Escape');
    await ui.waitUntil('command palette to close', async () => !(await page.locator('.quick-input-widget').isVisible()));

    // 3. Validation error: add a duplicate 'filename' attribute, then validate.
    await editor.locator('#add-attribute').click();
    const rows = editor.locator('.attribute-row');
    await rows.last().locator('input').nth(0).fill('filename');
    await rows.last().locator('input').nth(1).fill('duplicate.json');
    await editor.locator('#validate').click();
    await ui.waitFor('duplicate attribute validation error', editor.locator('#validation-list li', { hasText: 'duplicate attribute key' }));
    await ui.saveEditorClip(out('Screenshot03'), await mainBox());
    // The edit made the FlowFile dirty; revert it so closing editors below doesn't stop at a save prompt.
    await ui.runCommand('File: Revert File');
    await ui.waitUntil('FlowFile editor to be clean', async () => (await page.locator('.tab.active.dirty').count()) === 0);

    // 4. Flow definition canvas.
    await ui.quickOpen('orders-flow.json');
    await ui.runCommand('NiFi: Open Flow Definition as Canvas');
    const canvas = ui.webview();
    // Leave only the canvas tab open (the raw JSON tab is not interesting).
    await ui.runCommand('Close Other Editors in Group');
    await ui.waitFor('canvas processors', canvas.locator('#canvas .node.processor'));
    await ui.waitUntil('4 processors on the canvas', async () => (await canvas.locator('#canvas .node.processor').count()) === 4);
    await canvas.locator('#canvas .node.processor').first().click();
    await ui.waitFor('processor details', canvas.locator('#details h2'));
    // Let fit-to-screen and the selection highlight settle.
    await page.waitForTimeout(500);
    await ui.clearNotifications();
    const part = page.locator('.part.editor');
    await part.screenshot({ path: out('Screenshot04'), type: 'png' });
    console.log(`  saved ${path.relative(root, out('Screenshot04'))}`);
  } finally {
    await app.close();
  }
}

async function main() {
  const themes = parseThemes();
  await mkdir(tmpDir, { recursive: true });
  await writeSamples();
  console.log(`Using VS Code ${VSCODE_VERSION}`);
  const executablePath = await downloadAndUnzipVSCode({ version: VSCODE_VERSION, cachePath: path.join(root, '.vscode-test') });
  for (const theme of themes) {
    await capture(executablePath, theme);
  }
}

main().catch((error) => {
  console.error(error instanceof ScreenshotError ? `\nscreenshots failed: ${error.message}` : error);
  process.exit(1);
});
