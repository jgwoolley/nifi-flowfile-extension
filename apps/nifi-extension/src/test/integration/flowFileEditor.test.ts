import * as assert from 'assert';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { CONTENT_SCHEME } from '../../contentFileSystem';
import { serializeFlowFileStream } from '../../utils';
import {
  api, closeAllEditors, exists, isDirty, openEditor, payload, readFile, readRecords, record, uniqueName,
  waitForDirty, workspaceUri, writeBytes, writeFlowFile
} from './helpers';

suite('FlowFile editor', () => {
  teardown(closeAllEditors);

  test('edits mark the editor dirty and Ctrl+S saves them', async () => {
    const uri = await writeFlowFile(uniqueName('ctrl-s'), [record('a.txt', 'A')]);
    const document = await openEditor(uri);
    const { flowFileEditor } = await api();

    const edited = payload(document);
    edited[0].attributes.push(['owner', 'nifi']);
    await flowFileEditor.handleMessage(document, { type: 'edit', payload: edited });

    await waitForDirty(uri, true);
    assert.deepEqual((await readRecords(uri))[0].attributes, [['filename', 'a.txt']], 'nothing is written before saving');

    await vscode.commands.executeCommand('workbench.action.files.save');
    await waitForDirty(uri, false);
    assert.deepEqual(await readRecords(uri), [record('a.txt', 'A', [['owner', 'nifi']])]);
  });

  test('the Save button saves through VS Code and clears the dirty state', async () => {
    const uri = await writeFlowFile(uniqueName('save-button'), [record('a.txt', 'A')]);
    const document = await openEditor(uri);
    const { flowFileEditor } = await api();

    const edited = payload(document);
    edited[0].attributes[0][1] = 'renamed.txt';
    await flowFileEditor.handleMessage(document, { type: 'edit', payload: edited });
    await waitForDirty(uri, true);

    await flowFileEditor.handleMessage(document, { type: 'save' });
    await waitForDirty(uri, false);
    assert.deepEqual(await readRecords(uri), [record('renamed.txt', 'A')]);
  });

  test('a no-op edit does not mark the editor dirty', async () => {
    const uri = await writeFlowFile(uniqueName('no-op'), [record('a.txt')]);
    const document = await openEditor(uri);
    const { flowFileEditor } = await api();

    await flowFileEditor.handleMessage(document, { type: 'edit', payload: payload(document) });
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(isDirty(uri), false);
  });

  test('undo and redo restore earlier states', async () => {
    const uri = await writeFlowFile(uniqueName('undo'), [record('a.txt')]);
    const document = await openEditor(uri);
    const { flowFileEditor } = await api();

    const edited = payload(document);
    edited[0].attributes[0][1] = 'b.txt';
    await flowFileEditor.handleMessage(document, { type: 'edit', payload: edited });
    await waitForDirty(uri, true);

    await vscode.commands.executeCommand('undo');
    await waitForDirty(uri, false);
    assert.deepEqual(document.records[0].attributes, [['filename', 'a.txt']]);

    await vscode.commands.executeCommand('redo');
    await waitForDirty(uri, true);
    assert.deepEqual(document.records[0].attributes, [['filename', 'b.txt']]);
  });

  test('typing in one field becomes a single undo step', async () => {
    const uri = await writeFlowFile(uniqueName('coalesce'), [record('a')]);
    const document = await openEditor(uri);
    const { flowFileEditor } = await api();

    for (const name of ['ab', 'abc', 'abcd']) {
      const edited = payload(document);
      edited[0].attributes[0][1] = name;
      await flowFileEditor.handleMessage(document, { type: 'edit', payload: edited, coalesceKey: 'attributes:1' });
    }
    await waitForDirty(uri, true);
    assert.deepEqual(document.records[0].attributes, [['filename', 'abcd']]);

    await vscode.commands.executeCommand('undo');
    await waitForDirty(uri, false);
    assert.deepEqual(document.records[0].attributes, [['filename', 'a']]);
  });

  test('removing a FlowFile keeps every other record with its own content', async () => {
    const uri = await writeFlowFile(uniqueName('remove'), [record('a', 'A'), record('b', 'B'), record('c', 'C')]);
    const document = await openEditor(uri);
    const { flowFileEditor } = await api();

    await flowFileEditor.handleMessage(document, { type: 'edit', payload: payload(document).slice(1) });
    const edited = payload(document);
    edited[1].attributes.push(['note', 'kept']);
    await flowFileEditor.handleMessage(document, { type: 'edit', payload: edited });
    await vscode.commands.executeCommand('workbench.action.files.save');
    await waitForDirty(uri, false);

    assert.deepEqual(await readRecords(uri), [record('b', 'B'), record('c', 'C', [['note', 'kept']])]);
  });

  test('Add FlowFile appends files as records and is undoable', async () => {
    const uri = await writeFlowFile(uniqueName('add'), [record('a', 'A')]);
    const contentUri = await writeBytes(uniqueName('added', 'txt'), 'hello');
    const document = await openEditor(uri);
    const { flowFileEditor } = await api();

    await flowFileEditor.addFlowFiles(document, [contentUri]);
    await waitForDirty(uri, true);
    assert.equal(document.records.length, 2);

    await vscode.commands.executeCommand('workbench.action.files.save');
    await waitForDirty(uri, false);
    const [, added] = await readRecords(uri);
    const attributes = new Map(added.attributes);
    assert.equal(attributes.get('filename'), path.posix.basename(contentUri.path));
    assert.equal(attributes.get('size'), '5');
    assert.equal(new TextDecoder().decode(added.contentBytes), 'hello');
  });

  test('validation errors block saving from the Save button and from Ctrl+S', async () => {
    const uri = await writeFlowFile(uniqueName('invalid'), [record('a.txt')]);
    const original = await readFile(uri);
    const document = await openEditor(uri);
    const { flowFileEditor } = await api();

    const edited = payload(document);
    edited[0].attributes.push(['filename', 'duplicate.txt']);
    await flowFileEditor.handleMessage(document, { type: 'edit', payload: edited });
    await waitForDirty(uri, true);

    await flowFileEditor.handleMessage(document, { type: 'save' });
    await vscode.commands.executeCommand('workbench.action.files.save');
    await new Promise((resolve) => setTimeout(resolve, 300));

    assert.deepEqual(await readFile(uri), original);
    assert.equal(isDirty(uri), true);
  });

  test('non-ASCII attributes survive opening and saving', async () => {
    const name = 'café-日本-😀.txt';
    const uri = await writeFlowFile(uniqueName('utf8'), [record(name, 'x', [['note', 'Grüße']])]);
    const document = await openEditor(uri);
    const { flowFileEditor } = await api();
    assert.deepEqual(document.records[0].attributes, [['filename', name], ['note', 'Grüße']]);

    const edited = payload(document);
    edited[0].attributes.push(['extra', '✓']);
    await flowFileEditor.handleMessage(document, { type: 'edit', payload: edited });
    await vscode.commands.executeCommand('workbench.action.files.save');
    await waitForDirty(uri, false);

    assert.deepEqual(await readRecords(uri), [record(name, 'x', [['note', 'Grüße'], ['extra', '✓']])]);
  });

  test('saving over a partly unreadable file asks first, and leaves the file alone if declined', async () => {
    const valid = serializeFlowFileStream([record('a', 'A'), record('b', 'B')]);
    const truncated = valid.subarray(0, valid.length - 1);
    const uri = await writeBytes(uniqueName('partial'), truncated);
    const document = await openEditor(uri);
    const { flowFileEditor } = await api();
    assert.match(document.parseError ?? '', /FlowFile 2/);
    assert.equal(document.records.length, 1);

    const answers: boolean[] = [];
    const originalConfirm = flowFileEditor.confirmDiscardUnreadable;
    try {
      flowFileEditor.confirmDiscardUnreadable = async () => {
        answers.push(true);
        return answers.length > 1;
      };

      const edited = payload(document);
      edited[0].attributes.push(['note', 'x']);
      await flowFileEditor.handleMessage(document, { type: 'edit', payload: edited });
      await waitForDirty(uri, true);

      // Declined: file untouched, still dirty.
      await vscode.commands.executeCommand('workbench.action.files.save');
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(answers.length, 1);
      assert.deepEqual(await readFile(uri), truncated);
      assert.equal(isDirty(uri), true);

      // Accepted: the readable record is written and the document is no longer flagged.
      await vscode.commands.executeCommand('workbench.action.files.save');
      await waitForDirty(uri, false);
      assert.equal(answers.length, 2);
      assert.deepEqual(await readRecords(uri), [record('a', 'A', [['note', 'x']])]);
      assert.equal(document.parseError, undefined);
    } finally {
      flowFileEditor.confirmDiscardUnreadable = originalConfirm;
    }
  });

  test('Open Content shows the record read-only without writing temp files', async () => {
    const uri = await writeFlowFile(uniqueName('content'), [record('a.txt', 'first'), record('../../escape.txt', 'second')]);
    const document = await openEditor(uri);
    const { flowFileEditor } = await api();

    const contentUri = await flowFileEditor.openRecordContent(document, document.records[1].id);
    assert.ok(contentUri);
    assert.equal(contentUri.scheme, CONTENT_SCHEME);
    assert.equal(path.posix.basename(contentUri.path), 'escape.txt');
    assert.equal(new TextDecoder().decode(await vscode.workspace.fs.readFile(contentUri)), 'second');
    assert.equal(vscode.window.activeTextEditor?.document.uri.toString(), contentUri.toString());

    await assert.rejects(Promise.resolve(vscode.workspace.fs.writeFile(contentUri, new Uint8Array([1]))));
    assert.equal(await exists(vscode.Uri.file(path.join(os.tmpdir(), 'nifi-flowfile-extension-content'))), false);
  });

  test('an unsaved state is restored from a backup', async () => {
    const uri = await writeFlowFile(uniqueName('backup'), [record('on-disk')]);
    const backupUri = await writeFlowFile(uniqueName('backup-data'), [record('from-backup', 'B')]);
    const { flowFileEditor } = await api();

    const document = await flowFileEditor.openCustomDocument(uri, { backupId: backupUri.toString(), untitledDocumentData: undefined });
    try {
      assert.equal(document.uri.toString(), uri.toString());
      assert.deepEqual(document.records.map((item) => item.attributes), [[['filename', 'from-backup']]]);
    } finally {
      document.dispose();
    }
  });

  test('backups contain the unsaved records', async () => {
    const uri = await writeFlowFile(uniqueName('backup-write'), [record('a')]);
    const document = await openEditor(uri);
    const { flowFileEditor } = await api();

    const edited = payload(document);
    edited[0].attributes[0][1] = 'unsaved';
    await flowFileEditor.handleMessage(document, { type: 'edit', payload: edited });

    const destination = workspaceUri(uniqueName('backup-out'));
    const backup = await flowFileEditor.backupCustomDocument(document, { destination });
    assert.deepEqual(await readRecords(destination), [record('unsaved')]);
    await backup.delete();
    assert.equal(await exists(destination), false);
  });
});
