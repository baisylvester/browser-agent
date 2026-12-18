import { SqliteTaskStore } from './sqlite.js';
import { PostgresTaskStore } from './postgres.js';
import type { TaskStore } from './types.js';

export type {
  CommitOptions,
  EventNote,
  IdempotencyRecord,
  Job,
  JobQueue,
  QueueStore,
  StreamEvent,
  TaskQuery,
  TaskStore,
} from './types.js';
export { EVENT_PAGE_SIZE, LeaseLostError, StoreConflictError, isQueueStore } from './types.js';
export { SqliteTaskStore } from './sqlite.js';
export { PostgresTaskStore, type PostgresStoreOptions } from './postgres.js';

/**
 * Chooses the system of record: PostgreSQL when DATABASE_URL is set (pending migrations are
 * applied on connect), otherwise the local SQLite file. A configured but unreachable
 * PostgreSQL is an error; it never falls back to SQLite.
 */
export async function createStore(options: {
  databaseUrl?: string;
  sqlitePath: string;
}): Promise<TaskStore> {
  if (options.databaseUrl)
    return PostgresTaskStore.connect({ connectionString: options.databaseUrl });
  return new SqliteTaskStore(options.sqlitePath);
}
