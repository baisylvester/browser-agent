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

const TOKEN = 'a'.repeat(16) + 'B'.repeat(16) + '_test-token';
const closeServer = (server: ReturnType<typeof createAgentServer>) => new Promise<void>(done => server.close(() => done()));
const connect = (server: ReturnType<typeof createAgentServer>, protocols?: string[]) =>
  new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`, protocols, { origin: 'chrome-extension://local-test' });

test('a token-protected server refuses a missing or wrong token before any session starts', async () => {
  const server = createAgentServer({ port: 0, token: TOKEN }); await once(server, 'listening');
  try {
    for (const protocols of [undefined, ['browser-agent.v1'], ['browser-agent.v1', `auth.${TOKEN}x`], ['browser-agent.v1', 'auth.']]) {
      const socket = connect(server, protocols);
      await assert.rejects(once(socket, 'open'), /Unexpected server response: 401/);
      socket.terminate();
    }
    assert.equal(server.clients.size, 0);
  } finally { await closeServer(server); }
});

test('a token-protected server accepts the right token and echoes only the public protocol', async () => {
  const server = createAgentServer({ port: 0, token: TOKEN }); await once(server, 'listening');
  const socket = connect(server, ['browser-agent.v1', `auth.${TOKEN}`]);
  try {
    await once(socket, 'open');
    assert.equal(socket.protocol, 'browser-agent.v1');
    socket.send('not json');
    const [reply] = await once(socket, 'message');
    assert.equal(JSON.parse(String(reply)).type, 'error');
  } finally { socket.terminate(); for (const client of server.clients) client.terminate(); await closeServer(server); }
});

test('the server will not listen beyond loopback without a token, nor with a short one', () => {
  assert.throws(() => createAgentServer({ port: 0, host: '0.0.0.0' }), /without AGENT_TOKEN/);
  assert.throws(() => createAgentServer({ port: 0, token: 'short' }), /at least 32 characters/);
});

test('real WebSocket server rejects foreign website origins', async () => {
  const server = createAgentServer({ port: 0 }); await once(server, 'listening');
  const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`, { origin: 'https://evil.example' });
  try { await assert.rejects(once(socket, 'open'), /Unexpected server response: 40[13]/); }
  finally { socket.terminate(); await new Promise<void>(done => server.close(() => done())); }
});

test('an allow-listed website origin connects; others stay refused', async () => {
  const server = createAgentServer({ port: 0, origins: ['http://localhost:3000'] }); await once(server, 'listening');
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const ok = new WebSocket(url, { origin: 'http://localhost:3000' });
  const bad = new WebSocket(url, { origin: 'http://localhost:3001' });
  try {
    await once(ok, 'open');
    await assert.rejects(once(bad, 'open'), /Unexpected server response: 40[13]/);
  } finally { ok.terminate(); bad.terminate(); await new Promise<void>(done => server.close(() => done())); }
});

test('the server caps simultaneous connections and oversized messages', async () => {
  const server = createAgentServer({ port: 0, maxConnections: 1, model: { async create() { throw new Error('not called'); } } });
  await once(server, 'listening');
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const first = new WebSocket(url, { origin: 'chrome-extension://local-test' });
  const second = new WebSocket(url, { origin: 'chrome-extension://local-test' });
  try {
    await once(first, 'open');
    const [busy] = await once(second, 'close');
    assert.equal(busy, 1013);
    first.send('x'.repeat(4 * 1024 * 1024 + 1));
    const [tooBig] = await once(first, 'close');
    assert.equal(tooBig, 1009);
  } finally {
    first.terminate(); second.terminate();
    await new Promise(resolve => server.close(resolve));
  }
});
