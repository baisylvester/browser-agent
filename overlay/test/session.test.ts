import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Session, type ModelGateway } from '../server/src/session';
import { confirmationSummary } from '../server/src/tools';
import type { ServerMessage } from '../shared/protocol';
import { selectedFile, until } from './helpers';

function modelTurns(turns: any[]): ModelGateway {
  return { async create() { const content = turns.shift() ?? [{ type: 'text', text: 'Done.' }]; return { content, stop_reason: content.some((block: any) => block.type === 'tool_use') ? 'tool_use' : 'end_turn' } as any; } };
}
const tool = (name: string, input: unknown) => [{ type: 'tool_use', id: `model-${name}`, name, input }];
const observed = 'URL: https://example.com/apply\nDocument: doc-1\nSnapshot: snap-1\n[e1] file_input "Document"';

test('server requires explicit file approval and dispatches metadata grant without bytes', async () => {
  const local = await selectedFile(); const sent: ServerMessage[] = []; let session!: Session;
  session = new Session(msg => {
    sent.push(msg);
    if (msg.type === 'tool_call') queueMicrotask(() => session.handle({ type: 'tool_result', id: msg.id, ok: true, result: msg.name === 'read_page' ? observed : 'Attached brief.txt.' }));
  }, modelTurns([tool('read_page', {}), tool('upload_file', { ref: 'e1', file_id: local.file.id })]));
  try {
    session.handle({ type: 'user_message', text: 'Upload my document', files: [local.file] });
    await until(() => sent.some(msg => msg.type === 'confirm_request'));
    assert.equal(sent.some(msg => msg.type === 'tool_call' && msg.name === 'upload_file'), false);
    const confirmation = sent.find(msg => msg.type === 'confirm_request')!;
    assert.equal(confirmation.type, 'confirm_request'); if (confirmation.type !== 'confirm_request') return;
    assert.match(confirmation.summary, /brief.txt.*https:\/\/example.com/);
    session.handle({ type: 'confirmation', id: confirmation.id, approved: true });
    await until(() => sent.some(msg => msg.type === 'status' && msg.state === 'idle'));
    const upload = sent.find(msg => msg.type === 'tool_call' && msg.name === 'upload_file');
    assert.equal(upload?.type, 'tool_call'); if (upload?.type !== 'tool_call') return;
    assert.equal(upload.uploadGrant?.sha256, local.file.sha256); assert.equal(upload.uploadGrant?.snapshotId, 'snap-1');
    assert.equal(JSON.stringify(sent).includes(local.data), false);
  } finally { session.close(); }
});
test('unselected files are rejected before confirmation or upload dispatch', async () => {
  const sent: ServerMessage[] = [];
  const session = new Session(msg => sent.push(msg), modelTurns([tool('upload_file', { ref: 'e1', file_id: 'invented' })]));
  session.handle({ type: 'user_message', text: 'Upload something' });
  await until(() => sent.some(msg => msg.type === 'status' && msg.state === 'idle'));
  assert.equal(sent.some(msg => msg.type === 'confirm_request' || msg.type === 'tool_call'), false);
  session.close();
});
test('Enter requires approval even when the model omits the irreversible flag', () => {
  assert.match(confirmationSummary('press_key', { key: 'Enter', ref: 'e1', irreversible: false }, new Map())!, /Press Enter/);
  assert.ok(confirmationSummary('upload_file', { ref: 'e1', file_id: 'f' }, new Map()));
});
test('Stop during model inference discards a late tool decision', async () => {
  const sent: ServerMessage[] = []; let release: ((value: any) => void) | undefined;
  const session = new Session(msg => sent.push(msg), { create: () => new Promise(done => { release = done; }) });
  session.handle({ type: 'user_message', text: 'Click a button' }); await until(() => Boolean(release));
  session.handle({ type: 'stop' }); release!({ content: tool('click', { ref: 'e1', irreversible: false }), stop_reason: 'tool_use' });
  await until(() => sent.some(msg => msg.type === 'status' && msg.state === 'idle'));
  assert.equal(sent.some(msg => msg.type === 'tool_call'), false); session.close();
});

test('an overlong user message is refused before any model call', () => {
  const sent: any[] = [];
  let calls = 0;
  const session = new Session(msg => sent.push(msg), { create: async () => { calls++; return { content: [], stop_reason: 'end_turn' } as any; } });
  session.handle({ type: 'user_message', text: 'x'.repeat(20_001) });
  assert.equal(calls, 0);
  assert.equal(sent[0].type, 'error');
});
