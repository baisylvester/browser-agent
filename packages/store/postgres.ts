import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import type { PoolClient, PoolConfig } from 'pg';
import {
  SchemaVersion,
  type Command,
  type CommandResult,
  type Message,
  type Task,
  type TaskEvent,
} from '../contracts.js';
import { migrate } from './postgres-migrations.js';
import { pauseInterruptedTask } from './recovery.js';
import {
  EVENT_PAGE_SIZE,
  LeaseLostError,
  StoreConflictError,
  TERMINAL_STATUSES,
  type CommitOptions,
  type EventNote,
  type IdempotencyRecord,
  type Job,
  type JobQueue,
  type QueueStore,
  type StreamEvent,
  type TaskQuery,
} from './types.js';

export type PostgresStoreOptions = {
  connectionString: string;
  /** Schema to use instead of the connection's default search_path (tests use one per run). */
  schema?: string;
  /** Run pending migrations when connecting. Default true. */
  migrate?: boolean;
  pool?: Omit<PoolConfig, 'connectionString' | 'options'>;
};

type TaskRow = {
  id: string;
  device_id: string;
  schema_version: number;
  goal: string;
  mode: Task['mode'];
  status: Task['status'];
  reason: string;
  version: number;
  revision: string;
  steps: number;
  origin: string;
  snapshot: Task['snapshot'];
  files: Task['files'];
  pending: Task['pending'] | null;
  last_result: CommandResult | null;
  command_body: Command | null;
  created_at: string;
  updated_at: string;
};
type MessageRow = {
  id: string;
  role: Message['role'];
  modality: Message['modality'];
  text: string;
  at: string;
};
type EventRow = {
  id: string;
  task_id: string;
  type: string;
  at: string;
  payload: unknown;
  schema_version: number;
};

const TASK_COLUMNS = `t.id, t.device_id, t.schema_version, t.goal, t.mode, t.status, t.reason, t.version, t.revision,
  t.steps, t.origin, t.snapshot, t.files, t.pending, t.last_result, c.body AS command_body,
  t.created_at, t.updated_at`;
const TASK_FROM = 'tasks t LEFT JOIN commands c ON c.id = t.current_command_id';

/** JSON text for a `json` column. Explicit, so pg never guesses between array and json. */
const json = (value: unknown) => JSON.stringify(value);
const validSchema = /^[a-z_][a-z0-9_]{0,62}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const leaseInterval = (ms: number) => Math.max(1, Math.round(ms)) / 1000;

/**
 * PostgreSQL system of record (R1) and runtime-step queue (R2). Same task contract as the SQLite
 * store; see types.ts. Lock order inside a commit is tasks row, then task_jobs row; queue calls
 * touch only task_jobs, so API and worker transactions cannot deadlock each other.
 */
export class PostgresTaskStore implements QueueStore {
  readonly kind = 'postgres';
  readonly origin = randomUUID();
  readonly jobs: JobQueue;
  private chains = new Map<string, Promise<unknown>>();
  private listeners = new Set<pg.Client>();
  private closed = false;
  private readonly channels: { events: string; jobs: string; stream: string };
  private constructor(
    private pool: pg.Pool,
    private clientConfig: pg.ClientConfig,
    schema: string,
  ) {
    // Channels are database-wide, so they are scoped by schema (tests share one database).
    const scope = createHash('sha256').update(schema).digest('hex').slice(0, 16);
    this.channels = {
      events: `ba_events_${scope}`,
      jobs: `ba_jobs_${scope}`,
      stream: `ba_stream_${scope}`,
    };
    this.jobs = {
      claim: (workerId, leaseMs) => this.claim(workerId, leaseMs),
      renew: (taskId, lease, leaseMs) => this.renew(taskId, lease, leaseMs),
      complete: (taskId, lease, again) => this.complete(taskId, lease, again),
    };
  }

  static async connect(options: PostgresStoreOptions): Promise<PostgresTaskStore> {
    if (options.schema !== undefined && !validSchema.test(options.schema))
      throw new Error('Invalid PostgreSQL schema name.');
    const clientConfig: pg.ClientConfig = {
      connectionString: options.connectionString,
      ...(options.schema ? { options: `-c search_path=${options.schema}` } : {}),
    };
    const pool = new pg.Pool({ ...options.pool, ...clientConfig });
    // An idle client losing its connection must not crash the process.
    pool.on('error', (error) => console.error('PostgreSQL pool error:', error.message));
    try {
      if (options.migrate !== false) await migrate(pool);
    } catch (error) {
      await pool.end();
      throw error;
    }
    return new PostgresTaskStore(pool, clientConfig, options.schema ?? '');
  }

