import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { SchemaVersion, type Task, type TaskEvent } from '../contracts.js';
import { pauseInterruptedTask } from './recovery.js';
import {
  EVENT_PAGE_SIZE,
  StoreConflictError,
  TERMINAL_STATUSES,
  type CommitOptions,
  type IdempotencyRecord,
  type StreamEvent,
  type TaskQuery,
  type TaskStore,
} from './types.js';

/**
 * Ordered schema migrations, tracked in PRAGMA user_version. Entry i upgrades version i to i+1.
 * Never edit an applied entry; append a new one.
 */
const MIGRATIONS: readonly string[] = [
  // 0 -> 1: the MVP schema. IF NOT EXISTS keeps databases created before migrations were tracked.
  `CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, device_id TEXT NOT NULL, body TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL REFERENCES tasks(id), type TEXT NOT NULL, at INTEGER NOT NULL, payload TEXT NOT NULL);
   CREATE INDEX IF NOT EXISTS events_task ON events(task_id, id);`,
  // 1 -> 2: record format versions, and an indexed status for device-scoped open-task queries.
  `ALTER TABLE tasks ADD COLUMN schema_version INTEGER NOT NULL DEFAULT 1;
   ALTER TABLE tasks ADD COLUMN status TEXT;
   UPDATE tasks SET status = json_extract(body, '$.status');
   CREATE INDEX IF NOT EXISTS tasks_device_status ON tasks(device_id, status);
   ALTER TABLE events ADD COLUMN schema_version INTEGER NOT NULL DEFAULT 1;`,
  // 2 -> 3: commit counter for optimistic concurrency (R2).
  `ALTER TABLE tasks ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;`,
  // 3 -> 4: idempotency keys (R2). The stream needs no outbox here: one connection writes, so
  // event ids become readable in id order and serve as the stream cursor.
  `CREATE TABLE idempotency_keys (device_id TEXT NOT NULL, key TEXT NOT NULL, method TEXT NOT NULL,
     request_hash TEXT NOT NULL, task_id TEXT NOT NULL, created_at INTEGER NOT NULL,
     PRIMARY KEY (device_id, key));
   CREATE INDEX idempotency_keys_created ON idempotency_keys(created_at);`,
];
export const SQLITE_SCHEMA_VERSION = MIGRATIONS.length;

type TaskRow = { body: string; schema_version: number; revision: number };
type EventRow = {
  id: number;
  task_id: string;
  type: string;
  at: number;
  payload: string;
  schema_version: number;
};

function readTask(row: TaskRow): Task {
  if (row.schema_version > SchemaVersion)
    throw new Error(
      `Task was stored by a newer version (schema ${row.schema_version}); update the backend.`,
    );
  const task = JSON.parse(row.body) as Task;
  task.revision = row.revision;
  return task;
}

/** Local and test store. Uses one connection; node:sqlite calls are synchronous, so each
 *  method runs to completion without interleaving. */
