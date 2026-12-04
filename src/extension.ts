import * as vscode from 'vscode';
import * as os from 'os';
import * as path from 'path';
import { confirmFileOverwrite, errorMessage, readFileAsRecord } from './files';
import { FLOW_DEFINITION_VIEW_TYPE, FlowDefinitionViewerProvider } from './flowDefinitionViewer';
import { FLOWFILE_EDITOR_VIEW_TYPE, FlowFileEditorProvider } from './flowFileEditor';
import { mergeFlowFileStreams } from './records';
import { serializeFlowFileStream } from './utils';

/** Returned from activate() so integration tests can reach the editor provider. Not a stable API. */
export type ExtensionApi = { flowFileEditor: FlowFileEditorProvider };

const FLOWFILE_FILTERS = { 'FlowFile v3': ['flowfile', 'flowfile-v3'], 'All files': ['*'] };

/** A single Uri, a list of Uris (Explorer multi-select passes both), or nothing. */
function asUris(value: unknown): vscode.Uri[] | undefined {
  if (value instanceof vscode.Uri) {
    return [value];
  }
  if (Array.isArray(value) && value.length > 0 && value.every((item) => item instanceof vscode.Uri)) {
    return value;
  }
  return undefined;
}

/** Resolves an output location: a Uri, a path relative to the first workspace folder, or (if omitted) one the user types. */
async function resolveTarget(target: unknown): Promise<vscode.Uri | undefined> {
  if (target instanceof vscode.Uri) {
    return target;
  }

  const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
  if (!workspaceFolder) {
    vscode.window.showErrorMessage('No active workspace folder found.');
    return undefined;
  }

  const relativePath = typeof target === 'string' ? target : await vscode.window.showInputBox({
    prompt: 'Enter relative file path to save',
    value: 'output.flowfile-v3',
    valueSelection: [0, 6],
    placeHolder: 'output.flowfile-v3',
    validateInput: (text) => text.trim().length === 0 ? 'Path cannot be empty' : null
  });

  return relativePath ? vscode.Uri.joinPath(workspaceFolder.uri, relativePath.trim()) : undefined;
}

async function writeAndOpen(uri: vscode.Uri, bytes: Uint8Array, message: string): Promise<void> {
  await vscode.workspace.fs.writeFile(uri, bytes);
  await vscode.commands.executeCommand('vscode.openWith', uri, FLOWFILE_EDITOR_VIEW_TYPE);
  vscode.window.showInformationMessage(message);
}

/**
 * NiFi: Create FlowFile v3. Packs the chosen files (one record each) into a new FlowFile.
 * Arguments are optional; without them the user is prompted. Returns the written file.
 */
async function createFlowFile(contents?: unknown, target?: unknown): Promise<vscode.Uri | undefined> {
  const contentFiles = asUris(contents) ?? await vscode.window.showOpenDialog({
    canSelectFiles: true,
    canSelectMany: true,
    openLabel: 'Use as FlowFile content'
  });
  if (!contentFiles || contentFiles.length === 0) {
    return undefined;
  }

  const uri = await resolveTarget(target);
  if (!uri) {
    return undefined;
  }

  try {
    if (!(await confirmFileOverwrite(uri, 'Create FlowFile'))) {
      return undefined;
    }
    const records = await Promise.all(contentFiles.map(readFileAsRecord));
    await writeAndOpen(uri, serializeFlowFileStream(records), 'FlowFile created successfully.');
    return uri;
  } catch (error) {
    vscode.window.showErrorMessage(`Failed to create FlowFile: ${errorMessage(error)}`);
    return undefined;
  }
}

/**
 * NiFi: Merge FlowFiles v3. Concatenates the records of several FlowFiles. Nothing is written if any input can't be
 * read completely. Arguments are optional; without them the user is prompted. Returns the written file.
 */
async function mergeFlowFiles(inputs?: unknown, target?: unknown): Promise<vscode.Uri | undefined> {
  const flowFileUris = asUris(inputs) ?? await vscode.window.showOpenDialog({
    canSelectFiles: true,
    canSelectMany: true,
    filters: FLOWFILE_FILTERS,
    openLabel: 'Merge'
  });
  if (!flowFileUris || flowFileUris.length === 0) {
    return undefined;
  }

  try {
    const streams = await Promise.all(flowFileUris.map(async (uri) => ({
      name: vscode.workspace.asRelativePath(uri),
      bytes: await vscode.workspace.fs.readFile(uri)
    })));
    const merged = mergeFlowFileStreams(streams);
    if (merged.errors.length > 0) {
      vscode.window.showErrorMessage(`Cannot merge FlowFiles: ${merged.errors.join(' ')}`);
      return undefined;
    }

    const uri = await resolveTarget(target);
    if (!uri || !(await confirmFileOverwrite(uri, 'Save FlowFile'))) {
      return undefined;
    }

    const count = merged.records.length;
    await writeAndOpen(uri, serializeFlowFileStream(merged.records),
      `Merged ${count} FlowFile${count === 1 ? '' : 's'} from ${flowFileUris.length} file${flowFileUris.length === 1 ? '' : 's'}.`);
    return uri;
  } catch (error) {
    vscode.window.showErrorMessage(`Failed to merge FlowFiles: ${errorMessage(error)}`);
    return undefined;
  }
}

function openWithCommand(viewType: string, missingMessage: string) {
  return async (resource?: vscode.Uri) => {
    const uri = resource ?? vscode.window.activeTextEditor?.document.uri;
    if (!uri) {
      vscode.window.showErrorMessage(missingMessage);
      return;
    }
    await vscode.commands.executeCommand('vscode.openWith', uri, viewType);
  };
}

export function activate(context: vscode.ExtensionContext): ExtensionApi {
  const flowFileEditor = FlowFileEditorProvider.register(context);
  FlowDefinitionViewerProvider.register(context);

  context.subscriptions.push(
    vscode.commands.registerCommand('nifiFlowFile.createFlowFile', createFlowFile),
    vscode.commands.registerCommand('nifiFlowFile.mergeFlowFiles', mergeFlowFiles),
    vscode.commands.registerCommand('nifiFlowFile.openFlowFile',
      openWithCommand(FLOWFILE_EDITOR_VIEW_TYPE, 'Select a FlowFile v3 file to open.')),
    vscode.commands.registerCommand('nifiFlowFile.openFlowDefinition',
      openWithCommand(FLOW_DEFINITION_VIEW_TYPE, 'Select a NiFi flow definition JSON file to open.'))
  );

  // Versions up to 0.0.6 wrote "Open Content" copies here and never removed them.
  void vscode.workspace.fs.delete(vscode.Uri.file(path.join(os.tmpdir(), 'nifi-flowfile-extension-content')), { recursive: true })
    .then(undefined, () => undefined);

  return { flowFileEditor };
}

export function deactivate(): void {
  // No-op.
}
