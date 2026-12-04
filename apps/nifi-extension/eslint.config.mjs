import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist/**', 'media/**', '.vscode-test/**', '.tmp/**', 'node_modules/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // Extension host, tests and build scripts run in Node.
    files: ['src/**/*.ts', 'scripts/**/*.mjs'],
    languageOptions: { globals: globals.node }
  },
  {
    // Webview scripts run in the browser.
    files: ['src/editor.ts', 'src/canvas.ts'],
    languageOptions: { globals: globals.browser }
  },
  {
    files: ['src/test/integration/**/*.ts'],
    languageOptions: { globals: globals.mocha }
  }
);
