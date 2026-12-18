import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DeviceStreams } from '../apps/api/stream.js';
import {
  SqliteTaskStore,
  isQueueStore,
  type PostgresTaskStore,
  type StreamEvent,
  type TaskStore,
} from '../packages/store/index.js';
import { openPostgres, postgresPool, skipPostgres, withSchema } from './pg-helpers.js';
import { task, until } from './helpers.js';

/** Event stream and outbox tests (R2): replay by cursor, exactly once, on every store. */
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

/** Makes committed events readable: a no-op for SQLite, the outbox publisher for PostgreSQL. */
async function publish(store: TaskStore) {
  if (isQueueStore(store)) while ((await store.publish()) > 0);
}

/** Reads a device's stream from a cursor to the end, the way a client continues. */
async function readAll(store: TaskStore, deviceId: string, cursor: number) {
  const events: StreamEvent[] = [];
  for (;;) {
    const page = await store.stream(deviceId, cursor);
    if (!page.length) return events;
    events.push(...page);
    cursor = page[page.length - 1].seq;
  }
}

/** Fake socket that records what the stream sends. */
function socket() {
  const received: { seq: number; event: { id: number; taskId: string; type: string } }[] = [];
  return {
    readyState: 1,
    received,
    send(data: string) {
      const message = JSON.parse(data);
      if (message.type === 'event') received.push(message);
    },
  };
}

for (const adapter of stores) {
  const run = (name: string, fn: (store: TaskStore) => Promise<void>) =>
    test(`[${adapter.name}] ${name}`, { skip: adapter.skip }, () => adapter.use(fn));

  run('a cursor reader gets every event of its device exactly once, in order', async (store) => {
    const start = await store.streamHead();
    const mine = task({ id: 'mine' });
    await store.commit(mine, 'task.created');
    await store.commit(task({ id: 'theirs', deviceId: 'device-2' }), 'task.created');
    mine.status = 'WAITING_FOR_USER';
    await store.commit(mine, 'task.waiting');
    await publish(store);
    const events = await readAll(store, 'device-1', start);
    assert.deepEqual(
      events.map((event) => [event.taskId, event.type]),
      [
        ['mine', 'task.created'],
        ['mine', 'task.waiting'],
      ],
    );
    assert.ok(events[0].seq < events[1].seq);
    assert.deepEqual(await store.stream('device-1', events[1].seq), []);
    assert.ok((await store.streamHead()) >= events[1].seq);
    // The stream carries the stored events themselves.
    assert.deepEqual(
      events.map(({ seq: _seq, ...event }) => event),
      await store.events('mine', 'device-1'),
    );
  });

  run(
    'the device stream replays from a cursor and never repeats across reconnects',
    async (store) => {
      const t = task({ id: 'live' });
      await store.commit(t, 'task.created');
      await publish(store);
      // Started after setup, so the setup's publish call has no competing publisher.
      const streams = new DeviceStreams(store, (message, error) =>
        assert.fail(`${message} ${error}`),
      );
      await streams.start(50);
      try {
        const head = await store.streamHead();
        // A client without a cursor starts at the head: no history flood on first connect.
        const first = socket();
        assert.equal(await streams.attach('device-1', first, undefined), head);
        streams.wake('device-1');
        for (const type of ['task.waiting', 'message.created']) {
          await store.commit(t, type);
          streams.wake('device-1'); // What the runtime does after a commit.
        }
        await until(() => first.received.length === 2);
        // The connection drops; meanwhile more happens.
        streams.detach('device-1', first);
        const cursor = first.received[1].seq;
        await store.commit(t, 'task.paused');
        await store.commit(t, 'control.changed');
        const second = socket();
        assert.equal(await streams.attach('device-1', second, cursor), cursor);
        streams.wake('device-1');
        await until(() => second.received.length === 2);
        const all = [...first.received, ...second.received];
        assert.deepEqual(
          all.map((message) => message.event.type),
          ['task.waiting', 'message.created', 'task.paused', 'control.changed'],
        );
        const seqs = all.map((message) => message.seq);
        assert.deepEqual(
          seqs,
          [...seqs].sort((x, y) => x - y),
        );
        assert.equal(new Set(seqs).size, seqs.length);
        // A cursor ahead of the stream (another database) is not trusted.
        const third = socket();
        streams.detach('device-1', second);
        assert.equal(
          await streams.attach('device-1', third, Number.MAX_SAFE_INTEGER),
          await store.streamHead(),
        );
      } finally {
        await streams.stop();
      }
    },
  );
}

