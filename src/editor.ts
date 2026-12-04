// Webview script for the FlowFile v3 editor. The extension host owns the document: every change made here is sent
// to it immediately as an 'edit' (so VS Code tracks dirty state, undo/redo and Ctrl+S), and it sends back 'update'
// messages when the document changes for other reasons (undo, revert, added FlowFiles).
import type { FlowFileAttribute } from "./schemas";

interface VsCodeApi {
  postMessage(message: unknown): void;
}

declare function acquireVsCodeApi(): VsCodeApi;

/** Mirrors WebviewRecord in records.ts. */
type ViewRecord = {
  id: number;
  attributes: FlowFileAttribute[];
  contentSize: number;
  filename: string;
};

interface IncomingMessage {
  type: 'update' | 'validation';
  payload?: unknown;
  schemaHint?: string;
  validation?: string[];
  parseError?: string;
  selectId?: number;
}

(function () {
  const vscode = acquireVsCodeApi();

  let records: ViewRecord[] = [];
  let selectedId: number | undefined;

  const schemaHint = document.getElementById('schema-hint') as HTMLParagraphElement;
  const recordSelect = document.getElementById('record-select') as HTMLSelectElement;
  const addRecordButton = document.getElementById('add-record') as HTMLButtonElement;
  const removeRecordButton = document.getElementById('remove-record') as HTMLButtonElement;
  const attributesContainer = document.getElementById('attributes') as HTMLDivElement;
  const addAttributeButton = document.getElementById('add-attribute') as HTMLButtonElement;
  const contentSummary = document.getElementById('content-summary') as HTMLParagraphElement;
  const openContentButton = document.getElementById('open-content') as HTMLButtonElement;
  const validateButton = document.getElementById('validate') as HTMLButtonElement;
  const saveButton = document.getElementById('save') as HTMLButtonElement;
  const validationList = document.getElementById('validation-list') as HTMLUListElement;

  function normalizeRecords(payload: unknown): ViewRecord[] {
    if (!Array.isArray(payload)) {
      return [];
    }

    return payload.map((item: unknown): ViewRecord => {
      const record = (item ?? {}) as Partial<ViewRecord>;
      return {
        id: Number(record.id),
        attributes: Array.isArray(record.attributes)
          ? record.attributes
            .filter((attribute: unknown): attribute is unknown[] => Array.isArray(attribute) && attribute.length >= 2)
            .map((attribute): FlowFileAttribute => [String(attribute[0] ?? ''), String(attribute[1] ?? '')])
          : [],
        contentSize: Number(record.contentSize) || 0,
        filename: String(record.filename ?? '')
      };
    });
  }

  function currentRecord(): ViewRecord | undefined {
    return records.find((record) => record.id === selectedId);
  }

  function recordLabel(record: ViewRecord, index: number): string {
    return record.attributes.find(([key]) => key === 'filename')?.[1] || `FlowFile ${index + 1}`;
  }

  function postEdit(label: string, coalesceKey?: string): void {
    vscode.postMessage({
      type: 'edit',
      label,
      coalesceKey,
      payload: records.map((record) => ({ id: record.id, attributes: record.attributes }))
    });
  }

  function renderRecordOptions(): void {
    recordSelect.replaceChildren(...records.map((record, index) => {
      const option = document.createElement('option');
      option.value = String(record.id);
      option.textContent = recordLabel(record, index);
      return option;
    }));
    recordSelect.value = String(selectedId);
    removeRecordButton.disabled = records.length <= 1;
  }

  function createAttributeRow(key: string, value: string): HTMLInputElement {
    const row = document.createElement('div');
    row.className = 'attribute-row';

    const keyInput = document.createElement('input');
    keyInput.type = 'text';
    keyInput.placeholder = 'key';
    keyInput.value = key;

    const valueInput = document.createElement('input');
    valueInput.type = 'text';
    valueInput.placeholder = 'value';
    valueInput.value = value;

    const removeButton = document.createElement('button');
    removeButton.type = 'button';
    removeButton.textContent = 'Remove';
    removeButton.addEventListener('click', () => {
      row.remove();
      attributesChanged('Remove Attribute');
    });

    keyInput.addEventListener('input', () => attributesChanged('Edit Attribute', `attributes:${selectedId}`));
    valueInput.addEventListener('input', () => attributesChanged('Edit Attribute', `attributes:${selectedId}`));

    row.append(keyInput, valueInput, removeButton);
    attributesContainer.appendChild(row);
    return keyInput;
  }

  /** Reads the attribute rows back into the selected record and sends the edit. Rows without a key are left out. */
  function attributesChanged(label: string, coalesceKey?: string): void {
    const record = currentRecord();
    if (!record) {
      return;
    }

    const attributes: FlowFileAttribute[] = [];
    attributesContainer.querySelectorAll('.attribute-row').forEach((row) => {
      const [keyInput, valueInput] = Array.from(row.querySelectorAll('input'));
      const key = keyInput.value.trim();
      if (key.length > 0) {
        attributes.push([key, valueInput.value]);
      }
    });

    record.attributes = attributes;
    const index = records.indexOf(record);
    const option = recordSelect.options[index];
    if (option) {
      option.textContent = recordLabel(record, index);
    }
    postEdit(label, coalesceKey);
  }

  function renderCurrentRecord(): void {
    const record = currentRecord();
    attributesContainer.replaceChildren();

    if (!record || record.attributes.length === 0) {
      createAttributeRow('', '');
    } else {
      record.attributes.forEach(([key, value]) => createAttributeRow(key, value));
    }

    contentSummary.textContent = `${record?.contentSize ?? 0} bytes`;
    openContentButton.disabled = !record;
  }

  function renderValidation(messages?: string[], parseError?: string): void {
    const items: string[] = [];
    if (parseError) {
      items.push(`Parse error: ${parseError}. Only the FlowFiles before the error are shown; saving over this file discards the rest.`);
    }
    items.push(...(Array.isArray(messages) ? messages : []));
    if (items.length === 0) {
      items.push('No validation errors.');
    }

    validationList.replaceChildren(...items.map((text) => {
      const item = document.createElement('li');
      item.textContent = text;
      return item;
    }));
  }

  recordSelect.addEventListener('change', () => {
    selectedId = Number(recordSelect.value);
    renderCurrentRecord();
  });

  addRecordButton.addEventListener('click', () => {
    vscode.postMessage({ type: 'addFlowFiles' });
  });

  removeRecordButton.addEventListener('click', () => {
    const index = records.findIndex((record) => record.id === selectedId);
    if (records.length <= 1 || index < 0) {
      return;
    }

    records.splice(index, 1);
    selectedId = records[Math.min(index, records.length - 1)].id;
    renderRecordOptions();
    renderCurrentRecord();
    postEdit('Remove FlowFile');
  });

  addAttributeButton.addEventListener('click', () => {
    // An empty row isn't part of the document until it gets a key.
    createAttributeRow('', '').focus();
  });

  openContentButton.addEventListener('click', () => {
    vscode.postMessage({ type: 'openContent', recordId: selectedId });
  });

  validateButton.addEventListener('click', () => {
    vscode.postMessage({ type: 'validate' });
  });

  saveButton.addEventListener('click', () => {
    vscode.postMessage({ type: 'save' });
  });

  window.addEventListener('message', (event: MessageEvent<IncomingMessage>) => {
    const message = event.data;
    switch (message.type) {
      case 'update': {
        const previousIndex = Math.max(0, records.findIndex((record) => record.id === selectedId));
        records = normalizeRecords(message.payload);
        if (message.selectId !== undefined && records.some((record) => record.id === message.selectId)) {
          selectedId = message.selectId;
        } else if (!records.some((record) => record.id === selectedId)) {
          selectedId = records[Math.min(previousIndex, records.length - 1)]?.id;
        }
        schemaHint.textContent = message.schemaHint || '';
        renderRecordOptions();
        renderCurrentRecord();
        renderValidation(message.validation, message.parseError);
        break;
      }
      case 'validation':
        renderValidation(message.validation, message.parseError);
        break;
      default:
        break;
    }
  });

  vscode.postMessage({ type: 'requestData' });
})();
