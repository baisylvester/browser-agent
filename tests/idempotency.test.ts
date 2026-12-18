import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Decision } from '../packages/contracts.js';
import { createServer } from '../apps/api/server.js';
import { Runtime } from '../packages/runtime/runtime.js';
import { SqliteTaskStore, StoreConflictError, type TaskStore } from '../packages/store/index.js';
import { openPostgres, skipPostgres, withSchema } from './pg-helpers.js';
import { snapshot, task, until } from './helpers.js';

/** Idempotency keys (R2): a repeated request returns the task instead of acting again. */
const stores: {
  name: string;
  skip?: string | false;
  use: (fn: (store: TaskStore) => Promise<void>) => Promise<void>;
}[] = [
  {
    name: 'sqlite',
    use: async (fn) => {
      const store = new SqliteTaskStore(':memory:');
      try {
        await fn(store);
      } finally {
        await store.close();
      }
    },
  },
  {
    name: 'postgres',
    skip: skipPostgres,
    use: (fn) =>
      withSchema(async (schema) => {
        const store = await openPostgres(schema);
        try {
          await fn(store);
        } finally {
          await store.close();
        }
      }),
  },
];

/** Asks to click submit, which needs approval in assist mode. */
const clickModel = {
  async decide(): Promise<Decision> {
    return { kind: 'action', message: 'Submit', action: { tool: 'click', ref: 'submit' } };
  },
};

function harness(store: TaskStore) {
  const sent: { type: string }[] = [];
  const runtime = new Runtime(store, clickModel, (_device, message) => {
    sent.push(message as { type: string });
    return true;
  });
  return { runtime, sent, commands: () => sent.filter((message) => message.type === 'command') };
}

const create = (key?: string, goal = 'Apply') => ({
  goal,
  mode: 'assist',
  snapshot: snapshot(),
  ...(key ? { idempotencyKey: key } : {}),
});

