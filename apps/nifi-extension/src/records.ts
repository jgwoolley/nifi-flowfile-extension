// Record helpers shared by the extension host. Nothing here depends on the vscode API, so it is unit-testable in plain Node.
import * as path from 'path';
import { FlowFileAttribute, FlowFileRecord } from './schemas';
import { createDefaultRecord, parseFlowFileStream } from './utils';

/**
 * A record in an open editor. `id` is stable for the life of the document so the webview can refer to records
 * across reorders and removals. `contentBytes` is never mutated, so snapshots may share it.
 */
export type EditorRecord = FlowFileRecord & { id: number };

/** What the webview gets: attributes and metadata, never the content itself. */
export type WebviewRecord = {
  id: number;
  attributes: FlowFileAttribute[];
  contentSize: number;
  filename: string;
};

export function toWebviewPayload(records: EditorRecord[]): WebviewRecord[] {
  return records.map((record, index) => ({
    id: record.id,
    attributes: record.attributes.map(([key, value]): FlowFileAttribute => [key, value]),
    contentSize: record.contentBytes.length,
    filename: getRecordFilename(record, index)
  }));
}

function normalizeAttributes(value: unknown): FlowFileAttribute[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .filter((attribute): attribute is unknown[] => Array.isArray(attribute) && attribute.length >= 2)
    .map((attribute): FlowFileAttribute => [String(attribute[0] ?? ''), String(attribute[1] ?? '')]);
}

/**
 * Applies the record list sent by the webview to the current records. Content is looked up by record id; records the
 * webview omits are removed and ids it doesn't know get fresh ids and empty content. Returns `current` unchanged when
 * the payload isn't a list.
 */
export function applyWebviewRecords(payload: unknown, current: EditorRecord[], nextId: () => number): EditorRecord[] {
  if (!Array.isArray(payload)) {
    return current;
  }

  const byId = new Map(current.map((record) => [record.id, record]));
  const used = new Set<number>();
  const records = payload.map((item): EditorRecord => {
    const candidate = (item ?? {}) as { id?: unknown; attributes?: unknown };
    const id = Number(candidate.id);
    const existing = Number.isInteger(id) && !used.has(id) ? byId.get(id) : undefined;
    if (existing) {
      used.add(existing.id);
    }
    return {
      id: existing ? existing.id : nextId(),
      attributes: normalizeAttributes(candidate.attributes),
      contentBytes: existing ? existing.contentBytes : new Uint8Array()
    };
  });

  return records.length > 0 ? records : [{ ...createDefaultRecord(), id: nextId() }];
}

/** A safe filename for a record's content: the `filename` attribute without any directories, or `record-N.bin`. */
export function getRecordFilename(record: FlowFileRecord, index: number): string {
  const filename = record.attributes.find(([key]) => key === 'filename')?.[1]?.trim() ?? '';
  const safeFilename = path.posix.basename(filename.replace(/\\/g, '/'));
  return safeFilename.length > 0 && safeFilename !== '.' && safeFilename !== '..' ? safeFilename : `record-${index + 1}.bin`;
}

export type FileInfo = {
  /** Directory containing the file, without the filename. */
  absoluteDir: string;
  /** Workspace-relative path of the file, '/'-separated. */
  relativePath: string;
  size: number;
  /** Creation and modification times in ms since the epoch. */
  ctime: number;
  mtime: number;
};

/**
 * NiFi core attributes for a file turned into a FlowFile.
 * https://github.com/apache/nifi/blob/main/nifi-api/src/main/java/org/apache/nifi/flowfile/attributes/CoreAttributes.java
 */
export function buildCoreAttributes(file: FileInfo): FlowFileAttribute[] {
  const segments = file.relativePath.split('/');
  const filename = segments.pop() || 'unknown';
  const relativeDir = segments.join('/') || '/';

  return [
    // The filename of the FlowFile. The filename should not contain any directory structure.
    ['filename', filename],
    // The FlowFile's path indicates the relative directory to which a FlowFile belongs and does not contain the filename.
    ['path', relativeDir],
    // The FlowFile's absolute path indicates the absolute directory to which a FlowFile belongs and does not contain the filename.
    ['absolute.path', file.absoluteDir || '/'],
    ['size', String(file.size)],
    ['file.creationTime', new Date(file.ctime).toISOString()],
    ['file.lastModifiedTime', new Date(file.mtime).toISOString()]
  ];
}

export type NamedStream = { name: string; bytes: Uint8Array };

export type MergeResult = {
  records: FlowFileRecord[];
  /** One message per input that couldn't be read completely. When non-empty, `records` must not be written. */
  errors: string[];
};

/** Concatenates the records of several FlowFile v3 streams. Empty inputs contribute nothing. */
export function mergeFlowFileStreams(inputs: NamedStream[]): MergeResult {
  const records: FlowFileRecord[] = [];
  const errors: string[] = [];

  for (const input of inputs) {
    if (input.bytes.length === 0) {
      continue;
    }

    const result = parseFlowFileStream(input.bytes);
    if (result.parseError) {
      errors.push(`${input.name}: ${result.parseError}`);
    } else {
      records.push(...result.records);
    }
  }

  if (errors.length === 0 && records.length === 0) {
    errors.push('The selected files contain no FlowFiles.');
  }

  return { records, errors };
}
