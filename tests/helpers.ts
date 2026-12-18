import type { Task, Snapshot } from '../packages/contracts.js';
export function snapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    id: 'snapshot-1',
    documentId: 'document-1',
    browserSessionId: 'browser-session-1',
    tabId: 12,
    url: 'https://example.com/apply',
    title: 'Application',
    text: 'Application workspace',
    observedAt: Date.now(),
    elements: [
      {
        ref: 'name',
        tag: 'input',
        type: 'text',
        label: 'Full name',
        role: '',
        value: '',
        effect: 'write',
      },
      { ref: 'file', tag: 'input', type: 'file', label: 'Document', role: '', effect: 'external' },
      {
        ref: 'submit',
        tag: 'button',
        type: 'submit',
        label: 'Submit',
        role: '',
        effect: 'external',
      },
    ],
    ...overrides,
  };
}
export function task(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    deviceId: 'device-1',
    goal: 'Apply',
    mode: 'assist',
    status: 'RUNNING',
    reason: '',
    version: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    origin: 'https://example.com',
    snapshot: snapshot(),
    files: [],
    messages: [],
    steps: 0,
    ...overrides,
  };
}
export async function until(check: () => boolean | Promise<boolean>, timeout = 2500) {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > timeout) throw new Error('Condition timed out.');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