  async get(id: string, deviceId: string): Promise<Task> {
    return this.read(this.pool, id, deviceId);
  }

  async list(query: TaskQuery = {}): Promise<Task[]> {
    const where: string[] = [];
    const params: unknown[] = [];
    if (query.deviceId !== undefined) {
      params.push(query.deviceId);
      where.push(`t.device_id = $${params.length}`);
    }
    if (query.nonterminal) {
      params.push([...TERMINAL_STATUSES]);
      where.push(`t.status <> ALL($${params.length})`);
    }
    const { rows } = await this.pool.query<TaskRow>(
      `SELECT ${TASK_COLUMNS} FROM ${TASK_FROM}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY t.ordinal`,
      params,
    );
    return Promise.all(
      rows.map(async (row) => this.toTask(row, await this.messages(this.pool, row.id))),
    );
  }

  /** Commits for one task run in call order within this process, like the SQLite store. */
  commit(
    task: Task,
    type: string,
    payload: unknown = {},
    options: CommitOptions = {},
  ): Promise<TaskEvent> {
    const previous = this.chains.get(task.id) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(() => this.commitNow(task, type, payload, options));
    this.chains.set(task.id, next);
    void next
      .finally(() => {
        if (this.chains.get(task.id) === next) this.chains.delete(task.id);
      })
      .catch(() => undefined);
    return next;
  }

  /** Reports a failed write as "not found" for another device's task, else as a conflict. */
  private async failure(client: PoolClient, task: Task, fallback: Error): Promise<Error> {
    const { rows } = await client.query<{ device_id: string }>(
      'SELECT device_id FROM tasks WHERE id = $1',
      [task.id],
    );
    return !rows.length || rows[0].device_id !== task.deviceId
      ? new Error('Task not found.')
      : fallback;
  }

