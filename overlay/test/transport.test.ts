import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { createAgentServer } from '../server/src/app';
import { selectedFile, until } from './helpers';

test('real WebSocket transport completes an approved upload exchange without sending file bytes', async () => {
  const local = await selectedFile('Transport test document.');
  const turns = [
    [{ type: 'tool_use', id: 'model-read', name: 'read_page', input: {} }],
    [{ type: 'tool_use', id: 'model-upload', name: 'upload_file', input: { ref: 'e1', file_id: local.file.id } }],
    [{ type: 'text', text: 'The page reports that the attachment was accepted.' }],
  ];
  const server = createAgentServer({ port: 0, model: { async create() {
    const content = turns.shift()!;
    return { content, stop_reason: content.some(block => block.type === 'tool_use') ? 'tool_use' : 'end_turn' } as any;
  } } });
  await once(server, 'listening');
  const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`, { origin: 'chrome-extension://local-test' });
  const messages: any[] = [];
  socket.on('message', data => {
    const message = JSON.parse(String(data)); messages.push(message);
    if (message.type === 'tool_call') {
      socket.send(JSON.stringify({ type: 'tool_result', id: message.id, ok: true, result: message.name === 'read_page'
        ? 'URL: https://example.com/apply\nDocument: real-wire-doc\nSnapshot: real-wire-snapshot\n[e1] file_input "Document"'
        : 'The website accepted brief.txt.' }));
    }
  });
  try {
    await once(socket, 'open');
    socket.send(JSON.stringify({ type: 'user_message', text: 'Attach my selected document.', files: [local.file] }));
    await until(() => messages.some(message => message.type === 'confirm_request'));
    assert.equal(messages.some(message => message.name === 'upload_file'), false);
    const confirmation = messages.find(message => message.type === 'confirm_request');
    socket.send(JSON.stringify({ type: 'confirmation', id: confirmation.id, approved: true }));
    await until(() => messages.some(message => message.type === 'status' && message.state === 'idle'));
    const upload = messages.find(message => message.name === 'upload_file');
    assert.equal(upload.uploadGrant.sha256, local.file.sha256);
    assert.equal(upload.uploadGrant.snapshotId, 'real-wire-snapshot');
    assert.equal(JSON.stringify(messages).includes(local.data), false);
  } finally { socket.terminate(); for (const client of server.clients) client.terminate(); await new Promise<void>(done => server.close(() => done())); }
});

test('real WebSocket server rejects foreign website origins', async () => {
  const server = createAgentServer({ port: 0 }); await once(server, 'listening');
  const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`, { origin: 'https://evil.example' });
  try { await assert.rejects(once(socket, 'open'), /Unexpected server response: 40[13]/); }
  finally { socket.terminate(); await new Promise<void>(done => server.close(() => done())); }
});
