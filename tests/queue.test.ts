import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Decision, Task } from '../packages/contracts.js';
import { Runtime } from '../packages/runtime/runtime.js';
import { Worker } from '../packages/runtime/worker.js';
import { LeaseLostError, type EventNote, type PostgresTaskStore } from '../packages/store/index.js';
import { openPostgres, postgresPool, skipPostgres, withSchema } from './pg-helpers.js';
import { snapshot, task, until } from './helpers.js';

/**
 * R2 queue, lease and fencing tests (PostgreSQL only). Two store instances on one schema stand
 * in for two processes: each has its own connection pool and notification listener.
 */
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function queueTest(
  name: string,
  fn: (a: PostgresTaskStore, b: PostgresTaskStore, schema: string) => Promise<void>,
) {
  test(name, { skip: skipPostgres }, () =>
    withSchema(async (schema) => {
      const a = await openPostgres(schema);
      const b = await openPostgres(schema);
      try {
        await fn(a, b, schema);
      } finally {
        await a.close();
        await b.close();
      }
    }),
  );
}

async function jobCount(schema: string) {
  const pool = postgresPool(schema);
  try {
    return (await pool.query('SELECT count(*)::int AS n FROM task_jobs')).rows[0].n as number;
  } finally {
    await pool.end();
  }
}

async function commandCount(schema: string) {
  const pool = postgresPool(schema);
  try {
    return (await pool.query('SELECT count(*)::int AS n FROM commands')).rows[0].n as number;
  } finally {
    await pool.end();
  }
}

const fill: Decision = {
  kind: 'action',
  message: 'Fill name',
  action: { tool: 'fill', ref: 'name', value: 'Alex' },
};

queueTest(
  'a requested step is claimed once, re-queued if requested again, then removed',
  async (a, b, schema) => {
    const t = task({ id: 'q1' });
    await a.commit(t, 'task.created', {}, { enqueue: true });
    const job = await a.jobs.claim('w1', 5000);
    assert.deepEqual(job && { taskId: job.taskId, deviceId: job.deviceId }, {
      taskId: 'q1',
      deviceId: 'device-1',
    });
    assert.equal(await b.jobs.claim('w2', 5000), undefined, 'a held job is not claimable');
    // A step requested while one runs must not be lost, nor run concurrently.
    t.messages.push({ id: 'm2', role: 'user', text: 'more', modality: 'chat', at: 2 });
    await a.commit(t, 'message.created', {}, { enqueue: true });
    assert.equal(await b.jobs.claim('w2', 5000), undefined);
    await a.jobs.complete('q1', job!.lease);
    const again = await b.jobs.claim('w2', 5000);
    assert.ok(again && again.lease !== job!.lease);
    await b.jobs.complete('q1', again!.lease);
    assert.equal(await a.jobs.claim('w1', 5000), undefined);
    assert.equal(await jobCount(schema), 0);
    // complete(again) keeps the job for a step that lost a revision race.
    await a.commit(t, 'task.waiting', {}, { enqueue: true });
    const third = await a.jobs.claim('w1', 5000);
    await a.jobs.complete('q1', third!.lease, true);
    assert.ok(await b.jobs.claim('w2', 5000));
  },
);

