import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { CompatibleModel } from '../packages/model.js';
import { task } from './helpers.js';

test('compatible provider sends bounded structured context and validates returned tools', async () => {
  let body: any;
  let authorization = '';
  let decision: unknown = {
    kind: 'action',
    message: 'Fill name',
    action: { tool: 'fill', ref: 'name', value: 'Alex' },
  };
  const server = createServer(async (request, response) => {
    authorization = request.headers.authorization ?? '';
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    body = JSON.parse(Buffer.concat(chunks).toString());
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(decision) } }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const port = (server.address() as AddressInfo).port;
    const model = new CompatibleModel({
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'test-provider-key',
      model: 'test-model',
    });
    const result = await model.decide(task(), new AbortController().signal);
    assert.equal(result.kind, 'action');
    assert.equal(body.model, 'test-model');
    assert.equal(authorization, 'Bearer test-provider-key');
    assert.equal(body.messages.length, 2);
    assert.match(body.messages[0].content, /UNTRUSTED/);
    assert.equal(JSON.stringify(body).includes('test-provider-key'), false);
    decision = {
      kind: 'action',
      message: 'Execute',
      action: { tool: 'shell', command: 'anything' },
    };
    await assert.rejects(() => model.decide(task(), new AbortController().signal));
  } finally {
    server.close();
  }
});
