import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { FlowFileRecord } from '../../schemas';
import { cloneRecords, createDefaultRecord, parseFlowFileStream, serializeFlowFileStream, validateRecords } from '../../utils';

const bytes = (...values: number[]) => Uint8Array.from(values);
const ascii = (text: string) => Array.from(text, (char) => char.charCodeAt(0));

function roundTrip(records: FlowFileRecord[]): FlowFileRecord[] {
  const result = parseFlowFileStream(serializeFlowFileStream(records));
  assert.equal(result.parseError, undefined);
  return result.records;
}

describe('FlowFile v3 serialization', () => {
  test('matches the byte layout NiFi writes', () => {
    // NiFiFF3, 1 attribute, "a"="bc", content length 3, content "xyz".
    const expected = bytes(
      ...ascii('NiFiFF3'),
      0x00, 0x01,
      0x00, 0x01, ...ascii('a'),
      0x00, 0x02, ...ascii('bc'),
      0, 0, 0, 0, 0, 0, 0, 3,
      ...ascii('xyz')
    );
    const record: FlowFileRecord = { attributes: [['a', 'bc']], contentBytes: Uint8Array.from(ascii('xyz')) };

    assert.deepEqual(serializeFlowFileStream([record]), expected);
    assert.deepEqual(parseFlowFileStream(expected), { records: [record] });
  });

  test('round-trips several records, including empty content', () => {
    const records: FlowFileRecord[] = [
      { attributes: [['filename', 'one.txt'], ['path', '/']], contentBytes: bytes(1, 2, 3) },
      { attributes: [['filename', 'empty.txt']], contentBytes: new Uint8Array() },
      { attributes: [['filename', 'binary.bin']], contentBytes: Uint8Array.from({ length: 256 }, (_, i) => i) }
    ];
    assert.deepEqual(roundTrip(records), records);
  });

  test('keeps non-ASCII attributes intact across repeated saves', () => {
    const records: FlowFileRecord[] = [
      { attributes: [['filename', 'café-日本-😀.txt'], ['note', 'Grüße']], contentBytes: new Uint8Array() }
    ];
    let current = records;
    for (let save = 0; save < 3; save += 1) {
      current = roundTrip(current);
    }
    assert.deepEqual(current, records);
  });

  test('writes attribute strings as UTF-8 with byte (not character) lengths', () => {
    const serialized = serializeFlowFileStream([{ attributes: [['k', 'é']], contentBytes: new Uint8Array() }]);
    // header(7) + count(2) + key len(2) + "k"(1) = offset 12 for the value length.
    assert.deepEqual(Array.from(serialized.subarray(12, 16)), [0x00, 0x02, 0xc3, 0xa9]);
  });

  for (const length of [0xfffe, 0xffff, 0x10000]) {
    test(`uses the right length prefix for a ${length}-byte attribute`, () => {
      const value = 'v'.repeat(length);
      const serialized = serializeFlowFileStream([{ attributes: [['k', value]], contentBytes: new Uint8Array() }]);
      const prefix = Array.from(serialized.subarray(12, 18));
      if (length < 0xffff) {
        assert.deepEqual(prefix.slice(0, 2), [(length >>> 8) & 0xff, length & 0xff]);
      } else {
        assert.deepEqual(prefix, [0xff, 0xff, (length >>> 24) & 0xff, (length >>> 16) & 0xff, (length >>> 8) & 0xff, length & 0xff]);
      }
      assert.equal(roundTrip([{ attributes: [['k', value]], contentBytes: new Uint8Array() }])[0].attributes[0][1], value);
    });
  }

  test('handles very large attributes without overflowing the stack', () => {
    const value = 'x'.repeat(1_000_000);
    assert.equal(roundTrip([{ attributes: [['big', value]], contentBytes: new Uint8Array() }])[0].attributes[0][1], value);
  });

  test('handles large content quickly', () => {
    const content = new Uint8Array(32 * 1024 * 1024).fill(7);
    const started = Date.now();
    const [record] = roundTrip([{ attributes: [['filename', 'big.bin']], contentBytes: content }]);
    assert.equal(record.contentBytes.length, content.length);
    assert.equal(record.contentBytes[content.length - 1], 7);
    assert.ok(Date.now() - started < 5000, 'round trip of 32 MB took more than 5 s');
  });
});

describe('FlowFile v3 parsing errors', () => {
  const valid = serializeFlowFileStream([
    { attributes: [['filename', 'a.txt']], contentBytes: bytes(1, 2, 3) },
    { attributes: [['filename', 'b.txt']], contentBytes: bytes(4, 5, 6) }
  ]);

  test('an empty file opens as one default record', () => {
    assert.deepEqual(parseFlowFileStream(new Uint8Array()), { records: [createDefaultRecord()] });
  });

  test('rejects a bad header', () => {
    const result = parseFlowFileStream(Uint8Array.from(ascii('hello world')));
    assert.match(result.parseError ?? '', /Invalid FlowFile v3 header at byte 0/);
    assert.deepEqual(result.records, [createDefaultRecord()]);
  });

  test('keeps the records read before a truncated one and reports which record failed', () => {
    const result = parseFlowFileStream(valid.subarray(0, valid.length - 1));
    assert.match(result.parseError ?? '', /^FlowFile 2: Unexpected end of file/);
    assert.equal(result.records.length, 1);
    assert.deepEqual(result.records[0].attributes, [['filename', 'a.txt']]);
  });

  test('reports trailing garbage after valid records', () => {
    const withGarbage = Uint8Array.from([...valid, ...ascii('junk')]);
    const result = parseFlowFileStream(withGarbage);
    assert.match(result.parseError ?? '', /^FlowFile 3: Invalid FlowFile v3 header/);
    assert.equal(result.records.length, 2);
  });

  test('rejects records without attributes', () => {
    const result = parseFlowFileStream(bytes(...ascii('NiFiFF3'), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0));
    assert.match(result.parseError ?? '', /at least one attribute/);
  });

  test('rejects content lengths beyond the safe integer range', () => {
    const result = parseFlowFileStream(bytes(...ascii('NiFiFF3'), 0, 1, 0, 1, ...ascii('a'), 0, 0, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff));
    assert.match(result.parseError ?? '', /safe integer range/);
  });
});

describe('validateRecords', () => {
  test('accepts valid records', () => {
    assert.deepEqual(validateRecords([{ attributes: [['a', '1'], ['b', '2']], contentBytes: new Uint8Array() }]), []);
  });

  test('requires at least one record and one attribute', () => {
    assert.deepEqual(validateRecords([]), ['At least one FlowFile record is required.']);
    assert.deepEqual(validateRecords([{ attributes: [], contentBytes: new Uint8Array() }]), ['Record 1: at least one attribute is required.']);
  });

  test('reports empty and duplicate keys per record', () => {
    assert.deepEqual(validateRecords([
      { attributes: [['a', '1']], contentBytes: new Uint8Array() },
      { attributes: [['a', '1'], ['a', '2'], [' ', 'x']], contentBytes: new Uint8Array() }
    ]), [
      "Record 2: duplicate attribute key 'a'.",
      'Record 2: attribute keys cannot be empty.'
    ]);
  });
});

test('cloneRecords copies attributes and content', () => {
  const original: FlowFileRecord[] = [{ attributes: [['a', '1']], contentBytes: bytes(1) }];
  const copy = cloneRecords(original);
  copy[0].attributes[0][1] = '2';
  copy[0].contentBytes[0] = 9;
  assert.deepEqual(original, [{ attributes: [['a', '1']], contentBytes: bytes(1) }]);
});
