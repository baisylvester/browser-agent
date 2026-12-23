import { beforeEach, afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import * as runtime from '../extension/lib/page-runtime';
import { selectedFile } from './helpers';

class FakeElement {
  tagName = 'DIV'; isConnected = true; innerText = ''; textContent = ''; style: Record<string, unknown> = {};
  hidden = false; id = ''; name = ''; disabled = false; isContentEditable = false;
  getBoundingClientRect() { return { width: 100, height: 30, top: 10, left: 10, bottom: 40, right: 110 }; }
  getAttribute(_name: string): string | null { return null; }
  scrollIntoView() {} focus() {} append(_node: unknown) {}
  attachShadow() { const box = new FakeElement(); return { host: this, innerHTML: '', querySelector: () => box }; }
}
class FakeInput extends FakeElement {
  override tagName = 'INPUT'; type = 'text'; value = ''; checked = false; autocomplete = ''; labels: FakeElement[] = [];
  files: File[] = []; changes = 0;
  constructor(type: string, id: string) { super(); this.type = type; this.id = id; this.name = id; }
  dispatchEvent(event: Event) { if (event.type === 'change') this.changes++; return true; }
}
class FakeSelect extends FakeElement {}
class FakeTextArea extends FakeElement {}
class FakeAnchor extends FakeElement {}
const descriptors = new Map<string, PropertyDescriptor | undefined>();
let upload: FakeInput; let field: FakeInput;
beforeEach(() => {
  upload = new FakeInput('file', 'document'); field = new FakeInput('text', 'name');
  const document = { title: 'Application', body: { innerText: 'Application form' }, documentElement: new FakeElement(),
    querySelectorAll: () => [field, upload], createElement: () => new FakeElement(), getElementById: () => null };
  const values: Record<string, unknown> = {
    document, location: { href: 'https://example.com/apply', origin: 'https://example.com' }, innerWidth: 1000, innerHeight: 800,
    getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }),
    HTMLInputElement: FakeInput, HTMLTextAreaElement: FakeTextArea, HTMLSelectElement: FakeSelect, HTMLAnchorElement: FakeAnchor,
    CSSStyleSheet: class { replaceSync() {} },
    DataTransfer: class { files: File[] = []; items = { add: (file: File) => this.files.push(file) }; },
  };
  for (const [name, value] of Object.entries(values)) { descriptors.set(name, Object.getOwnPropertyDescriptor(globalThis, name)); Object.defineProperty(globalThis, name, { configurable: true, value }); }
});
afterEach(() => { for (const [name, descriptor] of descriptors) { if (descriptor) Object.defineProperty(globalThis, name, descriptor); else Reflect.deleteProperty(globalThis, name); } descriptors.clear(); });

async function args(executionId: string) {
  const localFile = await selectedFile(); const page = runtime.snapshot();
  return { executionId, documentId: page.documentId, snapshotId: page.snapshotId, expiresAt: Date.now() + 1000,
    ref: page.elements.find(element => element.role === 'file_input')!.ref, localFile,
    grant: { fileId: localFile.file.id, sha256: localFile.file.sha256, origin: 'https://example.com', documentId: page.documentId, snapshotId: page.snapshotId, expiresAt: Date.now() + 1000 } };
}
test('page upload exposes exactly the approved bytes and signals attachment once', async () => {
  const request = await args('upload-valid'); await runtime.uploadFile(request);
  assert.equal(upload.files.length, 1); assert.equal(upload.files[0].name, 'brief.txt');
  assert.equal(await upload.files[0].text(), atob(request.localFile.data)); assert.equal(upload.changes, 1);
});
test('page edits after approval invalidate upload before any bytes are attached', async () => {
  const request = await args('upload-stale'); field.value = 'Changed after approval';
  await assert.rejects(() => runtime.uploadFile(request), /Page changed/);
  assert.equal(upload.files.length, 0); assert.equal(upload.changes, 0);
});
test('Stop while preparing an upload prevents its input and change events', async () => {
  const request = await args('upload-stop'); const pending = runtime.uploadFile(request);
  const rejected = assert.rejects(pending, /stopped/); runtime.revoke(request.executionId); await rejected;
  assert.equal(upload.files.length, 0); assert.equal(upload.changes, 0);
});
test('changed document bytes or destination are rejected before attachment', async () => {
  const request = await args('upload-tamper');
  await assert.rejects(() => runtime.uploadFile({ ...request, grant: { ...request.grant, origin: 'https://evil.example' } }), /authorization/);
  await assert.rejects(() => runtime.uploadFile({ ...request, localFile: { ...request.localFile, data: btoa('tampered') } }), /content changed/);
  assert.equal(upload.files.length, 0);
});
for (const property of ['disabled', 'readOnly'] as const) {
  test(`typing into a ${property} field is refused before website events fire`, async () => {
    (field as any)[property] = true;
    const page = runtime.snapshot();
    const ref = page.elements.find(element => element.type === 'text')!.ref;
    await assert.rejects(() => runtime.typeText({ ref, text: 'Must not be entered', documentId: page.documentId, snapshotId: page.snapshotId }), /disabled|read.only/i);
    assert.equal(field.changes, 0);
  });
}
