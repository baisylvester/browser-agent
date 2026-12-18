import type { FileDescriptor } from './protocol.ts';

export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_FILES = 10;

export function validateFile(file: FileDescriptor): FileDescriptor {
  if (!file || typeof file.id !== 'string' || !file.id || file.id.length > 128 ||
      typeof file.name !== 'string' || !file.name || file.name.length > 255 || /[\r\n\0]/.test(file.name) ||
      !Number.isInteger(file.size) || file.size < 0 || file.size > MAX_FILE_BYTES ||
      typeof file.mime !== 'string' || file.mime.length > 255 ||
      typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256)) {
    throw new Error('Invalid attachment metadata. Files must be at most 5 MB.');
  }
  return { id: file.id, name: file.name, size: file.size, mime: file.mime, sha256: file.sha256 };
}

export function pageIdentity(text: string) {
  const url = /^URL: (.+)$/m.exec(text)?.[1];
  const documentId = /^Document: (.+)$/m.exec(text)?.[1];
  const snapshotId = /^Snapshot: (.+)$/m.exec(text)?.[1];
  if (!url || !documentId || !snapshotId) throw new Error('Read the page again before uploading.');
  const parsed = new URL(url);
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Uploads require a website tab.');
  return { origin: parsed.origin, documentId, snapshotId };
}
