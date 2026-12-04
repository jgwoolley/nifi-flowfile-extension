import * as assert from 'assert';
import * as vscode from 'vscode';
import { FLOW_DEFINITION_VIEW_TYPE } from '../../flowDefinitionViewer';
import { FLOWFILE_EDITOR_VIEW_TYPE } from '../../flowFileEditor';
import { serializeFlowFileStream } from '../../utils';
import {
  activeTab, api, closeAllEditors, exists, readRecords, record, uniqueName, waitFor, workspaceUri, writeBytes, writeFlowFile
} from './helpers';

suite('Commands', () => {
  suiteSetup(api);
  teardown(closeAllEditors);

  test('all contributed commands are registered', async () => {
    const commands = await vscode.commands.getCommands(true);
    for (const command of ['nifiFlowFile.createFlowFile', 'nifiFlowFile.mergeFlowFiles', 'nifiFlowFile.openFlowFile', 'nifiFlowFile.openFlowDefinition']) {
      assert.ok(commands.includes(command), `${command} is not registered`);
    }
  });

  test('Create FlowFile packs files with NiFi core attributes and opens the result', async () => {
    const dir = uniqueName('inputs', 'd');
    const first = await writeBytes(`${dir}/first.txt`, 'one');
    const second = await writeBytes(`${dir}/second.bin`, new Uint8Array([0, 255]));
    const target = uniqueName('created');

    const uri = await vscode.commands.executeCommand<vscode.Uri | undefined>('nifiFlowFile.createFlowFile', [first, second], target);
    assert.ok(uri);
    assert.equal(uri.toString(), workspaceUri(target).toString());

    const records = await readRecords(uri);
    assert.equal(records.length, 2);
    const attributes = new Map(records[0].attributes);
    assert.equal(attributes.get('filename'), 'first.txt');
    assert.equal(attributes.get('path'), dir);
    assert.equal(attributes.get('absolute.path'), workspaceUri(dir).fsPath);
    assert.equal(attributes.get('size'), '3');
    assert.match(attributes.get('file.lastModifiedTime') ?? '', /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(new TextDecoder().decode(records[0].contentBytes), 'one');
    assert.deepEqual(Array.from(records[1].contentBytes), [0, 255]);

    await waitFor('the created FlowFile to open', () => {
      const input = activeTab()?.input;
      return input instanceof vscode.TabInputCustom && input.viewType === FLOWFILE_EDITOR_VIEW_TYPE && input.uri.toString() === uri.toString();
    });
  });

  test('Merge FlowFiles concatenates records in order and opens the result', async () => {
    const first = await writeFlowFile(uniqueName('merge-a'), [record('a', 'A')]);
    const second = await writeFlowFile(uniqueName('merge-bc'), [record('b', 'B'), record('c', 'C')]);
    const empty = await writeBytes(uniqueName('merge-empty'), new Uint8Array());
    const target = uniqueName('merged');

    const uri = await vscode.commands.executeCommand<vscode.Uri | undefined>('nifiFlowFile.mergeFlowFiles', [first, empty, second], target);
    assert.ok(uri);
    assert.deepEqual(await readRecords(uri), [record('a', 'A'), record('b', 'B'), record('c', 'C')]);
  });

  test('Merge FlowFiles writes nothing if an input is not a complete FlowFile', async () => {
    const good = await writeFlowFile(uniqueName('merge-good'), [record('a', 'A')]);
    const valid = serializeFlowFileStream([record('b', 'B'), record('c', 'C')]);
    const truncated = await writeBytes(uniqueName('merge-truncated'), valid.subarray(0, valid.length - 3));
    const notAFlowFile = await writeBytes(uniqueName('merge-text', 'txt'), 'just text');

    for (const bad of [truncated, notAFlowFile]) {
      const target = uniqueName('merge-out');
      const uri = await vscode.commands.executeCommand<vscode.Uri | undefined>('nifiFlowFile.mergeFlowFiles', [good, bad], target);
      assert.equal(uri, undefined);
      assert.equal(await exists(workspaceUri(target)), false, `merged output was written despite ${bad.path}`);
    }
  });

  test('Open FlowFile v3 in Editor opens the custom editor', async () => {
    const uri = await writeFlowFile(uniqueName('open'), [record('a')]);
    await vscode.commands.executeCommand('nifiFlowFile.openFlowFile', uri);
    await waitFor('the FlowFile editor', () => {
      const input = activeTab()?.input;
      return input instanceof vscode.TabInputCustom && input.viewType === FLOWFILE_EDITOR_VIEW_TYPE;
    });
  });

  test('Open Flow Definition as Canvas opens the canvas viewer', async () => {
    const uri = await writeBytes(uniqueName('flow', 'json'), JSON.stringify({
      flowContents: { identifier: 'root', name: 'Root', componentType: 'PROCESS_GROUP', processors: [], processGroups: [], connections: [] }
    }));
    await vscode.commands.executeCommand('nifiFlowFile.openFlowDefinition', uri);
    await waitFor('the flow definition canvas', () => {
      const input = activeTab()?.input;
      return input instanceof vscode.TabInputCustom && input.viewType === FLOW_DEFINITION_VIEW_TYPE && input.uri.toString() === uri.toString();
    });
  });
});
