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
    assert.equal(typeof body.messages[1].content, 'string', 'DOM-only providers keep text content');
    const visualTask = task();
    visualTask.snapshot.screenshot = {
      dataUrl: 'data:image/jpeg;base64,/9j/2Q==',
      width: 800,
      height: 600,
      capturedAt: Date.now(),
    };
    await model.decide(visualTask, new AbortController().signal);
    const parts = body.messages[1].content;
    assert.equal(parts[0].type, 'text');
    assert.equal(JSON.parse(parts[0].text).page.screenshot, undefined);
    assert.equal(JSON.parse(parts[0].text).screen.width, 800);
    assert.deepEqual(parts[1], {
      type: 'image_url',
      image_url: { url: visualTask.snapshot.screenshot.dataUrl, detail: 'high' },
    });
    assert.equal(
      JSON.stringify(body).split(visualTask.snapshot.screenshot.dataUrl).length,
      2,
      'image occurs once',
    );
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
