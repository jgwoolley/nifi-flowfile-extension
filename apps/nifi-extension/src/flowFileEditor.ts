import * as vscode from 'vscode';
import * as path from 'path';
import { CONTENT_SCHEME, RecordContentFileSystem, contentUri } from './contentFileSystem';
import { errorMessage, readFileAsRecord } from './files';
import { EditorRecord, applyWebviewRecords, getRecordFilename, toWebviewPayload } from './records';
import { FlowFileRecord } from './schemas';
import { parseFlowFileStream, serializeFlowFileStream, validateRecords } from './utils';

export const FLOWFILE_EDITOR_VIEW_TYPE = 'nifiFlowFile.flowFileV3Editor';

/** Consecutive edits with the same key within this window become a single undo step (e.g. typing in one field). */
const COALESCE_WINDOW_MS = 1500;

const SCHEMA_HINT =
  'FlowFile v3 binary format: NiFiFF3 header + attributes + 8-byte content length + content bytes; multiple records are supported. Content is binary and can be opened read-only per record.';

let nextDocumentId = 1;

type LastEdit = { key: string; time: number; target: { after: EditorRecord[] } };

export class FlowFileDocument implements vscode.CustomDocument {
  readonly id = nextDocumentId++;
  private nextRecordId = 1;
  private readonly disposeEmitter = new vscode.EventEmitter<void>();
  readonly onDidDispose = this.disposeEmitter.event;

  /** Treated as immutable: every change replaces the array (and the records that changed). */
  records: EditorRecord[];
  /** Set when the file on disk could not be read completely; saving over it then discards the unreadable part. */
  parseError?: string;
  /** The last undoable edit, while later edits may still be merged into it. */
  lastEdit?: LastEdit;

  constructor(readonly uri: vscode.Uri, records: FlowFileRecord[], parseError?: string) {
    this.records = this.withIds(records);
    this.parseError = parseError;
  }

  readonly allocateId = (): number => this.nextRecordId++;

  withIds(records: FlowFileRecord[]): EditorRecord[] {
    return records.map((record) => ({ ...record, id: this.allocateId() }));
  }

  dispose(): void {
    this.disposeEmitter.fire();
    this.disposeEmitter.dispose();
  }
}

/** Messages the editor webview sends (see src/editor.ts). */
export type WebviewMessage =
  | { type: 'requestData' }
  | { type: 'edit'; payload: unknown; label?: string; coalesceKey?: string }
  | { type: 'validate' }
  | { type: 'save' }
  | { type: 'openContent'; recordId: number }
  | { type: 'addFlowFiles' };

export class FlowFileEditorProvider implements vscode.CustomEditorProvider<FlowFileDocument> {
  private readonly changeEmitter = new vscode.EventEmitter<vscode.CustomDocumentEditEvent<FlowFileDocument>>();
  readonly onDidChangeCustomDocument = this.changeEmitter.event;

  private readonly documents = new Map<number, FlowFileDocument>();
  private readonly panels = new Map<FlowFileDocument, Set<vscode.WebviewPanel>>();

  /**
   * Asked before saving over a file that could not be read completely. Replaceable so tests can answer it.
   */
  confirmDiscardUnreadable = async (document: FlowFileDocument): Promise<boolean> => {
    const saveAnyway = 'Save Anyway';
    const count = document.records.length;
    const choice = await vscode.window.showWarningMessage(
      `${path.basename(document.uri.path)} could not be read completely (${document.parseError}).`,
      {
        modal: true,
        detail: `Saving keeps only the ${count} FlowFile${count === 1 ? '' : 's'} shown in the editor and discards the rest of the file. Use Save As to keep the original.`
      },
      saveAnyway
    );
    return choice === saveAnyway;
  };

  constructor(private readonly context: vscode.ExtensionContext) { }

  static register(context: vscode.ExtensionContext): FlowFileEditorProvider {
    const provider = new FlowFileEditorProvider(context);
    context.subscriptions.push(
      vscode.window.registerCustomEditorProvider(FLOWFILE_EDITOR_VIEW_TYPE, provider, {
        webviewOptions: { retainContextWhenHidden: true },
        supportsMultipleEditorsPerDocument: false
      }),
      vscode.workspace.registerFileSystemProvider(
        CONTENT_SCHEME,
        new RecordContentFileSystem((documentId, recordId) =>
          provider.documents.get(documentId)?.records.find((record) => record.id === recordId)?.contentBytes),
        { isReadonly: true, isCaseSensitive: true }
      )
    );
    return provider;
  }