  private async commitNow(
    task: Task,
    type: string,
    payload: unknown,
    options: CommitOptions,
  ): Promise<TaskEvent> {
    const now = Date.now();
    if (options.lease !== undefined && !UUID.test(options.lease)) throw new LeaseLostError();
    // Serialize first: a payload that cannot be stored aborts the whole commit.
    const payloadJson = json(payload);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const values = [
        task.id,
        task.deviceId,
        SchemaVersion,
        json(task.goal),
        task.mode,
        task.status,
        task.reason,
        task.version,
        task.steps,
        task.origin,
        json(task.snapshot),
        json(task.files),
        task.pending ? json(task.pending) : null,
        task.command?.id ?? null,
        task.lastResult ? json(task.lastResult) : null,
        task.createdAt,
        now,
      ];
      const written =
        task.revision === undefined
          ? await client.query<{ revision: string }>(
              `INSERT INTO tasks (id, device_id, schema_version, goal, mode, status, reason, version,
                 steps, origin, snapshot, files, pending, current_command_id, last_result,
                 created_at, updated_at, revision)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,1)
               ON CONFLICT (id) DO NOTHING
               RETURNING revision`,
              values,
            )
          : await client.query<{ revision: string }>(
              `UPDATE tasks SET schema_version = $3, goal = $4, mode = $5, status = $6, reason = $7,
                 version = $8, steps = $9, origin = $10, snapshot = $11, files = $12, pending = $13,
                 current_command_id = $14, last_result = $15, updated_at = $17,
                 revision = revision + 1
               WHERE id = $1 AND device_id = $2 AND revision = $18 AND $16::bigint IS NOT NULL
               RETURNING revision`,
              [...values, task.revision],
            );
      if (written.rowCount !== 1)
        throw await this.failure(
          client,
          task,
          new StoreConflictError(
            task.revision === undefined ? 'Task already exists.' : 'Task changed concurrently.',
          ),
        );
      if (options.lease !== undefined) {
        // Fencing: a worker whose lease expired or was taken over can no longer write (R2).
        const held = await client.query(
          `SELECT 1 FROM task_jobs WHERE task_id = $1 AND lease_token = $2
             AND lease_expires_at > now() FOR SHARE`,
          [task.id, options.lease],
        );
        if (held.rowCount !== 1) throw new LeaseLostError();
      }
      await this.appendMessages(client, task);
      if (task.command) {
        if (task.command.taskId !== task.id) throw new Error('Command belongs to another task.');
        await client.query(
          `INSERT INTO commands (id, task_id, body, created_at, updated_at) VALUES ($1,$2,$3,$4,$4)
           ON CONFLICT (id) DO NOTHING`,
          [task.command.id, task.id, json(task.command), now],
        );
      }
      if (task.lastResult)
        // A provisional UNKNOWN (interruption, restart) can still be settled by a late report.
        await client.query(
          `UPDATE commands SET status = $3, result = $4, updated_at = $5
           WHERE id = $1 AND task_id = $2 AND status IN ('PENDING', 'UNKNOWN')`,
          [task.lastResult.commandId, task.id, task.lastResult.status, json(task.lastResult), now],
        );
      const inserted = await client.query<{ id: string }>(
        'INSERT INTO events (task_id, type, at, payload, schema_version) VALUES ($1,$2,$3,$4,$5) RETURNING id',
        [task.id, type, now, payloadJson, SchemaVersion],
      );
      const eventId = Number(inserted.rows[0].id);
      // Outbox row in the same transaction: the event reaches the stream iff it commits.
      await client.query('INSERT INTO outbox (event_id, task_id, device_id) VALUES ($1,$2,$3)', [
        eventId,
        task.id,
        task.deviceId,
      ]);
      if (options.idempotency) {
        const recorded = await client.query(
          `INSERT INTO idempotency_keys (device_id, key, method, request_hash, task_id, created_at)
           VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
          [
            task.deviceId,
            options.idempotency.key,
            options.idempotency.method,
            options.idempotency.requestHash,
            task.id,
            now,
          ],
        );
        if (recorded.rowCount !== 1) throw new StoreConflictError('Idempotency key already used.');
      }
      if (options.enqueue) {
        // The step request is durable with the change that needs it: no RUNNING task is orphaned.
        await client.query(
          `INSERT INTO task_jobs (task_id, device_id) VALUES ($1, $2)
           ON CONFLICT (task_id) DO UPDATE SET requested = true,
             requested_at = CASE WHEN task_jobs.requested THEN task_jobs.requested_at ELSE now() END`,
          [task.id, task.deviceId],
        );
        await client.query('SELECT pg_notify($1, $2)', [this.channels.jobs, '']);
      }
      // Notifications are delivered only if the transaction commits.
      const note: EventNote = {
        origin: this.origin,
        taskId: task.id,
        deviceId: task.deviceId,
        eventId,
        type,
      };
      await client.query('SELECT pg_notify($1, $2)', [this.channels.events, json(note)]);
      await client.query('COMMIT');
      // Stamp the caller's object only once the commit is durable, so a retry starts clean.
      task.updatedAt = now;
      task.schemaVersion = SchemaVersion;
      task.revision = Number(written.rows[0].revision);
      return { id: eventId, taskId: task.id, type, at: now, payload };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** Messages are append-only: earlier entries may not be removed or replaced. */
  private async appendMessages(client: PoolClient, task: Task) {
    const { rows } = await client.query<{ seq: number; id: string }>(
      'SELECT seq, id FROM messages WHERE task_id = $1 ORDER BY seq DESC LIMIT 1',
      [task.id],
    );
    const stored = rows.length ? rows[0].seq + 1 : 0;
    if (
      stored > task.messages.length ||
      (stored > 0 && task.messages[stored - 1]?.id !== rows[0].id)
    )
      throw new Error('Task messages are append-only; an earlier message was changed.');
    const added = task.messages.slice(stored);
    if (!added.length) return;
    const values: unknown[] = [];
    const tuples = added.map((message, i) => {
      values.push(
        task.id,
        stored + i,
        message.id,
        message.role,
        message.modality,
        json(message.text),
        message.at,
      );
      const base = i * 7;
      return `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7})`;
    });
    await client.query(
      `INSERT INTO messages (task_id, seq, id, role, modality, text, at) VALUES ${tuples.join(',')}`,
      values,
    );
  }

  async events(id: string, deviceId: string, after = 0): Promise<TaskEvent[]> {
    await this.read(this.pool, id, deviceId);
    const { rows } = await this.pool.query<EventRow>(
      `SELECT id, task_id, type, at, payload, schema_version FROM events
       WHERE task_id = $1 AND id > $2 ORDER BY id LIMIT ${EVENT_PAGE_SIZE}`,
      [id, after],
    );
    return rows.map((row) => {
      if (row.schema_version > SchemaVersion)
        throw new Error(`Event was stored by a newer version (schema ${row.schema_version}).`);
      return {
        id: Number(row.id),
        taskId: row.task_id,
        type: row.type,
        at: Number(row.at),
        payload: row.payload,
      };
    });
  }

  async publish(limit = EVENT_PAGE_SIZE): Promise<number> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // Another publisher holds the head: it will publish these rows; do not wait for it.
      const head = await client.query<{ last_seq: string }>(
        'SELECT last_seq FROM stream_head WHERE id = 1 FOR UPDATE SKIP LOCKED',
      );
      if (!head.rowCount) {
        await client.query('ROLLBACK');
        return 0;
      }
      const { rows } = await client.query<{ id: string }>(
        'SELECT id FROM outbox WHERE seq IS NULL ORDER BY id LIMIT $1',
        [limit],
      );
      if (rows.length) {
        const last = Number(head.rows[0].last_seq);
        // Numbered in id order; for one task that is commit order (its row lock orders them).
        await client.query(
          `UPDATE outbox o SET seq = $1 + v.n, published_at = now()
           FROM unnest($2::bigint[]) WITH ORDINALITY AS v(id, n) WHERE o.id = v.id`,
          [last, rows.map((row) => row.id)],
        );
        await client.query('UPDATE stream_head SET last_seq = $1 WHERE id = 1', [
          last + rows.length,
        ]);
        await client.query('SELECT pg_notify($1, $2)', [this.channels.stream, '']);
      }
      await client.query('COMMIT');
      return rows.length;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async stream(deviceId: string, after: number): Promise<StreamEvent[]> {
    const { rows } = await this.pool.query<EventRow & { seq: string }>(
      `SELECT o.seq, e.id, e.task_id, e.type, e.at, e.payload, e.schema_version
       FROM outbox o JOIN events e ON e.id = o.event_id
       WHERE o.device_id = $1 AND o.seq > $2 ORDER BY o.seq LIMIT ${EVENT_PAGE_SIZE}`,
      [deviceId, after],
    );
    return rows.map((row) => {
      if (row.schema_version > SchemaVersion)
        throw new Error(`Event was stored by a newer version (schema ${row.schema_version}).`);
      return {
        seq: Number(row.seq),
        id: Number(row.id),
        taskId: row.task_id,
        type: row.type,
        at: Number(row.at),
        payload: row.payload,
      };
    });
  }

  async streamHead(): Promise<number> {
    const { rows } = await this.pool.query<{ last_seq: string }>(
      'SELECT last_seq FROM stream_head WHERE id = 1',
    );
    return Number(rows[0].last_seq);
  }

  async idempotent(deviceId: string, key: string): Promise<IdempotencyRecord | undefined> {
    const { rows } = await this.pool.query<{
      method: string;
      request_hash: string;
      task_id: string;
    }>(
      'SELECT method, request_hash, task_id FROM idempotency_keys WHERE device_id = $1 AND key = $2',
      [deviceId, key],
    );
    return rows.length
      ? { method: rows[0].method, requestHash: rows[0].request_hash, taskId: rows[0].task_id }
      : undefined;
  }

  async pruneIdempotency(before: number): Promise<number> {
    const result = await this.pool.query('DELETE FROM idempotency_keys WHERE created_at < $1', [
      before,
    ]);
    return result.rowCount ?? 0;
  }

  async recover(): Promise<number> {
    let changed = 0;
    for (const task of await this.list({ nonterminal: true }))
      if (pauseInterruptedTask(task)) {
        await this.commit(task, 'task.recovered', {});
        changed++;
      }
    return changed;
  }

  private async claim(workerId: string, leaseMs: number): Promise<Job | undefined> {
    const { rows } = await this.pool.query<{ task_id: string; device_id: string; lease: string }>(
      `WITH next AS (
         SELECT task_id FROM task_jobs
         WHERE (requested AND lease_token IS NULL) OR lease_expires_at <= now()
         ORDER BY requested_at LIMIT 1
         FOR UPDATE SKIP LOCKED)
       UPDATE task_jobs j SET lease_token = gen_random_uuid(), lease_owner = $1,
         lease_expires_at = now() + make_interval(secs => $2), requested = false,
         attempts = j.attempts + 1
       FROM next WHERE j.task_id = next.task_id
       RETURNING j.task_id, j.device_id, j.lease_token::text AS lease`,
      [workerId, leaseInterval(leaseMs)],
    );
    return rows.length
      ? { taskId: rows[0].task_id, deviceId: rows[0].device_id, lease: rows[0].lease }
      : undefined;
  }

  private async renew(taskId: string, lease: string, leaseMs: number): Promise<boolean> {
    if (!UUID.test(lease)) return false;
    const result = await this.pool.query(
      `UPDATE task_jobs SET lease_expires_at = now() + make_interval(secs => $3)
       WHERE task_id = $1 AND lease_token = $2 AND lease_expires_at > now()`,
      [taskId, lease, leaseInterval(leaseMs)],
    );
    return result.rowCount === 1;
  }

  private async complete(taskId: string, lease: string, again = false): Promise<void> {
    if (!UUID.test(lease)) return;
    const { rows } = await this.pool.query<{ requested: boolean }>(
      `UPDATE task_jobs SET lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL,
         requested = requested OR $3
       WHERE task_id = $1 AND lease_token = $2
       RETURNING requested`,
      [taskId, lease, again],
    );
    if (!rows.length) return; // The lease was lost; its new holder owns the job now.
    if (rows[0].requested)
      await this.pool.query('SELECT pg_notify($1, $2)', [this.channels.jobs, '']);
    // A request that lands between the two statements keeps the row (requested is true).
    else
      await this.pool.query(
        'DELETE FROM task_jobs WHERE task_id = $1 AND NOT requested AND lease_token IS NULL',
        [taskId],
      );
  }

  async subscribe(handlers: {
    onEvent?: (note: EventNote) => void;
    onJob?: () => void;
    onStream?: () => void;
    onReset?: () => void;
  }): Promise<() => Promise<void>> {
    let stopped = false;
    let current: pg.Client | undefined;
    const open = async (): Promise<void> => {
      const client = new pg.Client(this.clientConfig);
      client.on('notification', (message) => {
        if (message.channel === this.channels.jobs) handlers.onJob?.();
        else if (message.channel === this.channels.stream) handlers.onStream?.();
        else if (message.channel === this.channels.events && message.payload)
          handlers.onEvent?.(JSON.parse(message.payload) as EventNote);
      });
      const lost = () => {
        if (current !== client) return;
        current = undefined;
        this.listeners.delete(client);
        void client.end().catch(() => undefined);
        if (stopped || this.closed) return;
        const retry = () => open().then(handlers.onReset, () => setTimeout(retry, 1000).unref());
        setTimeout(retry, 250).unref();
      };
      client.on('error', (error) => {
        console.error('PostgreSQL listener error:', error.message);
        lost();
      });
      client.on('end', lost);
      await client.connect();
      await client.query(`LISTEN "${this.channels.events}"`);
      await client.query(`LISTEN "${this.channels.jobs}"`);
      await client.query(`LISTEN "${this.channels.stream}"`);
      current = client;
      this.listeners.add(client);
    };
    await open();
    return async () => {
      stopped = true;
      const client = current;
      current = undefined;
      if (client) {
        this.listeners.delete(client);
        await client.end().catch(() => undefined);
      }
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.allSettled([...this.chains.values()]);
    await Promise.allSettled([...this.listeners].map((client) => client.end()));
    await this.pool.end();
  }

  private async read(db: pg.Pool | PoolClient, id: string, deviceId: string): Promise<Task> {
    const { rows } = await db.query<TaskRow>(
      `SELECT ${TASK_COLUMNS} FROM ${TASK_FROM} WHERE t.id = $1 AND t.device_id = $2`,
      [id, deviceId],
    );
    if (!rows.length) throw new Error('Task not found.');
    return this.toTask(rows[0], await this.messages(db, id));
  }

  private async messages(db: pg.Pool | PoolClient, taskId: string): Promise<Message[]> {
    const { rows } = await db.query<MessageRow>(
      'SELECT id, role, modality, text, at FROM messages WHERE task_id = $1 ORDER BY seq',
      [taskId],
    );
    return rows.map((row) => ({
      id: row.id,
      role: row.role,
      text: row.text,
      modality: row.modality,
      at: Number(row.at),
    }));
  }

  /** Rebuilds the Task exactly as the SQLite store returns it: optional fields only when set. */
  private toTask(row: TaskRow, messages: Message[]): Task {
    if (row.schema_version > SchemaVersion)
      throw new Error(
        `Task was stored by a newer version (schema ${row.schema_version}); update the backend.`,
      );
    const task: Task = {
      schemaVersion: row.schema_version,
      id: row.id,
      deviceId: row.device_id,
      goal: row.goal,
      mode: row.mode,
      status: row.status,
      reason: row.reason,
      version: row.version,
      revision: Number(row.revision),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      origin: row.origin,
      snapshot: row.snapshot,
      files: row.files,
      messages,
      steps: row.steps,
    };
    if (row.pending) task.pending = row.pending;
    if (row.command_body) task.command = row.command_body;
    if (row.last_result) task.lastResult = row.last_result;
    return task;
  }
}
