import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Command, Decision, Task } from '../packages/contracts.js';
import { Runtime } from '../packages/runtime/runtime.js';
import { Worker } from '../packages/runtime/worker.js';
import { SqliteTaskStore, type QueueStore, type TaskStore } from '../packages/store/index.js';
import { openPostgres, skipPostgres, withSchema } from './pg-helpers.js';
import { snapshot, task, until } from './helpers.js';

/** Deterministic model: the next decision depends only on the task's goal and progress. */
const model = {
  async decide(current: Task): Promise<Decision> {
    if (current.goal.startsWith('Ask')) return { kind: 'question', message: 'Which option?' };
    if (current.steps === 0)
      return {
        kind: 'action',
        message: 'Fill name',
        action: { tool: 'fill', ref: 'name', value: 'Alex' },
      };
    if (current.steps === 1)
      return { kind: 'action', message: 'Submit', action: { tool: 'click', ref: 'submit' } };
    return {
      kind: 'answer',
      message: 'Done',
      complete: true,
      evidence: 'Submission received',
    };
  },
};

type Run = { tasks: Task[]; events: unknown[][]; sent: unknown[] };

type Send = (deviceId: string, message: unknown) => boolean;
/** Builds the runtime under test: in-process by default, or an API runtime plus workers. */
type Setup = (send: Send) => Promise<{ runtime: Runtime; stop: () => Promise<void> }>;
const inProcess =
  (store: TaskStore): Setup =>
  async (send) => {
    const runtime = new Runtime(store, model, send);
    return { runtime, stop: () => runtime.shutdown() };
  };
/** API runtime on one connection pool and a worker on another, as in separate processes. */
const queued =
  (api: QueueStore, workerStore: QueueStore): Setup =>
  async (send) => {
    const runtime = new Runtime(api, model, send, { role: 'api' });
    await runtime.start();
    const workerRuntime = new Runtime(workerStore, model, () => false, { role: 'worker' });
    const worker = new Worker(workerRuntime, workerStore, { concurrency: 2, pollMs: 50 });
    await worker.start();
    return {
      runtime,
      stop: async () => {
        await worker.stop();
        await runtime.shutdown();
      },
    };
  };

/** Drives one identical script through the real runtime and returns everything it stored. */
async function script(store: TaskStore, setup: Setup = inProcess(store)): Promise<Run> {
  // Captured as the socket sends it (JSON), which is what the browser receives.
  const sent: { type: string; command?: Command }[] = [];
  const { runtime, stop } = await setup((_device, message) => {
    sent.push(JSON.parse(JSON.stringify(message)) as { type: string; command?: Command });
    return true;
  });
  const commands = () => sent.filter((m) => m.type === 'command').map((m) => m.command!);
  try {
    // 1. Fill runs without review, then the click waits for approval, then completion.
    const first = await runtime.rpc('d1', 'create', {
      goal: 'Apply',
      mode: 'assist',
      snapshot: snapshot(),
    });
    await until(() => commands().length === 1);
    await runtime.rpc('d1', 'result', {
      taskId: first.id,
      commandId: commands()[0].id,
      status: 'SUCCEEDED',
      detail: 'Filled.',
      snapshot: snapshot(),
    });
    await until(async () => Boolean((await store.get(first.id, 'd1')).pending));
    const pending = (await store.get(first.id, 'd1')).pending!;
    // The fingerprint is recomputed from the stored task: this fails if a store changes data.
    await runtime.rpc('d1', 'authorize', {
      taskId: first.id,
      approved: true,
      fingerprint: pending.fingerprint,
      snapshot: snapshot(),
    });
    await until(() => commands().length === 2);
    await runtime.rpc('d1', 'result', {
      taskId: first.id,
      commandId: commands()[1].id,
      status: 'SUCCEEDED',
      detail: 'Submitted.',
      snapshot: snapshot({ id: 'snapshot-2', text: 'Submission received' }),
    });
    await until(async () => (await store.get(first.id, 'd1')).status === 'COMPLETED');

    // 2. A question, a voice correction, then a cancel.
    const second = await runtime.rpc('d1', 'create', {
      goal: 'Ask me',
      mode: 'guide',
      snapshot: snapshot(),
    });
    await until(async () => (await store.get(second.id, 'd1')).status === 'WAITING_FOR_USER');
    await runtime.rpc('d1', 'message', {
      taskId: second.id,
      text: 'The second option',
      modality: 'voice',
      snapshot: snapshot(),
    });
    await until(async () => (await store.get(second.id, 'd1')).messages.length === 4);
    const waiting = await store.get(second.id, 'd1');
    await runtime.rpc('d1', 'control', {
      taskId: second.id,
      operation: 'cancel',
      version: waiting.version,
    });

    // 3. Restart recovery of a task with an outstanding command.
    await store.commit(
      task({
        id: 'interrupted',
        deviceId: 'd2',
        command: { ...commands()[0], id: 'c-interrupted', taskId: 'interrupted' },
      }),
      'command.dispatched',
    );
    assert.equal(await store.recover(), 1);

    const tasks = await store.list();
    const events: unknown[][] = [];
    for (const t of tasks) events.push(await store.events(t.id, t.deviceId));
    return { tasks, events, sent };
  } finally {
    await stop();
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HASH = /^[0-9a-f]{64}$/;
const TIMES = new Set(['at', 'createdAt', 'updatedAt', 'observedAt', 'expiresAt']);

/** Replaces random ids and hashes with first-seen tokens, and clock values with 0. */
function normalize(value: unknown, names = new Map<string, string>()): unknown {
  if (typeof value === 'string') {
    if (UUID.test(value) || HASH.test(value)) {
      if (!names.has(value)) names.set(value, `<${UUID.test(value) ? 'id' : 'hash'}${names.size}>`);
      return names.get(value);
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => normalize(item, names));
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        TIMES.has(key) && typeof item === 'number' ? 0 : normalize(item, names),
      ]),
    );
  return value;
}

