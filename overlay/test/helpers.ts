import type { FileDescriptor, PageSnapshot } from '../shared/protocol';
export async function selectedFile(text = 'A user-selected document.') {
  const bytes = new TextEncoder().encode(text);
  const sha256 = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(byte => byte.toString(16).padStart(2, '0')).join('');
  const file: FileDescriptor = { id: 'file-1', name: 'brief.txt', size: bytes.length, mime: 'text/plain', sha256 };
  return { file, data: btoa(text) };
}
export const page: PageSnapshot = { documentId: 'document-1', snapshotId: 'snapshot-1', url: 'https://example.com/apply', title: 'Application', text: 'Application form', elements: [] };
export async function until(test: () => boolean) {
  const started = Date.now();
  while (!test()) { if (Date.now() - started > 2000) throw new Error('Condition timed out.'); await new Promise(done => setTimeout(done, 5)); }
}
export class Event {
  listeners: ((...args: any[]) => unknown)[] = [];
  addListener = (listener: (...args: any[]) => unknown) => this.listeners.push(listener);
  removeListener = (listener: (...args: any[]) => unknown) => { this.listeners = this.listeners.filter(value => value !== listener); };
  emit(...args: any[]) { for (const listener of this.listeners) listener(...args); }
}