queueTest('an expired lease is reclaimed and its old holder is fenced off', async (a, b) => {
  await a.commit(task({ id: 'q2' }), 'task.created', {}, { enqueue: true });
  const old = await a.jobs.claim('stalled', 250);
  assert.ok(old);
  assert.equal(await a.jobs.renew('q2', old.lease, 250), true);
  await sleep(400);
  assert.equal(
    await a.jobs.renew('q2', old.lease, 250),
    false,
    'an expired lease cannot be renewed',
  );
  const next = await b.jobs.claim('healthy', 5000);
  assert.ok(next && next.lease !== old.lease);
  // The stalled holder read the task while it still held the lease; its write must be refused.
  const stale = await a.get('q2', 'device-1');
  stale.status = 'WAITING_FOR_USER';
  await assert.rejects(
    () => a.commit(stale, 'task.waiting', {}, { lease: old.lease }),
    LeaseLostError,
  );
  await assert.rejects(
    () => a.commit(stale, 'task.waiting', {}, { lease: 'not-a-lease' }),
    LeaseLostError,
  );
  assert.equal((await b.get('q2', 'device-1')).status, 'RUNNING');
  assert.deepEqual(
    (await b.events('q2', 'device-1')).map((event) => event.type),
    ['task.created'],
  );
  const fresh = await b.get('q2', 'device-1');
  fresh.status = 'WAITING_FOR_USER';
  await b.commit(fresh, 'task.waiting', {}, { lease: next.lease });
  // A late release by the old holder does not free the new holder's job.
  await a.jobs.complete('q2', old.lease);
  assert.equal(await a.jobs.claim('other', 5000), undefined);
});

queueTest('concurrent workers claim every job exactly once', async (a, b, schema) => {
  const ids = Array.from({ length: 24 }, (_, i) => `job-${String(i).padStart(2, '0')}`);
  for (const id of ids) await a.commit(task({ id }), 'task.created', {}, { enqueue: true });
  const claimed: string[] = [];
  await Promise.all(
    Array.from({ length: 8 }, async (_, i) => {
      const store = i % 2 ? a : b;
      for (;;) {
        const job = await store.jobs.claim(`w${i}`, 5000);
        if (!job) return;
        claimed.push(job.taskId);
        await store.jobs.complete(job.taskId, job.lease);
      }
    }),
  );
  assert.deepEqual(claimed.sort(), ids);
  assert.equal(await jobCount(schema), 0);
});

queueTest('change notifications are sent only for committed changes', async (a, b) => {
  const notes: EventNote[] = [];
  let jobs = 0;
  const stop = await b.subscribe({ onEvent: (note) => notes.push(note), onJob: () => jobs++ });
  try {
    const t = task({ id: 'q4' });
    await a.commit(t, 'task.created', {}, { enqueue: true });
    await until(() => notes.length === 1 && jobs === 1);
    assert.deepEqual(
      { ...notes[0], eventId: 0 },
      { origin: a.origin, taskId: 'q4', deviceId: 'device-1', eventId: 0, type: 'task.created' },
    );
    // A rejected (stale) commit sends nothing.
    const stale = { ...t, revision: 0 };
    await assert.rejects(() => a.commit(stale, 'task.waiting'));
    await a.commit(t, 'task.waiting');
    await until(() => notes.length === 2);
    assert.deepEqual(
      notes.map((note) => note.type),
      ['task.created', 'task.waiting'],
    );
    assert.equal(jobs, 1);
  } finally {
    await stop();
  }
});

queueTest(
  'a worker that stalls past its lease cannot dispatch a second command',
  async (a, b, schema) => {
    const sent: { type: string }[] = [];
    const api = new Runtime(
      a,
      { decide: async () => fill },
      (_device, message) => {
        sent.push(message as { type: string });
        return true;
      },
      { role: 'api' },
    );
    await api.start();
    let release!: () => void;
    let entered = false;
    // Worst case: a worker frozen in the model call that ignores cancellation.
    const stalledModel = {
      async decide(): Promise<Decision> {
        entered = true;
        await new Promise<void>((resolve) => (release = resolve));
        return fill;
      },
    };
    const stalled = new Runtime(b, stalledModel, () => false, { role: 'worker' });
    const healthy = new Runtime(b, { decide: async () => fill }, () => false, { role: 'worker' });
    try {
      const created = await api.rpc('device-1', 'create', {
        goal: 'Apply',
        mode: 'assist',
        snapshot: snapshot(),
      });
      const first = await b.jobs.claim('stalled', 250);
      assert.ok(first);
      const pending = stalled.runStep(first.taskId, first.deviceId, first.lease);
      await until(() => entered);
      await sleep(400); // No renewals: the lease expires.
      const second = await b.jobs.claim('healthy', 5000);
      assert.ok(second);
      assert.equal(await healthy.runStep(second.taskId, second.deviceId, second.lease), 'done');
      release();
      assert.equal(await pending, 'done', 'the fenced worker gives up quietly');
      await until(() => sent.filter((message) => message.type === 'command').length === 1);
      await sleep(100);
      assert.equal(sent.filter((message) => message.type === 'command').length, 1);
      assert.equal(await commandCount(schema), 1);
      const events = (await a.events(created.id, 'device-1')).map((event) => event.type);
      assert.deepEqual(events, ['task.created', 'command.dispatched']);
    } finally {
      await api.shutdown();
    }
  },
);

