import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { EditorRecord, applyWebviewRecords, buildCoreAttributes, getRecordFilename, mergeFlowFileStreams, toWebviewPayload } from '../../records';
import { FlowFileRecord } from '../../schemas';
import { serializeFlowFileStream } from '../../utils';

const record = (id: number, filename: string, content: number[] = []): EditorRecord =>
  ({ id, attributes: [['filename', filename]], contentBytes: Uint8Array.from(content) });

function idAllocator(start: number) {
  let next = start;
  return () => next++;
}

describe('applyWebviewRecords', () => {
  const current = [record(1, 'a', [1]), record(2, 'b', [2]), record(3, 'c', [3])];

  test('keeps content with its record when records are removed', () => {
    // Regression: content used to be matched by position, so removing a record shifted content onto the wrong record.
    const result = applyWebviewRecords([
      { id: 2, attributes: [['filename', 'b']] },
      { id: 3, attributes: [['filename', 'c']] }
    ], current, idAllocator(10));

    assert.deepEqual(result.map((r) => [r.id, Array.from(r.contentBytes)]), [[2, [2]], [3, [3]]]);
    // A second edit based on the new list must still line up.
    const again = applyWebviewRecords([{ id: 3, attributes: [['filename', 'c2']] }], result, idAllocator(10));
    assert.deepEqual(again, [{ id: 3, attributes: [['filename', 'c2']], contentBytes: current[2].contentBytes }]);
  });

  test('shares content buffers instead of copying them', () => {
    const result = applyWebviewRecords([{ id: 1, attributes: [['x', 'y']] }], current, idAllocator(10));
    assert.equal(result[0].contentBytes, current[0].contentBytes);
  });

  test('gives unknown and repeated ids fresh ids with empty content', () => {
    const result = applyWebviewRecords([
      { id: 1, attributes: [['filename', 'a']] },
      { id: 1, attributes: [['filename', 'dup']] },
      { id: 99, attributes: [['filename', 'new']] }
    ], current, idAllocator(10));
    assert.deepEqual(result.map((r) => [r.id, r.contentBytes.length]), [[1, 1], [10, 0], [11, 0]]);
  });

  test('normalizes malformed attributes', () => {
    const [result] = applyWebviewRecords([{ id: 1, attributes: [['k', 5], ['only-key'], 'junk', [null, undefined]] }], current, idAllocator(10));
    assert.deepEqual(result.attributes, [['k', '5'], ['', '']]);
  });

  test('ignores payloads that are not lists and never returns an empty document', () => {
    assert.equal(applyWebviewRecords(undefined, current, idAllocator(10)), current);
    assert.deepEqual(applyWebviewRecords([], current, idAllocator(10)), [{ id: 10, attributes: [['filename', 'flowfile.txt']], contentBytes: new Uint8Array() }]);
  });
});

test('toWebviewPayload sends sizes, not content', () => {
  assert.deepEqual(toWebviewPayload([record(4, 'a.txt', [1, 2, 3])]), [
    { id: 4, attributes: [['filename', 'a.txt']], contentSize: 3, filename: 'a.txt' }
  ]);
});

describe('getRecordFilename', () => {
  const named = (filename?: string): FlowFileRecord =>
    ({ attributes: filename === undefined ? [] : [['filename', filename]], contentBytes: new Uint8Array() });

  test('uses the filename attribute', () => {
    assert.equal(getRecordFilename(named('report.csv'), 0), 'report.csv');
  });

  test('strips directories, including Windows-style ones', () => {
    assert.equal(getRecordFilename(named('../../etc/passwd'), 0), 'passwd');
    assert.equal(getRecordFilename(named('..\\..\\secret.txt'), 0), 'secret.txt');
  });

  test('falls back to record-N.bin', () => {
    assert.equal(getRecordFilename(named(), 2), 'record-3.bin');
    assert.equal(getRecordFilename(named('   '), 0), 'record-1.bin');
    assert.equal(getRecordFilename(named('..'), 0), 'record-1.bin');
    assert.equal(getRecordFilename(named('dir/'), 0), 'dir');
  });
});

describe('buildCoreAttributes', () => {
  const ctime = Date.UTC(2026, 0, 2, 3, 4, 5);
  const mtime = Date.UTC(2026, 5, 6, 7, 8, 9);

  test('describes a nested workspace file', () => {
    assert.deepEqual(buildCoreAttributes({ absoluteDir: '/work/data/in', relativePath: 'data/in/orders.csv', size: 42, ctime, mtime }), [
      ['filename', 'orders.csv'],
      ['path', 'data/in'],
      ['absolute.path', '/work/data/in'],
      ['size', '42'],
      ['file.creationTime', '2026-01-02T03:04:05.000Z'],
      ['file.lastModifiedTime', '2026-06-06T07:08:09.000Z']
    ]);
  });

  test('uses / for files at the workspace root', () => {
    const attributes = new Map(buildCoreAttributes({ absoluteDir: '/work', relativePath: 'a.txt', size: 0, ctime, mtime }));
    assert.equal(attributes.get('filename'), 'a.txt');
    assert.equal(attributes.get('path'), '/');
  });
});

describe('mergeFlowFileStreams', () => {
  const a = serializeFlowFileStream([{ attributes: [['filename', 'a']], contentBytes: Uint8Array.from([1]) }]);
  const bc = serializeFlowFileStream([
    { attributes: [['filename', 'b']], contentBytes: Uint8Array.from([2]) },
    { attributes: [['filename', 'c']], contentBytes: Uint8Array.from([3]) }
  ]);

  test('concatenates records in input order', () => {
    const result = mergeFlowFileStreams([{ name: 'a', bytes: a }, { name: 'bc', bytes: bc }]);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.records.map((r) => r.attributes[0][1]), ['a', 'b', 'c']);
  });

  test('skips empty files', () => {
    const result = mergeFlowFileStreams([{ name: 'empty', bytes: new Uint8Array() }, { name: 'a', bytes: a }]);
    assert.deepEqual(result.errors, []);
    assert.equal(result.records.length, 1);
  });

  test('reports every input that is not a complete FlowFile', () => {
    const result = mergeFlowFileStreams([
      { name: 'a', bytes: a },
      { name: 'notes.txt', bytes: new TextEncoder().encode('hello') },
      { name: 'cut.flowfile', bytes: bc.subarray(0, bc.length - 2) }
    ]);
    assert.equal(result.errors.length, 2);
    assert.match(result.errors[0], /^notes\.txt: FlowFile 1: Invalid FlowFile v3 header/);
    assert.match(result.errors[1], /^cut\.flowfile: FlowFile 2: Unexpected end of file/);
  });

  test('reports when there is nothing to merge', () => {
    assert.deepEqual(mergeFlowFileStreams([{ name: 'empty', bytes: new Uint8Array() }]).errors, ['The selected files contain no FlowFiles.']);
  });
});
