import type { Task, TaskEvent } from '../contracts.js';

/** Filters for {@link TaskStore.list}. Every caller outside recovery should pass a deviceId. */
export type TaskQuery = {
  deviceId?: string;
  /** Only tasks that are not COMPLETED, CANCELLED or FAILED. */
  nonterminal?: boolean;
};

export type CommitOptions = {
  /**
   * Fencing token of the worker lease the caller holds (R2). The commit fails with
   * {@link LeaseLostError} unless that lease is still current. Queue stores only.
   */
  lease?: string;
  /** Also request a runtime step for the task, in the same transaction. Queue stores only. */
  enqueue?: boolean;
  /**
   * Records an idempotency key for the device in the same transaction (R2). If the key is
   * already recorded the commit fails with {@link StoreConflictError}; the caller re-checks it.
   */
  idempotency?: IdempotencyRecord & { key: string };
};

/** What a device's idempotency key was used for. */
export type IdempotencyRecord = { method: string; requestHash: string; taskId: string };

/** An event in a device's stream. `seq` is the cursor a client continues from. */
export type StreamEvent = TaskEvent & { seq: number };

/** The task changed after it was read (its revision moved on). Re-read and decide again. */
export class StoreConflictError extends Error {
  constructor(message = 'Task changed concurrently.') {
    super(message);
    this.name = 'StoreConflictError';
  }
}

/** The caller's worker lease expired or was taken over; it must stop working on the task. */
export class LeaseLostError extends Error {
  constructor(message = 'Worker lease was lost.') {
    super(message);
    this.name = 'LeaseLostError';
  }
}

/**
 * System of record for tasks and their event log (R1).
 *
 * Contract every adapter must meet (checked by tests/store.test.ts against each adapter):
 * - `commit` writes the task and appends exactly one event atomically: both or neither.
 * - Event ids are positive and strictly increasing within a task, in commit order.
 * - `get` and `events` are scoped by deviceId: another device's task is reported as not found.
 * - `commit` stamps `schemaVersion`, `updatedAt` and a new `revision` on the task it is given.
 * - Optimistic concurrency: a task without `revision` is inserted (an existing id fails); a
 *   task with `revision` is updated only if the stored revision is still the same, otherwise
 *   the commit fails with {@link StoreConflictError} and changes nothing. This is what keeps
 *   writers in different processes (API and workers) from overwriting each other.
 * - Reading a record written by a newer schema version fails instead of misreading it.
 * - Stream: `seq` values are strictly increasing in the order events become readable, so a
 *   reader that always continues from the last seq it saw receives every event of its device
 *   exactly once, in commit order for each task. `streamHead` is a cursor no later event is
 *   behind. (PostgreSQL makes events readable when its publisher numbers them; see publish.)
 */
export interface TaskStore {
  readonly kind: string;
  get(id: string, deviceId: string): Promise<Task>;
  list(query?: TaskQuery): Promise<Task[]>;
  commit(task: Task, type: string, payload?: unknown, options?: CommitOptions): Promise<TaskEvent>;
  events(id: string, deviceId: string, after?: number): Promise<TaskEvent[]>;
  /** The device's events after cursor `after`, oldest first, at most EVENT_PAGE_SIZE. */
  stream(deviceId: string, after: number): Promise<StreamEvent[]>;
  /** Cursor for a reader that wants only events from now on. */
  streamHead(): Promise<number>;
  idempotent(deviceId: string, key: string): Promise<IdempotencyRecord | undefined>;
  /** Forgets idempotency keys recorded before `before` (epoch ms). Returns how many. */
  pruneIdempotency(before: number): Promise<number>;
  /** Pauses nonterminal tasks left over from a previous process. Returns how many changed. */
  recover(): Promise<number>;
  close(): Promise<void>;
}

/** A claimed runtime step. `lease` is the fencing token for every commit made while running it. */
export type Job = { taskId: string; deviceId: string; lease: string };

/** Durable runtime-step queue with renewable leases (R2). Times come from the database clock. */
export interface JobQueue {
  /** Claims the oldest runnable job whose lease is free or expired, or returns undefined. */
  claim(workerId: string, leaseMs: number): Promise<Job | undefined>;
  /** Extends a held lease. False means it was lost; stop working on the task. */
  renew(taskId: string, lease: string, leaseMs: number): Promise<boolean>;
  /**
   * Releases a held lease. The job stays runnable if a step was requested while it ran, or if
   * `again` is set (the step lost a revision conflict and must run on fresh state); otherwise it
   * is removed.
   */
  complete(taskId: string, lease: string, again?: boolean): Promise<void>;
}

/** Committed-event notification, delivered only after the commit succeeded. */
export type EventNote = {
  origin: string;
  taskId: string;
  deviceId: string;
  eventId: number;
  type: string;
};

/** A store that can run the queued runtime: jobs, leases and cross-process notifications. */
export interface QueueStore extends TaskStore {
  /** Identifies this store instance in {@link EventNote.origin}. */
  readonly origin: string;
  readonly jobs: JobQueue;
  /**
   * Outbox publisher: numbers committed, unpublished events in commit order and makes them
   * readable in the stream. Safe to call from several processes. Returns how many it published.
   */
  publish(limit?: number): Promise<number>;
  /** Calls `onEvent` for every committed event and `onJob` when a job becomes runnable. */
  subscribe(handlers: {
    onEvent?: (note: EventNote) => void;
    onJob?: () => void;
    /** New events were published to the stream. */
    onStream?: () => void;
    /** The listener reconnected; notifications may have been missed meanwhile. */
    onReset?: () => void;
  }): Promise<() => Promise<void>>;
}

export function isQueueStore(store: TaskStore): store is QueueStore {
  return 'jobs' in store && 'subscribe' in store && 'publish' in store;
}

export const TERMINAL_STATUSES: ReadonlySet<Task['status']> = new Set([
  'COMPLETED',
  'CANCELLED',
  'FAILED',
]);
export const EVENT_PAGE_SIZE = 500;