test(
  'SQLite and PostgreSQL store identical task and event sequences for the same script',
  { skip: skipPostgres },
  () =>
    withSchema(async (schema) => {
      const sqlite = new SqliteTaskStore(':memory:');
      const postgres = await openPostgres(schema);
      try {
        const fromSqlite = normalize(await script(sqlite)) as Run;
        const fromPostgres = normalize(await script(postgres)) as Run;
        assert.equal(fromSqlite.tasks.length, 3);
        assert.deepEqual(
          fromSqlite.tasks.map((t) => t.status),
          ['COMPLETED', 'CANCELLED', 'PAUSED'],
        );
        assert.deepEqual(
          Object.values(fromSqlite.events).map((events) =>
            (events as { type: string }[]).map((event) => event.type),
          ),
          [
            [
              'task.created',
              'command.dispatched',
              'command.result',
              'authorization.requested',
              'command.dispatched',
              'command.result',
              'task.completed',
            ],
            ['task.created', 'task.waiting', 'message.created', 'task.waiting', 'control.changed'],
            ['command.dispatched', 'task.recovered'],
          ],
        );
        assert.deepEqual(fromPostgres.tasks, fromSqlite.tasks);
        assert.deepEqual(fromPostgres.events, fromSqlite.events);
        assert.deepEqual(fromPostgres.sent, fromSqlite.sent);
      } finally {
        await sqlite.close();
        await postgres.close();
      }
    }),
);

test(
  'the queued runtime (API plus worker process) stores the same tasks and events as in-process',
  { skip: skipPostgres },
  () =>
    withSchema(async (schema) => {
      const sqlite = new SqliteTaskStore(':memory:');
      const api = await openPostgres(schema);
      const workerStore = await openPostgres(schema);
      try {
        const inProcessRun = normalize(await script(sqlite)) as Run;
        const queuedRun = normalize(await script(api, queued(api, workerStore))) as Run;
        assert.deepEqual(queuedRun.tasks, inProcessRun.tasks);
        assert.deepEqual(queuedRun.events, inProcessRun.events);
        // The browser receives the same commands, in the same order.
        const commands = (run: Run) =>
          (run.sent as { type: string; command?: unknown }[])
            .filter((message) => message.type === 'command')
            .map((message) => message.command);
        assert.equal(commands(inProcessRun).length, 2);
        assert.deepEqual(commands(queuedRun), commands(inProcessRun));
        const { rows } = await (
          await import('./pg-helpers.js')
        )
          .postgresPool(schema)
          .query('SELECT count(*)::int AS n FROM task_jobs');
        assert.equal(rows[0].n, 0, 'every finished job is removed');
      } finally {
        await sqlite.close();
        await api.close();
        await workerStore.close();
      }
    }),
);