/** PostgreSQL-only: the outbox is what makes the stream safe with concurrent writers. */
function pgTest(name: string, fn: (store: PostgresTaskStore, schema: string) => Promise<void>) {
  test(`[postgres] ${name}`, { skip: skipPostgres }, () =>
    withSchema(async (schema) => {
      const store = await openPostgres(schema);
      try {
        await fn(store, schema);
      } finally {
        await store.close();
      }
    }),
  );
}

pgTest('events are readable only once published', async (store) => {
  const start = await store.streamHead();
  await store.commit(task(), 'task.created');
  assert.deepEqual(await store.stream('device-1', start), []);
  assert.equal(await store.publish(), 1);
  assert.equal((await store.stream('device-1', start)).length, 1);
});

pgTest(
  'a slow transaction with a lower event id is not skipped by a cursor',
  async (store, schema) => {
    await store.commit(task({ id: 'slow' }), 'task.created');
    await store.commit(task({ id: 'fast' }), 'task.created');
    await publish(store);
    let cursor = await store.streamHead();
    // Transaction A writes an event exactly as a commit does, but has not committed yet.
    const pool = postgresPool(schema);
    const slow = await pool.connect();
    try {
      await slow.query('BEGIN');
      const { rows } = await slow.query<{ id: string }>(
        `INSERT INTO events (task_id, type, at, payload, schema_version)
       VALUES ('slow', 'task.waiting', 1, '{}', 2) RETURNING id`,
      );
      await slow.query(
        `INSERT INTO outbox (event_id, task_id, device_id) VALUES ($1, 'slow', 'device-1')`,
        [rows[0].id],
      );
      // Transaction B gets a higher event id and commits first.
      const fast = await store.get('fast', 'device-1');
      await store.commit(fast, 'task.waiting');
      await publish(store);
      const firstRead = await readAll(store, 'device-1', cursor);
      assert.deepEqual(
        firstRead.map((event) => event.taskId),
        ['fast'],
      );
      cursor = firstRead[0].seq;
      await slow.query('COMMIT');
      await publish(store);
      // An event-id cursor would now be past A's event; the seq cursor still delivers it.
      const secondRead = await readAll(store, 'device-1', cursor);
      assert.deepEqual(
        secondRead.map((event) => event.taskId),
        ['slow'],
      );
      assert.ok(secondRead[0].id < firstRead[0].id, 'A has the lower event id');
      assert.ok(secondRead[0].seq > firstRead[0].seq, 'but is numbered after B');
    } finally {
      slow.release();
      await pool.end();
    }
  },
);

pgTest('concurrent publishers number every event once, without gaps', async (store, schema) => {
  const second = await openPostgres(schema);
  try {
    const writes = Array.from({ length: 30 }, (_, i) =>
      store.commit(task({ id: `t${i}` }), 'task.created'),
    );
    const publishers = Array.from({ length: 6 }, async (_, i) => {
      const publisher = i % 2 ? store : second;
      for (let round = 0; round < 40; round++) {
        await publisher.publish(7);
        await new Promise((resolve) => setImmediate(resolve));
      }
    });
    await Promise.all([...writes, ...publishers]);
    await publish(store);
    const pool = postgresPool(schema);
    try {
      const { rows } = await pool.query<{ seq: string }>('SELECT seq FROM outbox ORDER BY seq');
      assert.deepEqual(
        rows.map((row) => Number(row.seq)),
        Array.from({ length: 30 }, (_, i) => i + 1),
      );
      assert.equal(await store.streamHead(), 30);
    } finally {
      await pool.end();
    }
  } finally {
    await second.close();
  }
});

pgTest('the device stream publishes and delivers without manual steps', async (store) => {
  const streams = new DeviceStreams(store, (message, error) => assert.fail(`${message} ${error}`));
  await streams.start(1000);
  try {
    const client = socket();
    await streams.attach('device-1', client, await store.streamHead());
    // No wake and no publish call: the publisher and stream notifications do it.
    await store.commit(task(), 'task.created');
    await until(() => client.received.length === 1);
    assert.equal(client.received[0].event.type, 'task.created');
  } finally {
    await streams.stop();
  }
});
