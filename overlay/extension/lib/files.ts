import type { FileDescriptor } from '../../shared/protocol';
import { MAX_FILES, MAX_FILE_BYTES, validateFile } from '../../shared/files';

export interface LocalFile { file: FileDescriptor; data: string }
export class FileVault {
  private files = new Map<string, LocalFile>();
  list() { return [...this.files.values()].map(value => value.file); }
  get(id: string) {
    const local = this.files.get(id);
    if (!local) throw new Error('File bytes are unavailable. Attach the document again before starting a new task.');
    return local;
  }
  remove(id: string) { this.files.delete(id); }
  async add(local: LocalFile) {
    const file = validateFile(local.file);
    if (typeof local.data !== 'string' || local.data.length > Math.ceil(MAX_FILE_BYTES / 3) * 4) throw new Error('Attachment exceeds 5 MB.');
    const bytes = Uint8Array.from(atob(local.data), char => char.charCodeAt(0));
    if (bytes.length !== file.size) throw new Error('Attachment byte count changed.');
    const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(byte => byte.toString(16).padStart(2, '0')).join('');
    if (hash !== file.sha256) throw new Error('Attachment content identity changed.');
    if (this.files.has(file.id)) throw new Error('This file identifier is already registered.');
    if (this.files.size >= MAX_FILES) throw new Error('At most 10 files can be attached.');
    this.files.set(file.id, { file, data: local.data });
  }
}
