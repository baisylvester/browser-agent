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
    assert.deepEqual(body.response_format, { type: 'json_object' });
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

for (const workspaceId of [undefined, 'wrkspc_test']) {
  test(`Anthropic sends strict image decisions (workspace ${workspaceId ?? 'unset'})`, async (t) => {
    let request: any;
    let headers: Headers;
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      assert.equal(url, 'https://api.anthropic.com/v1/chat/completions');
      request = JSON.parse(init.body as string);
      headers = new Headers(init.headers);
      assert.equal(request.response_format.type, 'json_schema');
      assert.equal(request.response_format.json_schema.strict, true);
      const schema = request.response_format.json_schema.schema;
      assert.equal(schema.type, 'object');
      assert.deepEqual(schema.required, ['decision']);
      assert.equal(schema.additionalProperties, false);
      assert.deepEqual(
        schema.properties.decision.anyOf.map((option: any) => option.properties.kind.const),
        ['action', 'answer', 'question'],
      );
      assert.equal(JSON.stringify(schema).includes('"oneOf"'), false);
      assert.equal(JSON.stringify(schema).includes('"maxLength"'), false);
      return Response.json({
        choices: [
          {
            message: {
              content:
                '```json\n{"decision":{"kind":"answer","message":"A red square.","complete":true,"evidence":"Application workspace"}}\n```',
            },
          },
        ],
      });
    });
    const model = new CompatibleModel({
      baseUrl: 'https://api.anthropic.com/v1/',
      apiKey: 'test-provider-key',
      model: 'claude-sonnet-5-5',
      workspaceId,
    });
    const visualTask = task();
    visualTask.snapshot.screenshot = {
      dataUrl: 'data:image/jpeg;base64,/9j/2Q==',
      width: 800,
      height: 600,
      capturedAt: Date.now(),
    };
    const decision = await model.decide(visualTask, new AbortController().signal);
    assert.equal(decision.kind, 'answer');
    assert.equal(request.model, 'claude-sonnet-5-5');
    assert.equal(
      request.messages[1].content[1].image_url.url,
      visualTask.snapshot.screenshot.dataUrl,
    );
    assert.equal(headers!.get('authorization'), 'Bearer test-provider-key');
    assert.equal(headers!.get('anthropic-workspace-id'), workspaceId ?? null);
    assert.equal(JSON.stringify(request).includes('test-provider-key'), false);
  });
}

test('Anthropic matching uses the hostname and never sends its workspace header to other hosts', async (t) => {
  let request: any;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    request = JSON.parse(init.body as string);
    assert.equal(new Headers(init.headers).has('anthropic-workspace-id'), false);
    return Response.json({
      choices: [{ message: { content: '{"kind":"question","message":"Please clarify."}' } }],
    });
  });
  const model = new CompatibleModel({
    baseUrl: 'https://api.anthropic.com.example/v1',
    apiKey: 'test-provider-key',
    model: 'test-model',
    workspaceId: 'wrkspc_test',
  });
  await model.decide(task(), new AbortController().signal);
  assert.deepEqual(request.response_format, { type: 'json_object' });
});

test('fenced JSON cannot bypass decision tool validation', async (t) => {
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({
      choices: [
        {
          message: {
            content:
              '```json\n{"decision":{"kind":"action","message":"Execute","action":{"tool":"shell","command":"anything"}}}\n```',
          },
        },
      ],
    }),
  );
  const model = new CompatibleModel({
    baseUrl: 'https://api.anthropic.com/v1',
    apiKey: 'test-provider-key',
    model: 'claude-sonnet-5-5',
  });
  await assert.rejects(() => model.decide(task(), new AbortController().signal));
});

test('strict provider output still obeys local message length bounds', async (t) => {
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({
      choices: [
        {
          message: {
            content: JSON.stringify({ decision: { kind: 'question', message: 'x'.repeat(3001) } }),
          },
        },
      ],
    }),
  );
  const model = new CompatibleModel({
    baseUrl: 'https://api.anthropic.com/v1',
    apiKey: 'test-provider-key',
    model: 'claude-sonnet-5-5',
  });
  await assert.rejects(() => model.decide(task(), new AbortController().signal));
});
