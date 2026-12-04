import * as assert from 'assert';
import * as vscode from 'vscode';
import type { ExtensionApi } from '../../extension';
import { FLOWFILE_EDITOR_VIEW_TYPE, FlowFileDocument } from '../../flowFileEditor';
import { FlowFileRecord } from '../../schemas';
import { parseFlowFileStream, serializeFlowFileStream } from '../../utils';

export const EXTENSION_ID = 'nf3t.nifi-flowfile-extension';

export async function api(): Promise<ExtensionApi> {
  const extension = vscode.extensions.getExtension<ExtensionApi>(EXTENSION_ID);
  assert.ok(extension, `${EXTENSION_ID} is not loaded`);
  return extension.activate();
}

export function workspaceUri(...segments: string[]): vscode.Uri {
  const folder = vscode.workspace.workspaceFolders?.[0];
  assert.ok(folder, 'tests need a workspace folder');
  return vscode.Uri.joinPath(folder.uri, ...segments);
}

let counter = 0;
/** A fresh file name, so tests never share files. */
export function uniqueName(stem: string, extension = 'flowfile'): string {
  counter += 1;
  return `${stem}-${Date.now()}-${counter}.${extension}`;
}

export function record(filename: string, content: string | number[] = [], extra: [string, string][] = []): FlowFileRecord {
  return {
    attributes: [['filename', filename], ...extra],
    contentBytes: typeof content === 'string' ? new TextEncoder().encode(content) : Uint8Array.from(content)
  };
}

export async function writeFlowFile(name: string, records: FlowFileRecord[]): Promise<vscode.Uri> {
  const uri = workspaceUri(name);
  await vscode.workspace.fs.writeFile(uri, serializeFlowFileStream(records));
  return uri;
}

export async function writeBytes(name: string, bytes: Uint8Array | string): Promise<vscode.Uri> {
  const uri = workspaceUri(name);
  await vscode.workspace.fs.writeFile(uri, typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes);
  return uri;
}

export async function readFile(uri: vscode.Uri): Promise<Uint8Array> {
  return vscode.workspace.fs.readFile(uri);
}

export async function readRecords(uri: vscode.Uri): Promise<FlowFileRecord[]> {
  const result = parseFlowFileStream(await readFile(uri));
  assert.equal(result.parseError, undefined);
  return result.records;
}

export async function exists(uri: vscode.Uri): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(uri);
    return true;
  } catch {
    return false;
  }
}

export async function waitFor<T>(description: string, check: () => T | undefined | Promise<T | undefined>, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${description}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Opens a file in the FlowFile editor and returns its document. */
export async function openEditor(uri: vscode.Uri): Promise<FlowFileDocument> {
  const { flowFileEditor } = await api();
  await vscode.commands.executeCommand('vscode.openWith', uri, FLOWFILE_EDITOR_VIEW_TYPE);
  return waitFor(`editor for ${uri.path}`, () => flowFileEditor.getDocument(uri));
}

export function activeTab(): vscode.Tab | undefined {
  return vscode.window.tabGroups.activeTabGroup.activeTab;
}

export function isDirty(uri: vscode.Uri): boolean {
  return vscode.window.tabGroups.all
    .flatMap((group) => group.tabs)
    .some((tab) => tab.input instanceof vscode.TabInputCustom && tab.input.uri.toString() === uri.toString() && tab.isDirty);
}

export async function waitForDirty(uri: vscode.Uri, dirty: boolean): Promise<void> {
  await waitFor(`${uri.path} to be ${dirty ? 'dirty' : 'clean'}`, () => isDirty(uri) === dirty);
}

/** The webview payload for a document's records, as the editor webview would send it. */
export function payload(document: FlowFileDocument): { id: number; attributes: [string, string][] }[] {
  return document.records.map((item) => ({ id: item.id, attributes: item.attributes.map(([k, v]): [string, string] => [k, v]) }));
}

/** Reverts and closes every open editor, so a failed test can't leave a dirty editor (and a save prompt) behind. */
export async function closeAllEditors(): Promise<void> {
  for (let attempt = 0; attempt < 20 && vscode.window.tabGroups.all.some((group) => group.tabs.length > 0); attempt += 1) {
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
  }
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
}