  /** The open document for a file, if any. */
  getDocument(uri: vscode.Uri): FlowFileDocument | undefined {
    return [...this.documents.values()].find((document) => document.uri.toString() === uri.toString());
  }

  async openCustomDocument(uri: vscode.Uri, openContext: vscode.CustomDocumentOpenContext): Promise<FlowFileDocument> {
    // After a restart, VS Code hands back the backup of unsaved changes.
    const source = openContext.backupId ? vscode.Uri.parse(openContext.backupId) : uri;
    const parseResult = parseFlowFileStream(await vscode.workspace.fs.readFile(source));
    const document = new FlowFileDocument(uri, parseResult.records, parseResult.parseError);
    this.documents.set(document.id, document);
    document.onDidDispose(() => {
      this.documents.delete(document.id);
      this.panels.delete(document);
    });
    return document;
  }

  async resolveCustomEditor(document: FlowFileDocument, webviewPanel: vscode.WebviewPanel): Promise<void> {
    webviewPanel.webview.options = { enableScripts: true };
    webviewPanel.webview.html = this.getHtmlForWebview(webviewPanel.webview);

    const panels = this.panels.get(document) ?? new Set<vscode.WebviewPanel>();
    panels.add(webviewPanel);
    this.panels.set(document, panels);

    const subscription = webviewPanel.webview.onDidReceiveMessage((message: WebviewMessage) => {
      this.handleMessage(document, message).catch((error) => {
        void vscode.window.showErrorMessage(`FlowFile editor: ${errorMessage(error)}`);
      });
    });

    webviewPanel.onDidDispose(() => {
      subscription.dispose();
      this.panels.get(document)?.delete(webviewPanel);
    });
  }

  /** Handles a message from the editor webview. Public so tests can drive the editor without the webview UI. */
  async handleMessage(document: FlowFileDocument, message: WebviewMessage): Promise<void> {
    switch (message?.type) {
      case 'requestData':
        this.postUpdate(document);
        break;
      case 'edit': {
        const records = applyWebviewRecords(message.payload, document.records, document.allocateId);
        this.applyEdit(document, records, message.label ?? 'Edit FlowFile', message.coalesceKey);
        this.postValidation(document);
        break;
      }
      case 'validate':
        this.postValidation(document);
        break;
      case 'save': {
        const errors = validateRecords(document.records);
        this.postValidation(document);
        if (errors.length > 0) {
          void vscode.window.showErrorMessage('Cannot save FlowFile: fix validation errors first.');
          break;
        }
        // Save through VS Code so the editor's dirty state, save participants and backups stay in sync.
        await vscode.workspace.save(document.uri);
        break;
      }
      case 'openContent':
        await this.openRecordContent(document, Number(message.recordId));
        break;
      case 'addFlowFiles': {
        const selected = await vscode.window.showOpenDialog({ canSelectFiles: true, canSelectMany: true, openLabel: 'Add as FlowFiles' });
        if (selected && selected.length > 0) {
          await this.addFlowFiles(document, selected);
        }
        break;
      }
      default:
        break;
    }
  }

  /** Appends one record per file, as an undoable edit. */
  async addFlowFiles(document: FlowFileDocument, files: vscode.Uri[]): Promise<void> {
    const imported = document.withIds(await Promise.all(files.map(readFileAsRecord)));
    this.applyEdit(document, [...document.records, ...imported], files.length === 1 ? 'Add FlowFile' : 'Add FlowFiles');
    this.postUpdate(document, imported[0]?.id);
  }

  /** Opens a record's content in a read-only editor beside the FlowFile editor. Returns the content URI. */
  async openRecordContent(document: FlowFileDocument, recordId: number): Promise<vscode.Uri | undefined> {
    const index = document.records.findIndex((record) => record.id === recordId);
    if (index < 0) {
      return undefined;
    }

    const uri = contentUri(document.id, recordId, getRecordFilename(document.records[index], index));
    await vscode.commands.executeCommand('vscode.open', uri, { viewColumn: vscode.ViewColumn.Beside, preview: true });
    return uri;
  }

  private applyEdit(document: FlowFileDocument, records: EditorRecord[], label: string, coalesceKey?: string): void {
    if (sameRecords(document.records, records)) {
      return;
    }

    const now = Date.now();
    const last = document.lastEdit;
    if (coalesceKey && last && last.key === coalesceKey && now - last.time < COALESCE_WINDOW_MS) {
      // Same field, still typing: fold into the previous undo step. The document is already dirty.
      document.records = records;
      last.target.after = records;
      last.time = now;
      return;
    }

    const before = document.records;
    const target = { after: records };
    document.records = records;
    document.lastEdit = coalesceKey ? { key: coalesceKey, time: now, target } : undefined;

    this.changeEmitter.fire({
      document,
      label,
      undo: () => this.restore(document, before),
      redo: () => this.restore(document, target.after)
    });
  }