export class SqliteTaskStore implements TaskStore {
  readonly kind = 'sqlite';
  private db: DatabaseSync;
  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    try {
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
      this.migrate();
    } catch (error) {
      // Release the file: an unopened store must not keep the database locked.
      this.db.close();
      throw error;
    }
  }
  private migrate() {
    const { user_version: current } = this.db.prepare('PRAGMA user_version').get() as {
      user_version: number;
    };
    if (current > MIGRATIONS.length)
      throw new Error(
        `Database schema ${current} is newer than this backend supports (${MIGRATIONS.length}).`,
      );
    for (let version = current; version < MIGRATIONS.length; version++) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.exec(MIGRATIONS[version]);
        this.db.exec(`PRAGMA user_version = ${version + 1}`);
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
    }
  }
  async get(id: string, deviceId: string): Promise<Task> {
    return this.getSync(id, deviceId);
  }
  private getSync(id: string, deviceId: string): Task {
    const row = this.db
      .prepare('SELECT body, schema_version, revision FROM tasks WHERE id=? AND device_id=?')
      .get(id, deviceId) as TaskRow | undefined;
    if (!row) throw new Error('Task not found.');
    return readTask(row);
  }
  async list(query: TaskQuery = {}): Promise<Task[]> {
    return this.listSync(query);
  }
  private listSync(query: TaskQuery): Task[] {
    const where: string[] = [];
    const params: string[] = [];
    if (query.deviceId !== undefined) {
      where.push('device_id=?');
      params.push(query.deviceId);
    }
    if (query.nonterminal) {
      const terminal = [...TERMINAL_STATUSES];
      where.push(`status NOT IN (${terminal.map(() => '?').join(',')})`);
      params.push(...terminal);
    }
    const sql = `SELECT body, schema_version, revision FROM tasks${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY rowid`;
    return (this.db.prepare(sql).all(...params) as TaskRow[]).map(readTask);
  }
  async commit(
    task: Task,
    type: string,
    payload: unknown = {},
    options: CommitOptions = {},
  ): Promise<TaskEvent> {
    if (options.lease !== undefined || options.enqueue)
      throw new Error('Leases and queued steps need the PostgreSQL store (DATABASE_URL).');
    return this.commitSync(task, type, payload, options.idempotency);
  }
  /** Reports a failed write as "not found" for another device's task, else as a conflict. */
  private failure(task: Task, fallback: Error): Error {
    const owner = this.db.prepare('SELECT device_id FROM tasks WHERE id=?').get(task.id) as
      { device_id: string } | undefined;
    return !owner || owner.device_id !== task.deviceId ? new Error('Task not found.') : fallback;
  }
  private commitSync(
    task: Task,
    type: string,
    payload: unknown,
    idempotency?: CommitOptions['idempotency'],
  ): TaskEvent {
    const now = Date.now();
    const revision = (task.revision ?? 0) + 1;
    // Stamps go on the caller's object only after the commit succeeds.
    const body = JSON.stringify({
      ...task,
      schemaVersion: SchemaVersion,
      revision,
      updatedAt: now,
    });
    const payloadJson = JSON.stringify(payload);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (task.revision === undefined) {
        const exists = this.db.prepare('SELECT 1 FROM tasks WHERE id=?').get(task.id);
        if (exists) throw this.failure(task, new StoreConflictError('Task already exists.'));
        this.db
          .prepare(
            'INSERT INTO tasks(id, device_id, body, schema_version, status, revision) VALUES(?,?,?,?,?,?)',
          )
          .run(task.id, task.deviceId, body, SchemaVersion, task.status, revision);
      } else {
        const changed = this.db
          .prepare(
            `UPDATE tasks SET body=?, schema_version=?, status=?, revision=?
             WHERE id=? AND device_id=? AND revision=?`,
          )
          .run(body, SchemaVersion, task.status, revision, task.id, task.deviceId, task.revision);
        if (changed.changes !== 1) throw this.failure(task, new StoreConflictError());
      }
      if (idempotency) {
        const recorded = this.db
          .prepare(
            `INSERT INTO idempotency_keys(device_id, key, method, request_hash, task_id, created_at)
             VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
          )
          .run(
            task.deviceId,
            idempotency.key,
            idempotency.method,
            idempotency.requestHash,
            task.id,
            now,
          );
        if (recorded.changes !== 1) throw new StoreConflictError('Idempotency key already used.');
      }
      const result = this.db
        .prepare('INSERT INTO events(task_id, type, at, payload, schema_version) VALUES(?,?,?,?,?)')
        .run(task.id, type, now, payloadJson, SchemaVersion);
      this.db.exec('COMMIT');
      task.updatedAt = now;
      task.schemaVersion = SchemaVersion;
      task.revision = revision;
      return { id: Number(result.lastInsertRowid), taskId: task.id, type, at: now, payload };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  async events(id: string, deviceId: string, after = 0): Promise<TaskEvent[]> {
    this.getSync(id, deviceId);
    return (
      this.db
        .prepare(
          `SELECT * FROM events WHERE task_id=? AND id>? ORDER BY id LIMIT ${EVENT_PAGE_SIZE}`,
        )
        .all(id, after) as EventRow[]
    ).map((row) => {
      if (row.schema_version > SchemaVersion)
        throw new Error(`Event was stored by a newer version (schema ${row.schema_version}).`);
      return {
        id: row.id,
        taskId: row.task_id,
        type: row.type,
        at: row.at,
        payload: JSON.parse(row.payload),
      };
    });
  }
  async stream(deviceId: string, after: number): Promise<StreamEvent[]> {
    return (
      this.db
        .prepare(
          `SELECT e.* FROM events e JOIN tasks t ON t.id = e.task_id
           WHERE t.device_id = ? AND e.id > ? ORDER BY e.id LIMIT ${EVENT_PAGE_SIZE}`,
        )
        .all(deviceId, after) as EventRow[]
    ).map((row) => {
      if (row.schema_version > SchemaVersion)
        throw new Error(`Event was stored by a newer version (schema ${row.schema_version}).`);
      return {
        seq: row.id,
        id: row.id,
        taskId: row.task_id,
        type: row.type,
        at: row.at,
        payload: JSON.parse(row.payload),
      };
    });
  }
  async streamHead(): Promise<number> {
    const row = this.db.prepare('SELECT max(id) AS head FROM events').get() as {
      head: number | null;
    };
    return row.head ?? 0;
  }
  async idempotent(deviceId: string, key: string): Promise<IdempotencyRecord | undefined> {
    const row = this.db
      .prepare(
        'SELECT method, request_hash, task_id FROM idempotency_keys WHERE device_id=? AND key=?',
      )
      .get(deviceId, key) as { method: string; request_hash: string; task_id: string } | undefined;
    return row && { method: row.method, requestHash: row.request_hash, taskId: row.task_id };
  }
  async pruneIdempotency(before: number): Promise<number> {
    return Number(
      this.db.prepare('DELETE FROM idempotency_keys WHERE created_at < ?').run(before).changes,
    );
  }
  async recover(): Promise<number> {
    let changed = 0;
    for (const task of this.listSync({ nonterminal: true }))
      if (pauseInterruptedTask(task)) {
        this.commitSync(task, 'task.recovered', {});
        changed++;
      }
    return changed;
  }
  async close(): Promise<void> {
    this.db.close();
  }
}