queueTest(
  "a crashed worker's step is retried by another worker after its lease expires",
  async (a, b) => {
    const sent: { type: string }[] = [];
    const api = new Runtime(
      a,
      { decide: async () => fill },
      (_device, message) => {
        sent.push(message as { type: string });
        return true;
      },
      { role: 'api' },
    );
    await api.start();
    const workerRuntime = new Runtime(b, { decide: async () => fill }, () => false, {
      role: 'worker',
    });
    const worker = new Worker(workerRuntime, b, { leaseMs: 300, pollMs: 50 });
    try {
      const created = await api.rpc('device-1', 'create', {
        goal: 'Apply',
        mode: 'assist',
        snapshot: snapshot(),
      });
      // A worker claims the step and dies without releasing it.
      assert.ok(await a.jobs.claim('crashed', 300));
      await worker.start();
      await until(() => sent.some((message) => message.type === 'command'), 4000);
      const stored = await a.get(created.id, 'device-1');
      assert.equal(stored.status, 'RUNNING');
      assert.ok(stored.command);
    } finally {
      await worker.stop();
      await api.shutdown();
    }
  },
);

queueTest(
  "a takeover during a worker's model call wins and cancels the call",
  async (a, b, schema) => {
    const sent: { type: string }[] = [];
    const api = new Runtime(
      a,
      { decide: async () => fill },
      (_device, message) => {
        sent.push(message as { type: string });
        return true;
      },
      { role: 'api' },
    );
    await api.start();
    let started = false;
    let cancelled = false;
    const slowModel = {
      decide: (_task: Task, signal?: AbortSignal) =>
        new Promise<Decision>((resolve, reject) => {
          started = true;
          signal?.addEventListener('abort', () => {
            cancelled = true;
            reject(new Error('aborted'));
          });
          setTimeout(() => resolve(fill), 3000).unref();
        }),
    };
    const worker = new Worker(new Runtime(b, slowModel, () => false, { role: 'worker' }), b, {
      pollMs: 50,
    });
    await worker.start();
    try {
      const created = await api.rpc('device-1', 'create', {
        goal: 'Apply',
        mode: 'assist',
        snapshot: snapshot(),
      });
      await until(() => started);
      await api.rpc('device-1', 'control', {
        taskId: created.id,
        operation: 'takeover',
        version: created.version + 1,
      });
      await until(() => cancelled, 2000);
      await until(async () => (await jobCount(schema)) === 0);
      const stored = await a.get(created.id, 'device-1');
      assert.equal(stored.status, 'PAUSED');
      assert.equal(stored.reason, 'USER_TAKEOVER');
      assert.equal(sent.filter((message) => message.type === 'command').length, 0);
      assert.deepEqual(
        (await a.events(created.id, 'device-1')).map((event) => event.type),
        ['task.created', 'control.changed'],
      );
    } finally {
      await worker.stop();
      await api.shutdown();
    }
  },
);

test('the queued roles refuse a store without a queue', async () => {
  const { SqliteTaskStore } = await import('../packages/store/index.js');
  const store = new SqliteTaskStore(':memory:');
  try {
    assert.throws(
      () => new Runtime(store, { decide: async () => fill }, () => false, { role: 'api' }),
      /PostgreSQL store/,
    );
    await assert.rejects(
      () => store.commit(task(), 'task.created', {}, { enqueue: true }),
      /PostgreSQL store/,
    );
  } finally {
    await store.close();
  }
});