  private restore(document: FlowFileDocument, records: EditorRecord[]): void {
    document.records = records;
    document.lastEdit = undefined;
    this.postUpdate(document);
  }

  async saveCustomDocument(document: FlowFileDocument): Promise<void> {
    if (document.parseError && !(await this.confirmDiscardUnreadable(document))) {
      throw new Error(`Save cancelled: ${path.basename(document.uri.path)} was not fully readable and was left unchanged.`);
    }

    await this.write(document, document.uri);
    document.lastEdit = undefined;
    if (document.parseError) {
      document.parseError = undefined;
      this.postUpdate(document);
    }
  }

  async saveCustomDocumentAs(document: FlowFileDocument, destination: vscode.Uri): Promise<void> {
    await this.write(document, destination);
    document.lastEdit = undefined;
  }

  private async write(document: FlowFileDocument, destination: vscode.Uri): Promise<void> {
    const errors = validateRecords(document.records);
    if (errors.length > 0) {
      throw new Error(`Cannot save FlowFile: ${errors.join(' ')}`);
    }
    await vscode.workspace.fs.writeFile(destination, serializeFlowFileStream(document.records));
  }

  async revertCustomDocument(document: FlowFileDocument): Promise<void> {
    const parseResult = parseFlowFileStream(await vscode.workspace.fs.readFile(document.uri));
    document.records = document.withIds(parseResult.records);
    document.parseError = parseResult.parseError;
    document.lastEdit = undefined;
    this.postUpdate(document);
  }

  async backupCustomDocument(
    document: FlowFileDocument,
    context: vscode.CustomDocumentBackupContext
  ): Promise<vscode.CustomDocumentBackup> {
    await vscode.workspace.fs.writeFile(context.destination, serializeFlowFileStream(document.records));
    return {
      id: context.destination.toString(),
      delete: async () => {
        try {
          await vscode.workspace.fs.delete(context.destination);
        } catch {
          // Ignore cleanup failures.
        }
      }
    };
  }

  private post(document: FlowFileDocument, message: object): void {
    for (const panel of this.panels.get(document) ?? []) {
      void panel.webview.postMessage(message);
    }
  }

  private postUpdate(document: FlowFileDocument, selectId?: number): void {
    this.post(document, {
      type: 'update',
      payload: toWebviewPayload(document.records),
      validation: validateRecords(document.records),
      parseError: document.parseError,
      schemaHint: SCHEMA_HINT,
      selectId
    });
  }

  private postValidation(document: FlowFileDocument): void {
    this.post(document, { type: 'validation', validation: validateRecords(document.records), parseError: document.parseError });
  }

  private getHtmlForWebview(webview: vscode.Webview): string {
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'editor.js'));
    const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'editor.css'));
    const nonce = createNonce();

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src ${webview.cspSource} 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link href="${styleUri}" rel="stylesheet" />
  <title>FlowFile v3 Editor</title>
</head>
<body>
  <main>
    <h1>FlowFile v3 Editor</h1>
    <p id="schema-hint"></p>

    <section class="records-toolbar">
      <label for="record-select">FlowFile</label>
      <select id="record-select"></select>
      <button id="add-record" type="button">Add FlowFile</button>
      <button id="remove-record" type="button">Remove FlowFile</button>
    </section>

    <section>
      <h2>Attributes</h2>
      <div id="attributes"></div>
      <button id="add-attribute" type="button">Add Attribute</button>
    </section>

    <section>
      <h2>Content</h2>
      <p id="content-summary"></p>
      <button id="open-content" type="button">Open Content (read-only)</button>
    </section>

    <section>
      <h2>Validation</h2>
      <ul id="validation-list"></ul>
    </section>

    <div class="actions">
      <button id="validate" type="button">Validate</button>
      <button id="save" type="button">Save</button>
    </div>
  </main>

  <script type="module" nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}

function sameRecords(a: EditorRecord[], b: EditorRecord[]): boolean {
  return a.length === b.length && a.every((record, index) =>
    record.id === b[index].id &&
    record.contentBytes === b[index].contentBytes &&
    record.attributes.length === b[index].attributes.length &&
    record.attributes.every(([key, value], i) => key === b[index].attributes[i][0] && value === b[index].attributes[i][1]));
}

export function createNonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let nonce = '';
  for (let i = 0; i < 32; i += 1) {
    nonce += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return nonce;
}
