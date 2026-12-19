import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { checkServerConfig, socketProtocols } from '../extension/lib/server-config';
import { createAgentServer } from '../server/src/app';

const TOKEN = 'k'.repeat(40);

test('server settings refuse clear-text tokens to remote hosts and malformed values', () => {
  assert.equal(checkServerConfig({ url: 'ws://localhost:8787', token: '' }), null);
  assert.equal(checkServerConfig({ url: 'ws://127.0.0.1:8787', token: TOKEN }), null);
  assert.equal(checkServerConfig({ url: 'wss://agent.example.com', token: TOKEN }), null);
  assert.match(checkServerConfig({ url: 'ws://agent.example.com', token: TOKEN })!, /wss:\/\//);
  assert.match(checkServerConfig({ url: 'https://agent.example.com', token: '' })!, /must start with wss/);
  assert.match(checkServerConfig({ url: 'not a url', token: '' })!, /not a valid URL/);
  assert.match(checkServerConfig({ url: 'wss://agent.example.com/?token=x', token: '' })!, /\? or #/);
  assert.match(checkServerConfig({ url: 'wss://agent.example.com', token: 'short' })!, /at least 32/);
  assert.match(checkServerConfig({ url: 'wss://agent.example.com', token: 'x'.repeat(31) + ',' })!, /letters, digits/);
  assert.equal(socketProtocols(''), undefined);
});

test("the extension's token protocols are accepted by the real token-protected server", async () => {
  const server = createAgentServer({ port: 0, token: TOKEN }); await once(server, 'listening');
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const good = new WebSocket(url, socketProtocols(TOKEN));
    await once(good, 'open');
    assert.equal(good.protocol, 'browser-agent.v1');
    good.close();
    const wrong = new WebSocket(url, socketProtocols('w'.repeat(40)));
    const [event] = await once(wrong, 'error');
    assert.equal((event as Event).type, 'error');
  } finally { for (const client of server.clients) client.terminate(); await new Promise<void>(done => server.close(() => done())); }
});
