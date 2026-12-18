import type { Action, Task, Snapshot } from './contracts.js';
import { assertPublicWebUrl } from './contracts.js';

export function actionDestination(snapshot: Snapshot, action: Action): string {
  if (action.tool === 'navigate') return new URL(action.url).origin;
  if (action.tool === 'click') {
    const element = snapshot.elements.find((e) => e.ref === action.ref);
    const destination = element?.href || element?.formAction;
    if (destination) {
      const url = new URL(destination);
      if (!['http:', 'https:'].includes(url.protocol))
        throw new Error('This link or form uses an unsupported URL scheme.');
      if (url.origin !== new URL(snapshot.url).origin) assertPublicWebUrl(destination);
      return url.origin;
    }
  }
  return new URL(snapshot.url).origin;
}

export function actionPolicy(
  mode: Task['mode'],
  snapshot: Snapshot,
  action: Action,
): 'allow' | 'confirm' | 'deny' {
  if (action.tool === 'highlight' || action.tool === 'scroll') return 'allow';
  if (mode === 'guide') return 'deny';
  if (action.tool === 'navigate') {
    assertPublicWebUrl(action.url);
    return new URL(action.url).origin === new URL(snapshot.url).origin ? 'allow' : 'confirm';
  }
  const element = snapshot.elements.find((e) => e.ref === action.ref);
  if (!element) throw new Error('Target is missing from the current snapshot.');
  if (['password', 'hidden'].includes(element.type)) return 'deny';
  if (action.tool === 'upload') return 'confirm';
  if (action.tool === 'click') {
    actionDestination(snapshot, action);
    // Button labels are untrusted. All clicks other than checkbox/radio controls need review.
    return ['checkbox', 'radio'].includes(element.type) ? 'allow' : 'confirm';
  }
  return 'allow';
}

/**
 * JSON with object keys sorted at every level, so equal data always hashes the same no matter
 * how it was built or which store returned it (PostgreSQL json/jsonb, SQLite, the wire).
 * Like JSON.stringify, undefined object fields are omitted.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value))
    return `[${value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
  const entries = Object.keys(value as Record<string, unknown>)
    .sort()
    .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
    .map(
      (key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`,
    );
  return `{${entries.join(',')}}`;
}

export async function fingerprint(
  task: Pick<Task, 'id' | 'files' | 'mode'>,
  snapshot: Snapshot,
  action: Action,
): Promise<string> {
  const file =
    action.tool === 'upload' ? task.files.find((f) => f.ref === action.fileRef) : undefined;
  if (action.tool === 'upload' && !file)
    throw new Error('The selected file is not registered for this task.');
  const data = canonicalJson({
    taskId: task.id,
    mode: task.mode,
    url: snapshot.url,
    documentId: snapshot.documentId,
    snapshotId: snapshot.id,
    elements: snapshot.elements,
    action,
    fileHash: file?.hash,
  });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}
