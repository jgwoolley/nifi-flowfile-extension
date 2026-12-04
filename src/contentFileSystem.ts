import * as vscode from 'vscode';

/**
 * Read-only file system that serves the content of records in open FlowFile editors, so "Open Content" never writes
 * temporary files. URIs look like `nifi-flowfile-content:/<documentId>/<recordId>/<filename>`.
 */
export const CONTENT_SCHEME = 'nifi-flowfile-content';

export type ContentLookup = (documentId: number, recordId: number) => Uint8Array | undefined;

export function contentUri(documentId: number, recordId: number, filename: string): vscode.Uri {
  return vscode.Uri.from({ scheme: CONTENT_SCHEME, path: `/${documentId}/${recordId}/${filename}` });
}

export class RecordContentFileSystem implements vscode.FileSystemProvider {
  private readonly emitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.emitter.event;

  constructor(private readonly lookup: ContentLookup) { }

  private content(uri: vscode.Uri): Uint8Array {
    const [, documentId, recordId] = uri.path.split('/');
    const content = this.lookup(Number(documentId), Number(recordId));
    if (!content) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    return content;
  }

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => undefined);
  }

  stat(uri: vscode.Uri): vscode.FileStat {
    // Record content never changes for a given record id, so fixed timestamps are fine.
    return {
      type: vscode.FileType.File,
      ctime: 0,
      mtime: 0,
      size: this.content(uri).length,
      permissions: vscode.FilePermission.Readonly
    };
  }

  readFile(uri: vscode.Uri): Uint8Array {
    return this.content(uri);
  }

  readDirectory(uri: vscode.Uri): [string, vscode.FileType][] {
    throw vscode.FileSystemError.FileNotADirectory(uri);
  }

  createDirectory(uri: vscode.Uri): void {
    throw readOnly(uri);
  }

  writeFile(uri: vscode.Uri): void {
    throw readOnly(uri);
  }

  delete(uri: vscode.Uri): void {
    throw readOnly(uri);
  }

  rename(uri: vscode.Uri): void {
    throw readOnly(uri);
  }
}

function readOnly(uri: vscode.Uri): vscode.FileSystemError {
  return vscode.FileSystemError.NoPermissions(`${uri.path.split('/').pop()} is FlowFile content and is read-only.`);
}