for (const adapter of stores) {
  const run = (name: string, fn: (store: TaskStore) => Promise<void>) =>
    test(`[${adapter.name}] ${name}`, { skip: adapter.skip }, () => adapter.use(fn));

  run('the store records a key with its change, once', async (store) => {
    const t = task();
    const record = { key: 'key-00000001', method: 'create', requestHash: 'h1', taskId: 'task-1' };
    await store.commit(t, 'task.created', {}, { idempotency: record });
    assert.deepEqual(await store.idempotent('device-1', 'key-00000001'), {
      method: 'create',
      requestHash: 'h1',
      taskId: 'task-1',
    });
    assert.equal(
      await store.idempotent('device-2', 'key-00000001'),
      undefined,
      'keys are per device',
    );
    t.status = 'PAUSED';
    await assert.rejects(
      () => store.commit(t, 'control.changed', {}, { idempotency: record }),
      StoreConflictError,
    );
    assert.equal((await store.get('task-1', 'device-1')).status, 'RUNNING', 'nothing changed');
    assert.equal((await store.events('task-1', 'device-1')).length, 1);
    assert.equal(await store.pruneIdempotency(Date.now() + 1), 1);
    assert.equal(await store.idempotent('device-1', 'key-00000001'), undefined);
  });

  run(
    'a repeated create returns the same task; another request with the key is refused',
    async (store) => {
      const { runtime } = harness(store);
      try {
        // A retry resends the identical request body.
        const body = create('create-key-1');
        const first = await runtime.rpc('device-1', 'create', body);
        const again = await runtime.rpc('device-1', 'create', structuredClone(body));
        assert.equal(again.id, first.id);
        assert.equal((await store.list({ deviceId: 'device-1' })).length, 1);
        assert.deepEqual(
          (await store.events(first.id, 'device-1')).filter(
            (event) => event.type === 'task.created',
          ).length,
          1,
        );
        await assert.rejects(
          () => runtime.rpc('device-1', 'create', create('create-key-1', 'Something else')),
          /already used for a different request/,
        );
        // Without a key the second create is a new request, refused while a task is open.
        await assert.rejects(
          () => runtime.rpc('device-1', 'create', create()),
          /Resume or cancel the existing task first/,
        );
      } finally {
        await runtime.shutdown();
      }
    },
  );

  run(
    'a duplicate create that loses the race to the original still returns its task',
    async (store) => {
      const body = create('late-key-0001');
      const { runtime: original } = harness(store);
      // The duplicate checks its key just before the original commits, so that lookup misses;
      // by its open-task check the original's task (and key) are committed.
      let misses = 1;
      const racing = new Proxy(store, {
        get(target, property, receiver) {
          if (property === 'idempotent')
            return async (deviceId: string, key: string) => {
              if (misses-- > 0) {
                await original.rpc('device-1', 'create', structuredClone(body));
                return undefined;
              }
              return target.idempotent(deviceId, key);
            };
          const value = Reflect.get(target, property, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const { runtime: duplicate } = harness(racing);
      try {
        const result = await duplicate.rpc('device-1', 'create', body);
        const tasks = await store.list({ deviceId: 'device-1' });
        assert.equal(tasks.length, 1);
        assert.equal(result.id, tasks[0].id);
      } finally {
        await original.shutdown();
        await duplicate.shutdown();
      }
    },
  );

  run('a repeated approval dispatches once', async (store) => {
    const { runtime, commands } = harness(store);
    try {
      const created = await runtime.rpc('device-1', 'create', create());
      await until(async () => Boolean((await store.get(created.id, 'device-1')).pending));
      const pending = (await store.get(created.id, 'device-1')).pending!;
      const approve = {
        taskId: created.id,
        approved: true,
        fingerprint: pending.fingerprint,
        snapshot: snapshot(),
        idempotencyKey: 'approve-key-1',
      };
      const [first, second] = await Promise.all([
        runtime.rpc('device-1', 'authorize', approve),
        runtime.rpc('device-1', 'authorize', approve),
      ]);
      assert.equal(first.id, second.id);
      assert.equal(commands().length, 1);
      const dispatched = (await store.events(created.id, 'device-1')).filter(
        (event) => event.type === 'command.dispatched',
      );
      assert.equal(dispatched.length, 1);
    } finally {
      await runtime.shutdown();
    }
  });

  run('a repeated control does not apply twice', async (store) => {
    const { runtime } = harness(store);
    try {
      const created = await runtime.rpc('device-1', 'create', create());
      const pause = {
        taskId: created.id,
        operation: 'pause',
        version: created.version + 1,
        idempotencyKey: 'pause-key-1',
      };
      await runtime.rpc('device-1', 'control', pause);
      const resumed = await runtime.rpc('device-1', 'control', {
        taskId: created.id,
        operation: 'resume',
        version: created.version + 2,
        snapshot: snapshot(),
      });
      assert.equal(resumed.status, 'RUNNING');
      // A late retry of the pause must not pause the task again.
      const replayed = await runtime.rpc('device-1', 'control', pause);
      assert.notEqual(replayed.status, 'PAUSED');
      const controls = (await store.events(created.id, 'device-1')).filter(
        (event) => event.type === 'control.changed',
      );
      assert.equal(controls.length, 2);
    } finally {
      await runtime.shutdown();
    }
  });
}

test(
  '[postgres] duplicate creates racing on two API processes yield one task',
  { skip: skipPostgres },
  () =>
    withSchema(async (schema) => {
      const a = await openPostgres(schema);
      const b = await openPostgres(schema);
      const first = harness(a);
      const second = harness(b);
      try {
        for (let round = 0; round < 10; round++) {
          const key = `race-key-${round}-0000`;
          const body = create(key);
          const results = await Promise.all([
            first.runtime.rpc(`device-${round}`, 'create', body),
            second.runtime.rpc(`device-${round}`, 'create', structuredClone(body)),
          ]);
          assert.equal(results[0].id, results[1].id);
          assert.equal((await a.list({ deviceId: `device-${round}` })).length, 1);
        }
      } finally {
        await first.runtime.shutdown();
        await second.runtime.shutdown();
        await a.close();
        await b.close();
      }
    }),
);

test('the HTTP API accepts an Idempotency-Key header', async () => {
  const store = new SqliteTaskStore(':memory:');
  const { app } = await createServer({
    token: 'a-local-token-at-least-24-characters',
    port: 4317,
    store,
    model: clickModel,
  });
  try {
    const body = create();
    const post = () =>
      app.inject({
        method: 'POST',
        url: '/api/tasks',
        headers: {
          host: '127.0.0.1:4317',
          authorization: 'Bearer a-local-token-at-least-24-characters',
          'x-device-id': 'device-1',
          'idempotency-key': 'http-key-0001',
        },
        payload: body,
      });
    const first = await post();
    const second = await post();
    assert.equal(first.statusCode, 200);
    assert.equal(second.statusCode, 200);
    assert.equal(second.json().id, first.json().id);
  } finally {
    await app.close();
    await store.close();
  }
});
