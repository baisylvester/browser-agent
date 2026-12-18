import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SchemaVersion } from '../packages/contracts.js';
import {
  SqliteTaskStore,
  createStore,
  type TaskStore,
  StoreConflictError,
} from '../packages/store/index.js';
import { SQLITE_SCHEMA_VERSION } from '../packages/store/sqlite.js';
import { snapshot, task } from './helpers.js';
import { openPostgres, postgresPool, skipPostgres, withSchema } from './pg-helpers.js';
import {
  loadMigrations,
  migrate,
  rollback,
  schemaVersion,
} from '../packages/store/postgres-migrations.js';

function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'browser-agent-test-'));
  return fn(dir).finally(() => {
    if (
      dirname(resolve(dir)) !== resolve(tmpdir()) ||
      !basename(dir).startsWith('browser-agent-test-')
    )
      throw new Error('Refusing cleanup outside the dedicated test directory.');
    rmSync(dir, { recursive: true, force: true });
  });
}

async function using(store: TaskStore, fn: (store: TaskStore) => Promise<void>) {
  try {
    await fn(store);
  } finally {
    await store.close();
  }
}

/**
 * Every TaskStore adapter must pass this suite. The PostgreSQL entry runs when
 * TEST_DATABASE_URL names a disposable database; each test gets a fresh schema.
 */
const adapters: {
  name: string;
  skip?: string | false;
  use: (fn: (store: TaskStore) => Promise<void>) => Promise<void>;
}[] = [
  { name: 'sqlite (memory)', use: (fn) => using(new SqliteTaskStore(':memory:'), fn) },
  {
    name: 'sqlite (file)',
    use: (fn) =>
      withTempDir(async (dir) => using(new SqliteTaskStore(join(dir, 'store.sqlite')), fn)),
  },
  {
    name: 'postgres',
    skip: skipPostgres,
    use: (fn) => withSchema(async (schema) => using(await openPostgres(schema), fn)),
  },
];

