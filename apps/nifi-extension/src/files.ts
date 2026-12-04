import * as vscode from 'vscode';
import * as path from 'path';
import { FlowFileRecord } from './schemas';
import { buildCoreAttributes } from './records';

/** Reads a file into a FlowFile record with NiFi core attributes describing it. */
export async function readFileAsRecord(fileUri: vscode.Uri): Promise<FlowFileRecord> {
  const [stat, contentBytes] = await Promise.all([
    vscode.workspace.fs.stat(fileUri),
    vscode.workspace.fs.readFile(fileUri)
  ]);

  const absoluteDir = fileUri.scheme === 'file' ? path.dirname(fileUri.fsPath) : path.posix.dirname(fileUri.path);
  const relativePath = vscode.workspace.asRelativePath(fileUri, false).replace(/\\/g, '/');

  return {
    attributes: buildCoreAttributes({ absoluteDir, relativePath, size: stat.size, ctime: stat.ctime, mtime: stat.mtime }),
    contentBytes
  };
}

export async function uriExists(uri: vscode.Uri): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(uri);
    return true;
  } catch {
    return false;
  }
}

export async function confirmFileOverwrite(uri: vscode.Uri, promptSource: string): Promise<boolean> {
  if (!(await uriExists(uri))) {
    return true;
  }

  const overwrite = 'Overwrite';
  const selection = await vscode.window.showWarningMessage(
    `${promptSource}: ${vscode.workspace.asRelativePath(uri)} already exists. Overwrite it?`,
    { modal: true },
    overwrite
  );

  return selection === overwrite;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
