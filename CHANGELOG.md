# Changelog

## Unreleased

- Fixed attribute values with non-ASCII characters being corrupted on every save (they are now read as UTF-8, as NiFi writes them).
- Fixed very large attributes crashing the editor, and made saving large FlowFiles much faster.
- FlowFile editor edits now behave like a normal VS Code editor: the tab shows unsaved changes, Ctrl+S saves them, Undo/Redo work, and closing asks before discarding. Previously edits only reached the file through the editor's Save button and could be lost silently.
- Removing a FlowFile no longer risks mismatching the remaining records with their content.
- Saving is blocked while there are validation errors, also from Ctrl+S.
- Opening a file that can't be read completely now asks before saving over it, since that discards the unreadable part.
- **Open Content** now shows the content read-only from memory instead of writing copies to the temp folder (which were never cleaned up; leftovers are removed on startup).
- **NiFi: Merge FlowFiles v3** no longer writes a file when an input isn't a complete FlowFile; it reports which inputs failed, then opens the merged file.
- Unsaved changes are restored correctly after VS Code restarts (hot exit).
- The VSIX no longer includes screenshots, tests or duplicate build output (340 KB → 40 KB).
- Development: ESLint flat config (lint was broken with ESLint 10), unit and integration test suites, CI workflow; publishing workflows removed for now.

## 0.0.6

- Added a read-only **NiFi Flow Definition Canvas** viewer for flow definition JSON files (right-click a `.json` file → **NiFi: Open Flow Definition as Canvas**, or *Open With…*). Renders processors, process groups, ports, funnels, labels and connections at their canvas positions; double-click a process group to enter it, click a component to see its configuration.
- Flow definition canvas: the current group's controller services are listed in a table; clicking a row opens a popup with the service's settings and properties. Sensitive property values are never shown.
- Flow definition canvas: clicking and double-clicking components now works while panning is enabled, and rendering errors are shown in a banner instead of failing silently.
- Added **NiFi: Open FlowFile v3 in Editor**, available from the Explorer context menu on `.flowfile` / `.flowfile-v3` files and the Command Palette, matching the flow definition canvas's open command.

## 0.0.5

- Renamed command wording from **NiFi: Create Empty FlowFile v3** to **NiFi: Create FlowFile v3** to match behavior.
- Updated custom editor controls to use "FlowFile" wording instead of "Record".
- Added **NiFi: Merge FlowFiles v3** which will merge records in multiple FlowFiles together.
- **NiFi: Create FlowFile v3** and **NiFi: Merge FlowFiles v3** now both use InputForms relative to project directory rather than opening a file dialoge.