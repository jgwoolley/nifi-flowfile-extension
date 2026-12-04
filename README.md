# NiFi FlowFile v3 VS Code Extension

![The FlowFile v3 Editor is pictured, with FlowFile Attributes / content pictured for multiple FlowFiles](media/Screenshot01.png "The FlowFile v3 Editor")

This extension adds a custom editor for FlowFile v3 documents and opens `*.flowfile` and `*.flowfile-v3` files in a structured editor instead of plain text.

It also features a command for creating FlowFile v3

![Shows the command "NiFi: Create FlowFile v3"](media/Screenshot02.png "FlowFile v3 creation command")

## FlowFile v3 binary format support

The editor now uses a real FlowFile v3 binary stream model based on `NiFiFF3` packaging:

- Each record starts with ASCII magic header: `NiFiFF3`
- Then attribute count (length encoded)
- Then repeated attribute key/value strings (each length encoded)
- Then 8-byte content length (big-endian)
- Then content bytes
- Multiple records can be concatenated in one file and are fully supported in the UI

Length encoding uses:

- 2-byte unsigned length when value is `< 65535`
- `0xFFFF` marker followed by 4-byte unsigned length for larger values

Attribute keys and values are UTF-8, as NiFi writes them.

## Flow definition canvas

Open a NiFi flow definition (`.json`) with **NiFi: Open Flow Definition as Canvas** to browse it as if on the NiFi canvas: pan/zoom, double-click process groups to drill in (breadcrumbs to go back), and click processors, groups or connections to see their configuration. Sensitive property values are never shown.

## UI behavior and assumptions

- The custom editor lets you add/remove/select multiple records in one file.
- Each record supports editing attributes. Edits behave like any VS Code editor: the tab shows unsaved changes, **Ctrl+S** / **Save** writes the file, **Undo**/**Redo** work, and closing asks before discarding changes.
- Saving is blocked while there are validation errors (no attributes, empty or duplicate keys).
- If a file can't be read completely, the editor shows the records before the problem and asks before saving over the file, since that discards the unreadable part. **Save As** keeps the original.
- Record content is preserved as raw bytes and is not decoded into UTF-8 text in the editor.
- Use the **Open Content (read-only)** button to view the selected record's content in a separate tab. It is served from memory (nothing is written to disk) and can't be edited there.
- **NiFi: Merge FlowFiles v3** refuses to write anything if one of the inputs isn't a complete FlowFile.

## Development

```bash
npm install
npm run compile
npm run lint
npm test            # unit + integration tests
npx @vscode/vsce package --no-dependencies
```

### Tests

- `npm run test:unit`: FlowFile v3 parsing/serialization and record helpers, with Node's built-in test runner (`src/test/unit`). No VS Code needed.
- `npm run test:integration`: runs `src/test/integration` (Mocha) inside a real VS Code with the extension loaded: editor dirty state, save, undo/redo, validation, partly unreadable files, read-only content, backups and the commands. VS Code is downloaded to `.vscode-test/` once (pinned to the same version as the screenshots; override with `VSCODE_TEST_VERSION`). On Linux without a display it re-runs itself under `xvfb-run`, which needs `xvfb` and GTK 3 installed.

CI (`.github/workflows/ci.yml`) runs lint and both test suites on every push and pull request and keeps the packaged VSIX as a workflow artifact. Nothing is published to a marketplace or to GitHub Releases.

### Regenerating screenshots

`npm run screenshots` launches a pinned VS Code build with the extension loaded from source, opens generated sample files and writes PNGs to `media/` (`Screenshot01.png` editor, `Screenshot02.png` command palette, `Screenshot03.png` validation error, `Screenshot04.png` flow canvas). Pass `-- --theme=light` or `-- --theme=both` (or set `SCREENSHOT_THEME`) for light variants named `Screenshot0N-light.png`.

On Linux without a display, run it under Xvfb:

```bash
xvfb-run -a -s "-screen 0 2560x1600x24" npm run screenshots
```

VS Code is downloaded to `.vscode-test/`; scratch data and samples go to `.tmp/`. Both are gitignored and not packaged.

## TODO

- Add actual light and dark mode icons
- Restore a publish pipeline (marketplaces / GitHub Releases)