// Runs the integration tests in a real VS Code with the extension loaded from source.
//
//   npm run test:integration
//
// VS Code is downloaded once to .vscode-test/. On Linux without a display the tests re-run themselves under xvfb-run.
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { runTests } from '@vscode/test-electron';

// Same build as scripts/screenshots.mjs so one download serves both. Override with VSCODE_TEST_VERSION (e.g. "stable").
const VSCODE_VERSION = process.env.VSCODE_TEST_VERSION ?? '1.143.1';

function rerunUnderXvfb(): never {
  const result = spawnSync('xvfb-run', ['-a', '-s', '-screen 0 1280x1024x24', process.execPath, __filename], { stdio: 'inherit' });
  if (result.error) {
    console.error('No display found and xvfb-run is not available. Install xvfb or run with a display.');
    process.exit(1);
  }
  process.exit(result.status ?? 1);
}

async function main(): Promise<void> {
  if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    rerunUnderXvfb();
  }

  const root = path.resolve(__dirname, '..', '..');
  const scratch = path.join(root, '.tmp', 'integration');
  const workspace = path.join(scratch, 'workspace');
  const userDataDir = path.join(scratch, 'user-data');
  fs.rmSync(scratch, { recursive: true, force: true });
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(path.join(userDataDir, 'User'), { recursive: true });
  fs.writeFileSync(path.join(userDataDir, 'User', 'settings.json'), JSON.stringify({
    'telemetry.telemetryLevel': 'off',
    'chat.disableAIFeatures': true,
    'update.mode': 'none',
    'extensions.autoCheckUpdates': false,
    'workbench.startupEditor': 'none',
    'workbench.tips.enabled': false,
    'security.workspace.trust.enabled': false
  }, null, 2));

  await runTests({
    version: VSCODE_VERSION,
    extensionDevelopmentPath: root,
    extensionTestsPath: path.join(__dirname, 'integration', 'index'),
    launchArgs: [
      workspace,
      `--user-data-dir=${userDataDir}`,
      `--extensions-dir=${path.join(scratch, 'extensions')}`,
      '--disable-extensions',
      '--disable-workspace-trust',
      '--skip-welcome',
      '--skip-release-notes',
      '--disable-updates',
      '--disable-gpu',
      ...(process.platform === 'linux' ? ['--no-sandbox'] : [])
    ]
  });
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
