import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename, resolve } from 'node:path';
import { SqliteTaskStore } from '../packages/store/index.js';
import { Runtime } from '../packages/runtime/runtime.js';
import { createServer } from '../apps/api/server.js';
import type { Decision } from '../packages/contracts.js';
import { snapshot, task, until } from './helpers.js';

test('persistent recovery pauses tasks and preserves unknown effects and replayable events', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'browser-agent-test-'));
  try {
    const path = join(dir, 'store.sqlite');
    let store = new SqliteTaskStore(path);
    await store.commit(
      task({
        command: {
          id: 'c1',
          taskId: 'task-1',
          browserSessionId: 'browser-session-1',
          tabId: 12,
          snapshotId: 'snapshot-1',
          documentId: 'document-1',
          controlVersion: 0,
          expiresAt: Date.now() + 1000,
          action: { tool: 'click', ref: 'submit' },
        },
      }),
      'command.dispatched',
    );
    await store.close();
    store = new SqliteTaskStore(path);
    await store.recover();
    const recovered = await store.get('task-1', 'device-1');
    assert.equal(recovered.status, 'PAUSED');
    assert.equal(recovered.version, 1);
    assert.equal(recovered.lastResult?.status, 'UNKNOWN');
    assert.equal((await store.events('task-1', 'device-1', 1))[0].type, 'task.recovered');
    await assert.rejects(() => store.get('task-1', 'another-device'), /not found/);
    await store.close();
  } finally {
    if (
      dirname(resolve(dir)) !== resolve(tmpdir()) ||
      !basename(dir).startsWith('browser-agent-test-')
    ) {
      throw new Error('Refusing cleanup outside the dedicated test directory.');
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
test('no mutation is dispatched until authorization; changed page details invalidate approval', async () => {
  const store = new SqliteTaskStore(':memory:');
  const sent: any[] = [];
  const runtime = new Runtime(
    store,
    {
      async decide() {
        return {
          kind: 'action',
          message: 'Submit application',
          action: { tool: 'click', ref: 'submit' },
        };
      },
    },
    (_device, message) => {
      sent.push(message);
      return true;
    },
  );
  try {
    const created = await runtime.rpc('d1', 'create', {
      goal: 'Submit',
      mode: 'assist',
      snapshot: snapshot(),
    });
    await until(async () => Boolean((await store.get(created.id, 'd1')).pending));
    const pending = (await store.get(created.id, 'd1')).pending!;
    assert.equal(sent.filter((m) => m.type === 'command').length, 0);
    await assert.rejects(
      () =>
        runtime.rpc('d1', 'authorize', {
          taskId: created.id,
          approved: true,
          fingerprint: pending.fingerprint,
          snapshot: snapshot({ id: 'changed' }),
        }),
      /changed/,
    );
    await runtime.rpc('d1', 'authorize', {
      taskId: created.id,
      approved: true,
      fingerprint: pending.fingerprint,
      snapshot: snapshot(),
    });
    assert.equal(sent.filter((m) => m.type === 'command').length, 1);
    const command = (await store.get(created.id, 'd1')).command!;
    await runtime.rpc('d1', 'control', { taskId: created.id, operation: 'cancel', version: 1 });
    await runtime.rpc('d1', 'result', {
      taskId: created.id,
      commandId: command.id,
      status: 'SUCCEEDED',
      detail: 'Website accepted the request.',
      snapshot: snapshot({ text: 'Submission received' }),
    });
    assert.equal((await store.get(created.id, 'd1')).status, 'CANCELLED');
    assert.equal((await store.get(created.id, 'd1')).lastResult?.status, 'SUCCEEDED');
  } finally {
    runtime.shutdown();
    await store.close();
  }
});
test('a delayed model response cannot dispatch after takeover', async () => {
  const store = new SqliteTaskStore(':memory:');
  const sent: any[] = [];
  let resolve!: (decision: Decision) => void;
  const runtime = new Runtime(
    store,
    {
      decide: () =>
        new Promise((done) => {
          resolve = done;
        }),
    },
    (_device, message) => {
      sent.push(message);
      return true;
    },
  );
  const created = await runtime.rpc('d1', 'create', {
    goal: 'Fill name',
    mode: 'assist',
    snapshot: snapshot(),
  });
  await until(() => Boolean(resolve));
  await runtime.rpc('d1', 'control', { taskId: created.id, operation: 'takeover', version: 5 });
  resolve({
    kind: 'action',
    message: 'Fill',
    action: { tool: 'fill', ref: 'name', value: 'Alex' },
  });
  await new Promise((done) => setTimeout(done, 30));
  assert.equal(sent.filter((m) => m.type === 'command').length, 0);
  assert.equal((await store.get(created.id, 'd1')).version, 5);
  runtime.shutdown();
  await store.close();
});
test('unsupported completion evidence never marks a task completed', async () => {
  const store = new SqliteTaskStore(':memory:');
  const runtime = new Runtime(
    store,
    {
      async decide() {
        return {
          kind: 'answer',
          message: 'Submitted',
          complete: true,
          evidence: 'imaginary receipt',
        };
      },
    },
    () => true,
  );
  const created = await runtime.rpc('d1', 'create', {
    goal: 'Submit',
    mode: 'assist',
    snapshot: snapshot(),
  });
  await until(async () => (await store.get(created.id, 'd1')).status === 'PAUSED');
  assert.equal((await store.get(created.id, 'd1')).reason, 'RUNTIME_ERROR');
  runtime.shutdown();
  await store.close();
});
test('HTTP API rejects absent credentials, foreign origins, and DNS-rebinding hosts', async () => {
  const store = new SqliteTaskStore(':memory:');
  const { app } = await createServer({
    token: 'a-local-token-at-least-24-characters',
    port: 4317,
    store,
    model: {
      async decide() {
        return { kind: 'question', message: 'Ready' };
      },
    },
  });
  try {
    const url = '/api/tasks/nope?deviceId=d1';
    assert.equal((await app.inject({ url, headers: { host: '127.0.0.1:4317' } })).statusCode, 401);
    assert.equal(
      (await app.inject({ url: '/health', headers: { host: 'attacker.example:4317' } })).statusCode,
      403,
    );
    assert.equal(
      (
        await app.inject({
          url,
          headers: {
            host: '127.0.0.1:4317',
            authorization: 'Bearer a-local-token-at-least-24-characters',
            origin: 'https://evil.example',
          },
        })
      ).statusCode,
      401,
    );
  } finally {
    await app.close();
    await store.close();
  }
});

test('expired authorization can still be declined without dispatching its action', async () => {
  const store = new SqliteTaskStore(':memory:');
  const sent: any[] = [];
  const runtime = new Runtime(
    store,
    {
      async decide() {
        return { kind: 'question', message: 'Ready' };
      },
    },
    (_device, message) => {
      sent.push(message);
      return true;
    },
  );
  try {
    await store.commit(
      task({
        status: 'WAITING_FOR_USER',
        pending: {
          id: 'approval-1',
          action: { tool: 'click', ref: 'submit' },
          message: 'Submit',
          fingerprint: 'expired',
          expiresAt: Date.now() - 1000,
        },
      }),
      'authorization.requested',
    );
    const declined = await runtime.rpc('device-1', 'authorize', {
      taskId: 'task-1',
      approved: false,
      fingerprint: 'expired',
      snapshot: snapshot(),
    });
    assert.equal(declined.status, 'PAUSED');
    assert.equal(declined.pending, undefined);
    assert.equal(
      sent.some((message) => message.type === 'command'),
      false,
    );
  } finally {
    runtime.shutdown();
    await store.close();
  }
});

for (const method of ['control', 'message'] as const) {
  test(`invalid ${method} snapshot does not abort the current model step`, async () => {
    const store = new SqliteTaskStore(':memory:');
    let signal: AbortSignal | undefined;
    let release: (() => void) | undefined;
    const runtime = new Runtime(
      store,
      {
        decide(_task, currentSignal) {
          signal = currentSignal;
          return new Promise((done) => {
            release = () => done({ kind: 'question', message: 'Which option?' });
            currentSignal.addEventListener('abort', () => release?.(), { once: true });
          });
        },
      },
      () => true,
    );
    try {
      const created = await runtime.rpc('device-1', 'create', {
        goal: 'Read the form',
        mode: 'guide',
        snapshot: snapshot(),
      });
      await until(() => Boolean(signal));
      const request =
        method === 'control'
          ? {
              taskId: created.id,
              operation: 'resume',
              version: 1,
              snapshot: snapshot({ tabId: 99 }),
            }
          : {
              taskId: created.id,
              text: 'A correction',
              modality: 'chat',
              snapshot: snapshot({ tabId: 99 }),
            };
      await assert.rejects(() => runtime.rpc('device-1', method, request), /bound tab/);
      assert.equal(
        signal!.aborted,
        false,
        'Rejected input must not cancel the valid in-flight step.',
      );
      release!();
      await until(
        async () => (await store.get(created.id, 'device-1')).status === 'WAITING_FOR_USER',
      );
    } finally {
      runtime.shutdown();
      release?.();
      await new Promise((done) => setTimeout(done, 10));
      await store.close();
    }
  });
}
