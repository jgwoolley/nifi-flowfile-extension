import { FlowFileAttribute, FlowFileRecord } from "./schemas";

// FlowFile v3 stream format, as written by NiFi's FlowFilePackagerV3:
//   "NiFiFF3" | attribute count | (key, value)* | 8-byte content length | content
// Counts and string lengths use 2 bytes, or 0xFFFF followed by 4 bytes when the value is >= 0xFFFF.
// Strings are UTF-8.
const MAGIC_HEADER = new TextEncoder().encode('NiFiFF3');
const TWO_BYTE_LIMIT = 0xffff;
const MAX_FIELD_LENGTH = 0xffffffff;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8');

export type ParseResult = {
  records: FlowFileRecord[];
  /** Set when the stream could not be read to the end. `records` then holds only the records read before the error. */
  parseError?: string;
};

export function createDefaultRecord(): FlowFileRecord {
  return {
    attributes: [['filename', 'flowfile.txt']],
    contentBytes: new Uint8Array()
  };
}

export function cloneRecords(records: FlowFileRecord[]): FlowFileRecord[] {
  return records.map((record) => ({
    attributes: record.attributes.map(([key, value]) => [key, value]),
    contentBytes: record.contentBytes.slice()
  }));
}

class ByteCursor {
  private offset = 0;

  constructor(private readonly bytes: Uint8Array) { }

  hasMoreData(): boolean {
    return this.offset < this.bytes.length;
  }

  readUint8(): number {
    if (!this.hasMoreData()) {
      throw new Error('Unexpected end of file.');
    }

    const value = this.bytes[this.offset];
    this.offset += 1;
    return value;
  }

  readBytes(length: number): Uint8Array {
    if (length < 0 || this.offset + length > this.bytes.length) {
      throw new Error('Unexpected end of file while reading bytes.');
    }

    const result = this.bytes.slice(this.offset, this.offset + length);
    this.offset += length;
    return result;
  }
}

function assertMagicHeader(cursor: ByteCursor): void {
  for (let index = 0; index < MAGIC_HEADER.length; index += 1) {
    if (cursor.readUint8() !== MAGIC_HEADER[index]) {
      throw new Error(`Invalid FlowFile v3 header at byte ${index}.`);
    }
  }
}

function readFieldLength(cursor: ByteCursor): number {
  const first = cursor.readUint8();
  const second = cursor.readUint8();

  if (first === 0xff && second === 0xff) {
    const extended =
      (cursor.readUint8() << 24) |
      (cursor.readUint8() << 16) |
      (cursor.readUint8() << 8) |
      cursor.readUint8();

    return extended >>> 0;
  }

  return (first << 8) | second;
}

function readString(cursor: ByteCursor): string {
  const length = readFieldLength(cursor);
  return utf8Decoder.decode(cursor.readBytes(length));
}

function readLongAsNumber(cursor: ByteCursor): number {
  let value = 0n;

  for (let index = 0; index < 8; index += 1) {
    value = (value << 8n) | BigInt(cursor.readUint8());
  }

  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('Content length is larger than supported safe integer range.');
  }

  return Number(value);
}

function fieldLengthSize(length: number): number {
  return length < TWO_BYTE_LIMIT ? 2 : 6;
}

/** Writes into a preallocated buffer, so large records don't go through intermediate JS arrays. */
class ByteWriter {
  private offset = 0;

  constructor(readonly bytes: Uint8Array) { }

  writeFieldLength(length: number): void {
    if (length > MAX_FIELD_LENGTH) {
      throw new Error(`Field length ${length} exceeds the FlowFile v3 limit of ${MAX_FIELD_LENGTH} bytes.`);
    }

    if (length < TWO_BYTE_LIMIT) {
      this.bytes[this.offset++] = (length >>> 8) & 0xff;
      this.bytes[this.offset++] = length & 0xff;
      return;
    }

    this.bytes[this.offset++] = 0xff;
    this.bytes[this.offset++] = 0xff;
    this.bytes[this.offset++] = (length >>> 24) & 0xff;
    this.bytes[this.offset++] = (length >>> 16) & 0xff;
    this.bytes[this.offset++] = (length >>> 8) & 0xff;
    this.bytes[this.offset++] = length & 0xff;
  }