for (const adapter of adapters) {
  const run = (name: string, fn: (store: TaskStore) => Promise<void>) =>
    test(`[${adapter.name}] ${name}`, { skip: adapter.skip }, () => adapter.use(fn));

  run('revisions: a stale writer is rejected and changes nothing', async (store) => {
    const first = task();
    await store.commit(first, 'task.created');
    assert.equal(first.revision, 1);
    // A second insert of the same id is a conflict, not an overwrite.
    await assert.rejects(() => store.commit(task(), 'task.created'), StoreConflictError);
    const a = await store.get('task-1', 'device-1');
    const b = await store.get('task-1', 'device-1');
    a.status = 'PAUSED';
    await store.commit(a, 'control.changed');
    assert.equal(a.revision, 2);
    b.goal = 'stale';
    await assert.rejects(() => store.commit(b, 'task.waiting'), StoreConflictError);
    assert.equal(b.revision, 1, 'a failed commit does not stamp the caller object');
    const stored = await store.get('task-1', 'device-1');
    assert.equal(stored.goal, 'Apply');
    assert.equal(stored.status, 'PAUSED');
    assert.equal(stored.revision, 2);
    assert.deepEqual(
      (await store.events('task-1', 'device-1')).map((event) => event.type),
      ['task.created', 'control.changed'],
    );
    // Another device's write is still reported as not found, not as a conflict.
    await assert.rejects(
      () => store.commit({ ...stored, deviceId: 'device-2' }, 'task.waiting'),
      /Task not found/,
    );
  });

  run('documents and text round-trip exactly, including key order and NUL', async (store) => {
    const odd = 'line\u0000break \u{1F600} \u00e9 "quoted" \\ back';
    const record = task({
      goal: odd,
      snapshot: { ...snapshot({ text: odd }), title: 'Z-first' },
      messages: [{ id: 'm1', role: 'user', text: odd, modality: 'voice', at: 123 }],
    });
    // Deliberately unsorted keys: a store must not reorder them.
    record.snapshot = JSON.parse(
      '{"url":"https://example.com/apply","id":"snapshot-1","title":"Z-first","documentId":"document-1","browserSessionId":"browser-session-1","tabId":12,"text":' +
        JSON.stringify(odd) +
        ',"elements":[],"observedAt":5}',
    );
    await store.commit(record, 'task.created', { text: odd, nested: { b: 1, a: 2 } });
    const read = await store.get('task-1', 'device-1');
    assert.equal(read.goal, odd);
    assert.equal(read.messages[0].text, odd);
    assert.equal(JSON.stringify(read.snapshot), JSON.stringify(record.snapshot));
    assert.deepEqual(read, record);
    const [event] = await store.events('task-1', 'device-1');
    assert.equal(
      JSON.stringify(event.payload),
      JSON.stringify({ text: odd, nested: { b: 1, a: 2 } }),
    );
  });

  run(
    'commit stamps version and time, and reads are scoped to the owning device',
    async (store) => {
      const record = task({ updatedAt: 0 });
      const event = await store.commit(record, 'task.created', { note: 'hello' });
      assert.equal(record.schemaVersion, SchemaVersion);
      assert.ok(record.updatedAt > 0);
      assert.equal(event.taskId, 'task-1');
      assert.equal(event.at, record.updatedAt);
      const read = await store.get('task-1', 'device-1');
      assert.equal(read.goal, record.goal);
      assert.equal(read.schemaVersion, SchemaVersion);
      assert.deepEqual((await store.events('task-1', 'device-1'))[0].payload, { note: 'hello' });
      await assert.rejects(() => store.get('task-1', 'device-2'), /not found/);
      await assert.rejects(() => store.events('task-1', 'device-2'), /not found/);
    },
  );

  run('another device cannot overwrite a task by reusing its id', async (store) => {
    await store.commit(task({ goal: 'Original' }), 'task.created');
    await assert.rejects(
      () => store.commit(task({ deviceId: 'device-2', goal: 'Hijacked' }), 'task.created'),
      /not found/,
    );
    assert.equal((await store.get('task-1', 'device-1')).goal, 'Original');
    assert.equal((await store.events('task-1', 'device-1')).length, 1);
  });

  run('a failed commit changes neither the task nor the event log', async (store) => {
    await store.commit(task({ goal: 'Before' }), 'task.created');
    // A payload that cannot be serialized fails after the task row has been written.
    await assert.rejects(() =>
      store.commit(task({ goal: 'After' }), 'task.updated', { size: BigInt(1) }),
    );
    assert.equal((await store.get('task-1', 'device-1')).goal, 'Before');
    assert.deepEqual(
      (await store.events('task-1', 'device-1')).map((e) => e.type),
      ['task.created'],
    );
  });

  run('event ids increase strictly in commit order and page with after', async (store) => {
    const record = task();
    const ids: number[] = [];
    for (let i = 0; i < 5; i++) ids.push((await store.commit(record, `step.${i}`)).id);
    assert.ok(ids.every((id, i) => id > 0 && (i === 0 || id > ids[i - 1])));
    const all = await store.events('task-1', 'device-1');
    assert.deepEqual(
      all.map((e) => e.id),
      ids,
    );
    assert.deepEqual(
      (await store.events('task-1', 'device-1', ids[2])).map((e) => e.type),
      ['step.3', 'step.4'],
    );
  });

  run('concurrent commits to several tasks keep every event, in order per task', async (store) => {
    const records = ['a', 'b', 'c'].map((id) => task({ id }));
    await Promise.all(
      Array.from({ length: 30 }, (_, i) => store.commit(records[i % 3], `step.${i}`, { i })),
    );
    for (const record of records) {
      const events = await store.events(record.id, 'device-1');
      assert.equal(events.length, 10);
      const order = events.map((e) => (e.payload as { i: number }).i);
      assert.deepEqual(
        order,
        [...order].sort((x, y) => x - y),
      );
      assert.ok(events.every((e, i) => i === 0 || e.id > events[i - 1].id));
    }
  });

  run('list filters by device and by open status', async (store) => {
    await store.commit(task({ id: 'open', status: 'PAUSED' }), 'x');
    await store.commit(task({ id: 'done', status: 'COMPLETED' }), 'x');
    await store.commit(task({ id: 'other', deviceId: 'device-2', status: 'RUNNING' }), 'x');
    assert.deepEqual((await store.list()).map((t) => t.id).sort(), ['done', 'open', 'other']);
    assert.deepEqual((await store.list({ deviceId: 'device-1' })).map((t) => t.id).sort(), [
      'done',
      'open',
    ]);
    assert.deepEqual(
      (await store.list({ deviceId: 'device-1', nonterminal: true })).map((t) => t.id),
      ['open'],
    );
  });

  run('recovery pauses interrupted tasks and leaves the rest alone', async (store) => {
    await store.commit(
      task({
        id: 'running',
        command: {
          id: 'c1',
          taskId: 'running',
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
    await store.commit(
      task({
        id: 'waiting',
        status: 'WAITING_FOR_USER',
        pending: {
          id: 'p1',
          action: { tool: 'click', ref: 'submit' },
          message: 'Submit',
          fingerprint: 'f',
          expiresAt: Date.now() + 1000,
        },
      }),
      'authorization.requested',
    );
    await store.commit(task({ id: 'paused', status: 'PAUSED', reason: 'USER_CONTROL' }), 'x');
    await store.commit(task({ id: 'done', status: 'COMPLETED' }), 'x');
    assert.equal(await store.recover(), 2);
    const running = await store.get('running', 'device-1');
    assert.equal(running.status, 'PAUSED');
    assert.equal(running.reason, 'SERVER_RESTART');
    assert.equal(running.version, 1);
    assert.equal(running.command, undefined);
    assert.equal(running.lastResult?.status, 'UNKNOWN');
    const waiting = await store.get('waiting', 'device-1');
    assert.equal(waiting.status, 'PAUSED');
    assert.equal(waiting.pending, undefined);
    assert.equal((await store.get('paused', 'device-1')).reason, 'USER_CONTROL');
    assert.equal((await store.get('done', 'device-1')).status, 'COMPLETED');
    assert.equal((await store.events('running', 'device-1')).at(-1)?.type, 'task.recovered');
    assert.equal(await store.recover(), 0, 'Recovery is idempotent.');
  });
}

test('[sqlite] an MVP database is upgraded in place and keeps its tasks', () =>
  withTempDir(async (dir) => {
    const path = join(dir, 'agent.sqlite');
    const legacy = new DatabaseSync(path);
    legacy.exec(`CREATE TABLE tasks (id TEXT PRIMARY KEY, device_id TEXT NOT NULL, body TEXT NOT NULL);
      CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL REFERENCES tasks(id), type TEXT NOT NULL, at INTEGER NOT NULL, payload TEXT NOT NULL);
      CREATE INDEX events_task ON events(task_id, id);`);
    const old = task({ status: 'RUNNING' });
    delete old.schemaVersion;
    legacy
      .prepare('INSERT INTO tasks VALUES(?,?,?)')
      .run(old.id, old.deviceId, JSON.stringify(old));
    legacy
      .prepare('INSERT INTO events(task_id,type,at,payload) VALUES(?,?,?,?)')
      .run(old.id, 'task.created', 1, '{}');
    legacy.close();

    const store = new SqliteTaskStore(path);
    try {
      assert.equal((await store.get('task-1', 'device-1')).goal, old.goal);
      // The backfilled status column drives open-task queries.
      assert.equal((await store.list({ deviceId: 'device-1', nonterminal: true })).length, 1);
      assert.equal(await store.recover(), 1);
      const events = await store.events('task-1', 'device-1');
      assert.deepEqual(
        events.map((e) => e.type),
        ['task.created', 'task.recovered'],
      );
    } finally {
      await store.close();
    }
    const check = new DatabaseSync(path);
    assert.equal(
      (check.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
      SQLITE_SCHEMA_VERSION,
    );
    check.close();
  }));

test('[sqlite] data written by a newer schema is refused instead of misread', () =>
  withTempDir(async (dir) => {
    const path = join(dir, 'agent.sqlite');
    const store = new SqliteTaskStore(path);
    await store.commit(task(), 'task.created');
    await store.close();

    const raw = new DatabaseSync(path);
    raw.exec('UPDATE tasks SET schema_version = 99');
    raw.close();
    const reopened = new SqliteTaskStore(path);
    try {
      await assert.rejects(() => reopened.get('task-1', 'device-1'), /newer version/);
    } finally {
      await reopened.close();
    }

    const future = new DatabaseSync(path);
    future.exec('PRAGMA user_version = 99');
    future.close();
    assert.throws(() => new SqliteTaskStore(path), /newer than this backend supports/);
  }));

test('an unreachable DATABASE_URL is an error, never a silent SQLite fallback', async () => {
  await assert.rejects(
    () =>
      createStore({ databaseUrl: 'postgres://postgres@127.0.0.1:1/none', sqlitePath: ':memory:' }),
    /ECONNREFUSED|connect/,
  );
  const local = await createStore({ sqlitePath: ':memory:' });
  assert.equal(local.kind, 'sqlite');
  await local.close();
});

test(
  '[postgres] migrations apply once, refuse a newer schema, and roll back cleanly',
  { skip: skipPostgres },
  () =>
    withSchema(async (schema) => {
      const pool = postgresPool(schema);
      try {
        // Two concurrent starts: the advisory lock lets exactly one apply the migration.
        const results = await Promise.all([migrate(pool), migrate(pool)]);
        const all = loadMigrations().map((migration) => migration.version);
        assert.deepEqual(all.slice(0, 3), [1, 2, 3]);
        assert.deepEqual(results.flat(), all);
        assert.equal(await schemaVersion(pool), all.length);
        // Each rollback reverts exactly the latest version.
        for (const version of [...all].reverse()) {
          assert.equal(await rollback(pool), version);
          assert.equal(await schemaVersion(pool), version - 1);
        }
        const { rows } = await pool.query(
          "SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = $1 AND tablename <> 'schema_migrations'",
          [schema],
        );
        assert.equal(rows[0].n, 0, 'rollback removes every table it created');
        assert.deepEqual(await migrate(pool), all);
        await pool.query("INSERT INTO schema_migrations(version, name) VALUES (99, 'future')");
        await assert.rejects(() => migrate(pool), /newer than this backend supports/);
        await assert.rejects(() => openPostgres(schema), /newer than this backend supports/);
      } finally {
        await pool.end();
      }
    }),
);

test(
  '[postgres] rows from a newer schema are refused, and message history is append-only',
  { skip: skipPostgres },
  () =>
    withSchema(async (schema) => {
      const store = await openPostgres(schema);
      const pool = postgresPool(schema);
      try {
        const record = task({
          messages: [{ id: 'm1', role: 'user', text: 'hi', modality: 'chat', at: 1 }],
        });
        await store.commit(record, 'task.created');
        record.messages[0] = { ...record.messages[0], id: 'rewritten' };
        await assert.rejects(() => store.commit(record, 'task.updated'), /append-only/);
        assert.equal((await store.get('task-1', 'device-1')).messages[0].id, 'm1');
        await pool.query('UPDATE tasks SET schema_version = 99');
        await assert.rejects(() => store.get('task-1', 'device-1'), /newer version/);
      } finally {
        await pool.end();
        await store.close();
      }
    }),
);

test(
  '[postgres] the command journal keeps every dispatched command and its outcome',
  { skip: skipPostgres },
  () =>
    withSchema(async (schema) => {
      const store = await openPostgres(schema);
      const pool = postgresPool(schema);
      try {
        const command = {
          id: 'c1',
          taskId: 'task-1',
          browserSessionId: 'browser-session-1',
          tabId: 12,
          snapshotId: 'snapshot-1',
          documentId: 'document-1',
          controlVersion: 0,
          expiresAt: Date.now() + 1000,
          action: { tool: 'click' as const, ref: 'submit' },
        };
        const record = task({ command });
        await store.commit(record, 'command.dispatched');
        // Interrupted: provisional UNKNOWN, command no longer current.
        delete record.command;
        record.lastResult = { commandId: 'c1', status: 'UNKNOWN', detail: 'Interrupted.' };
        await store.commit(record, 'control.changed');
        // A late definitive report settles it.
        record.lastResult = { commandId: 'c1', status: 'SUCCEEDED', detail: 'Done.' };
        await store.commit(record, 'command.result');
        // A later report for the same command cannot overwrite the settled outcome.
        record.lastResult = { commandId: 'c1', status: 'FAILED', detail: 'Replayed.' };
        await store.commit(record, 'command.result');
        const { rows } = await pool.query('SELECT id, status, body FROM commands');
        assert.equal(rows.length, 1);
        assert.equal(rows[0].status, 'SUCCEEDED');
        assert.deepEqual(rows[0].body, command);
        assert.equal((await store.get('task-1', 'device-1')).command, undefined);
      } finally {
        await pool.end();
        await store.close();
      }
    }),
);