  writeBytes(bytes: Uint8Array): void {
    this.bytes.set(bytes, this.offset);
    this.offset += bytes.length;
  }

  writeLong(value: number): void {
    let remaining = BigInt(value);
    for (let index = 7; index >= 0; index -= 1) {
      this.bytes[this.offset + index] = Number(remaining & 0xffn);
      remaining >>= 8n;
    }
    this.offset += 8;
  }
}

export function parseFlowFileStream(bytes: Uint8Array): ParseResult {
  if (bytes.length === 0) {
    return { records: [createDefaultRecord()] };
  }

  const cursor = new ByteCursor(bytes);
  const records: FlowFileRecord[] = [];

  try {
    while (cursor.hasMoreData()) {
      assertMagicHeader(cursor);

      const attributeCount = readFieldLength(cursor);
      if (attributeCount <= 0) {
        throw new Error('FlowFile records must contain at least one attribute.');
      }

      const attributes: FlowFileAttribute[] = [];
      for (let index = 0; index < attributeCount; index += 1) {
        attributes.push([readString(cursor), readString(cursor)]);
      }

      const contentLength = readLongAsNumber(cursor);
      const contentBytes = cursor.readBytes(contentLength);
      records.push({
        attributes,
        contentBytes
      });
    }

    return {
      records: records.length > 0 ? records : [createDefaultRecord()]
    };
  } catch (error) {
    return {
      records: records.length > 0 ? records : [createDefaultRecord()],
      parseError: `FlowFile ${records.length + 1}: ${error instanceof Error ? error.message : 'Unknown parse error'}`
    };
  }
}

export function serializeFlowFileStream(records: FlowFileRecord[]): Uint8Array {
  // Encode every string once and size the output up front.
  const encoded = records.map((record) => ({
    attributes: record.attributes.map(([key, value]) => [utf8Encoder.encode(key), utf8Encoder.encode(value)] as const),
    contentBytes: record.contentBytes
  }));

  let size = 0;
  for (const record of encoded) {
    size += MAGIC_HEADER.length + fieldLengthSize(record.attributes.length) + 8 + record.contentBytes.length;
    for (const [key, value] of record.attributes) {
      size += fieldLengthSize(key.length) + key.length + fieldLengthSize(value.length) + value.length;
    }
  }

  const writer = new ByteWriter(new Uint8Array(size));
  for (const record of encoded) {
    writer.writeBytes(MAGIC_HEADER);
    writer.writeFieldLength(record.attributes.length);
    for (const [key, value] of record.attributes) {
      writer.writeFieldLength(key.length);
      writer.writeBytes(key);
      writer.writeFieldLength(value.length);
      writer.writeBytes(value);
    }
    writer.writeLong(record.contentBytes.length);
    writer.writeBytes(record.contentBytes);
  }

  return writer.bytes;
}

export function validateRecords(records: FlowFileRecord[]): string[] {
  const errors: string[] = [];

  if (records.length === 0) {
    errors.push('At least one FlowFile record is required.');
    return errors;
  }

  records.forEach((record, recordIndex) => {
    if (record.attributes.length === 0) {
      errors.push(`Record ${recordIndex + 1}: at least one attribute is required.`);
    }

    const keys = new Set<string>();
    for (const [key] of record.attributes) {
      if (key.trim().length === 0) {
        errors.push(`Record ${recordIndex + 1}: attribute keys cannot be empty.`);
      } else if (keys.has(key)) {
        errors.push(`Record ${recordIndex + 1}: duplicate attribute key '${key}'.`);
      } else {
        keys.add(key);
      }
    }
  });

  return errors;
}
