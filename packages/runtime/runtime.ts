import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  CreateTaskSchema,
  ControlSchema,
  IdempotencyKeySchema,
  ResultSchema,
  SnapshotSchema,
  SchemaVersion,
  TOP_FRAME,
  type Task,
  type Message,
  type Action,
} from '../contracts.js';
import { actionPolicy, canonicalJson, fingerprint } from '../policy.js';
import type { Model } from '../model.js';
import {
  LeaseLostError,
  StoreConflictError,
  isQueueStore,
  type EventNote,
  type IdempotencyRecord,
  type QueueStore,
  type TaskStore,
} from '../store/index.js';

type Send = (deviceId: string, message: unknown) => boolean;
/**
 * in-process: one process runs steps on local timers (MVP behaviour, SQLite or PostgreSQL).
 * api: handles browser RPCs and owns device sockets; steps are queued for workers (R2).
 * worker: runs queued steps under a lease; never talks to devices.
 */
export type RuntimeRole = 'in-process' | 'api' | 'worker';
export type StepOutcome = 'done' | 'again';
type CommitOptions = { step?: boolean; lease?: string };
/** Changes by another process that make a worker's in-flight model decision obsolete. */
const INTERRUPTING = new Set([
  'control.changed',
  'message.created',
  'task.disconnected',
  'task.recovered',
  'task.paused',
  'command.timeout',
]);
const CONFLICT_RETRIES = 5;
const KEYED_METHODS = new Set(['create', 'control', 'authorize', 'message']);
const keyPayload = z.object({ idempotencyKey: IdempotencyKeySchema.optional() });
type KeyedRequest = Omit<IdempotencyRecord, 'taskId'> & { key: string };
/** Identifies a request independently of key order; the key itself is not part of it. */
function requestHash(method: string, payload: Record<string, unknown>): string {
  const { idempotencyKey: _key, ...rest } = payload;
  return createHash('sha256')
    .update(canonicalJson({ method, payload: rest }))
    .digest('hex');
}
const idPayload = z.object({ taskId: z.string() });
const terminal = new Set(['COMPLETED', 'CANCELLED', 'FAILED']);
export class Runtime {
  private running = new Map<string, AbortController>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private locks = new Map<string, Promise<void>>();
  /** Command delivered to the device per task, so a relayed dispatch is sent at most once. */
  private delivered = new Map<string, string>();
  /**
   * Idempotency key of the request being handled for a task. Safe as a plain map because every
   * handler runs under that task's lock; the first commit records the key, atomically.
   */
  private keys = new Map<string, KeyedRequest & { used: boolean }>();
  private unsubscribe?: () => Promise<void>;
  readonly role: RuntimeRole;
  constructor(
    readonly store: TaskStore,
    private model: Model,
    private send: Send,
    options: { role?: RuntimeRole } = {},
  ) {
    this.role = options.role ?? 'in-process';
    if (this.role !== 'in-process' && !isQueueStore(store))
      throw new Error('The queued runtime needs the PostgreSQL store (set DATABASE_URL).');
  }
  private get queue(): QueueStore {
    return this.store as QueueStore;
  }
  /** Subscribes to other processes' commits. Required for the api and worker roles. */
  async start() {
    if (this.role === 'in-process' || this.unsubscribe) return;
    this.unsubscribe = await this.queue.subscribe({
      onEvent: (note) => this.onEvent(note),
      onReset: () => {
        if (this.role === 'api')
          void this.resync().catch((error) => console.error('Resync failed:', error));
      },
    });
  }
  /** Re-runs fn on a revision conflict; fn must re-read the task each time. */
  private async retrying<T>(fn: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await fn();
      } catch (error) {
        if (!(error instanceof StoreConflictError) || attempt >= CONFLICT_RETRIES) throw error;
      }
    }
  }
  /**
   * Runs fn after every earlier holder of the same key has finished. Every read-modify-commit of
   * a task happens under its task lock, so two writers cannot interleave across a store await
   * (for example a takeover and a late result). Never hold a lock across a model call.
   */
  private async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const tail = previous.then(() => new Promise<void>((resolve) => (release = resolve)));
    this.locks.set(key, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(key) === tail) this.locks.delete(key);
    }
  }
  private withTask<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    return this.withLock(`task:${taskId}`, fn);
  }
  /**
   * Commits a change. `step` requests the next runtime step: queued in the same transaction for
   * workers, or scheduled locally in-process. `lease` fences a worker's write (R2).
   */
  private async commit(
    task: Task,
    type: string,
    payload: unknown = {},
    options: CommitOptions = {},
  ) {
    const queued = this.role !== 'in-process';
    const keyed = this.keys.get(task.id);
    const record = keyed && !keyed.used ? keyed : undefined;
    const event = await this.store.commit(task, type, payload, {
      ...(options.lease !== undefined ? { lease: options.lease } : {}),
      ...(queued && options.step ? { enqueue: true } : {}),
      ...(record
        ? {
            idempotency: {
              key: record.key,
              method: record.method,
              requestHash: record.requestHash,
              taskId: task.id,
            },
          }
        : {}),
    });
    if (record) record.used = true;
    if (this.role !== 'worker') this.send(task.deviceId, { type: 'task', task, event });
    if (options.step && !queued) this.schedule(task.id, task.deviceId);
  }
  private message(
    task: Task,
    text: string,
    role: Message['role'] = 'assistant',
    modality: Message['modality'] = 'chat',
  ) {
    task.messages.push({ id: randomUUID(), role, text, modality, at: Date.now() });
  }
  async rpc(deviceId: string, method: string, payload: unknown): Promise<Task> {
    let request: KeyedRequest | undefined;
    if (KEYED_METHODS.has(method)) {
      const { idempotencyKey } = keyPayload.parse(payload ?? {});
      if (idempotencyKey)
        request = {
          key: idempotencyKey,
          method,
          requestHash: requestHash(method, payload as Record<string, unknown>),
        };
    }
    if (method === 'create')
      return this.withLock(`device:${deviceId}`, () =>
        this.retrying(
          async () =>
            (await this.replay(deviceId, request)) ?? this.create(deviceId, payload, request),
        ),
      );
    const { taskId } = idPayload.parse(payload);
    return this.withTask(taskId, () =>
      this.retrying(
        async () =>
          (await this.replay(deviceId, request)) ??
          this.keyed(taskId, request, () => this.handle(deviceId, method, taskId, payload)),
      ),
    );
  }
  /** The task a repeated keyed request already acted on, or undefined for a new key. */
  private async replay(deviceId: string, request?: KeyedRequest): Promise<Task | undefined> {
    if (!request) return undefined;
    const record = await this.store.idempotent(deviceId, request.key);
    if (!record) return undefined;
    if (record.method !== request.method || record.requestHash !== request.requestHash)
      throw new Error('This idempotency key was already used for a different request.');
    return this.store.get(record.taskId, deviceId);
  }
  private async keyed<T>(
    taskId: string | undefined,
    request: KeyedRequest | undefined,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (!request || taskId === undefined) return fn();
    this.keys.set(taskId, { ...request, used: false });
    try {
      return await fn();
    } finally {
      this.keys.delete(taskId);
    }
  }
  private async create(deviceId: string, payload: unknown, request?: KeyedRequest): Promise<Task> {
    {
      // A device may have one nonterminal task. Paused tasks must be resumed or cancelled.
      if ((await this.store.list({ deviceId, nonterminal: true })).length) {
        // A duplicate of a keyed create that just won a race sees its task here; the key was
        // committed with that task, so it is visible too.
        const replayed = await this.replay(deviceId, request);
        if (replayed) return replayed;
        throw new Error('Resume or cancel the existing task first.');
      }
      const input = CreateTaskSchema.parse(payload);
      const url = new URL(input.snapshot.url);
      if (!['http:', 'https:'].includes(url.protocol))
        throw new Error('Open a normal website tab before starting.');
      const task: Task = {
        id: randomUUID(),
        deviceId,
        goal: input.goal,
        mode: input.mode,
        status: 'RUNNING',
        reason: '',
        version: 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        origin: url.origin,
        snapshot: input.snapshot,
        files: input.files,
        messages: [],
        steps: 0,
      };
      this.message(task, input.goal, 'user', input.modality);
      // The new task's id is known to nobody else yet, so registering its key here is safe.
      return this.keyed(task.id, request, async () => {
        await this.commit(task, 'task.created', {}, { step: true });
        return task;
      });
    }
  }
  private async handle(
    deviceId: string,
    method: string,
    taskId: string,
    payload: unknown,
  ): Promise<Task> {
    let task = await this.store.get(taskId, deviceId);
    if (method === 'get') return task;
    if (method === 'control') {
      const input = ControlSchema.parse(payload);
      if (terminal.has(task.status)) throw new Error('This task is already finished.');
      if (input.operation === 'resume') {
        if (!input.snapshot || input.snapshot.tabId !== task.snapshot.tabId)
          throw new Error('Resume requires a fresh observation of the bound tab.');
        if (input.snapshot.browserSessionId !== task.snapshot.browserSessionId)
          throw new Error(
            'The browser restarted. Cancel this task and bind the website again before starting a new task.',
          );
      }
      this.running.get(task.id)?.abort();
      task.version = Math.max(task.version + 1, input.version);
      delete task.pending;
      if (input.operation === 'resume') {
        task.snapshot = input.snapshot!;
        delete task.command;
        // Resume is an explicit user acknowledgement that the page has been reviewed.
        delete task.lastResult;
        task.status = 'RUNNING';
        task.reason = '';
        this.message(task, 'Resumed after a fresh page observation.');
      } else {
        task.status = input.operation === 'cancel' ? 'CANCELLED' : 'PAUSED';
        task.reason = input.operation === 'takeover' ? 'USER_TAKEOVER' : 'USER_CONTROL';
        if (task.command)
          task.lastResult = {
            commandId: task.command.id,
            status: 'UNKNOWN',
            detail: 'Execution was interrupted. Inspect the website before resuming.',
          };
      }
      await this.commit(
        task,
        'control.changed',
        { operation: input.operation, version: task.version },
        { step: task.status === 'RUNNING' },
      );
      return task;
    }
    if (terminal.has(task.status) && method !== 'result')
      throw new Error('This task is already finished.');
    if (method === 'message') {
      const input = z
        .object({
          text: z.string().min(1).max(6000),
          modality: z.enum(['chat', 'voice']),
          snapshot: SnapshotSchema,
        })
        .parse(payload);
      if (task.command || task.pending)
        throw new Error('Pause or resolve the pending action before sending a correction.');
      if (input.snapshot.tabId !== task.snapshot.tabId)
        throw new Error('Message snapshot does not match the bound tab.');
      if (input.snapshot.browserSessionId !== task.snapshot.browserSessionId)
        throw new Error('Browser session changed. Cancel this task and start a new one.');
      this.running.get(task.id)?.abort();
      task.version++;
      task.snapshot = input.snapshot;
      this.message(task, input.text, 'user', input.modality);
      task.status = 'RUNNING';
      task.reason = '';
      await this.commit(task, 'message.created', {}, { step: true });
      return task;
    }
    if (method === 'authorize') {
      const input = z
        .object({ approved: z.boolean(), fingerprint: z.string(), snapshot: SnapshotSchema })
        .parse(payload);
      const pending = task.pending;
      if (
        !pending ||
        task.status !== 'WAITING_FOR_USER' ||
        pending.fingerprint !== input.fingerprint
      )
        throw new Error('Authorization is missing, expired, or stale.');
      if (!input.approved) {
        delete task.pending;
        task.status = 'PAUSED';
        task.reason = 'ACTION_DECLINED';
        await this.commit(task, 'authorization.declined');
        return task;
      }
      if (pending.expiresAt <= Date.now())
        throw new Error('Authorization expired. Decline it and resume to refresh the task.');
      if ((await fingerprint(task, input.snapshot, pending.action)) !== pending.fingerprint)
        throw new Error(
          'Page details changed. Decline this action and resume with a fresh observation.',
        );
      task = await this.store.get(taskId, deviceId);
      if (task.pending?.fingerprint !== pending.fingerprint || task.status !== 'WAITING_FOR_USER')
        throw new Error('Task changed during authorization.');
      task.status = 'RUNNING';
      task.reason = '';
      delete task.pending;
      return await this.dispatch(task, pending.action, {
        id: pending.id,
        fingerprint: pending.fingerprint,
        expiresAt: pending.expiresAt,
      });
    }
    if (method === 'result') {
      const result = ResultSchema.parse(payload);
      if (task.lastResult?.commandId === result.commandId && !task.command) return task;
      if (task.command?.id !== result.commandId)
        throw new Error('Result does not match the outstanding command.');
      const previous = task.command;
      if (result.snapshot && result.snapshot.tabId !== previous.tabId)
        throw new Error('Result tab mismatch.');
      const timer = this.timers.get(task.id);
      if (timer) clearTimeout(timer);
      this.timers.delete(task.id);
      delete task.command;
      task.lastResult = result;
      if (result.snapshot) task.snapshot = result.snapshot;
      if (result.status !== 'SUCCEEDED') {
        if (!terminal.has(task.status)) {
          task.status = 'PAUSED';
          task.reason = result.status === 'UNKNOWN' ? 'OUTCOME_UNKNOWN' : 'ACTION_FAILED';
        }
        this.message(task, result.detail);
      }
      this.delivered.delete(task.id);
      await this.commit(
        task,
        'command.result',
        { commandId: result.commandId, status: result.status, detail: result.detail },
        { step: task.status === 'RUNNING' },
      );
      return task;
    }
    throw new Error('Unknown method.');
  }
  private schedule(id: string, deviceId: string) {
    setTimeout(() => {
      this.step(id, deviceId).catch((error) => console.error('Task step failed:', error));
    }, 0).unref();
  }
  /**
   * Runs one queued step while holding the job's lease (worker role). Returns 'again' when the
   * task changed underneath it, so the job runs once more on fresh state.
   */
  async runStep(id: string, deviceId: string, lease: string): Promise<StepOutcome> {
    if (this.role !== 'worker') throw new Error('Only a worker runs queued steps.');
    try {
      await this.step(id, deviceId, lease);
      return 'done';
    } catch (error) {
      if (error instanceof StoreConflictError) return 'again';
      if (error instanceof LeaseLostError) return 'done'; // The new lease holder owns the task.
      throw error;
    }
  }
  /** Cancels the in-flight model call of a task, if any (lease lost, shutdown). */
  abortStep(id: string) {
    this.running.get(id)?.abort();
  }
  private async step(id: string, deviceId: string, lease?: string) {
    if (lease === undefined && this.running.has(id)) {
      setTimeout(() => this.schedule(id, deviceId), 30).unref();
      return;
    }
    // Claim the task before the first await so a concurrent step cannot also start it.
    const controller = new AbortController();
    this.running.set(id, controller);
    const timeout = setTimeout(() => controller.abort(), 45000);
    timeout.unref();
    let task: Task | undefined;
    try {
      task = await this.store.get(id, deviceId);
      if (task.status !== 'RUNNING' || task.command || task.pending) return;
      if (task.steps >= 40)
        throw new Error('Step limit reached. Inspect the page and start a smaller task.');
      // The model call runs outside the task lock so control requests are never blocked by it.
      const decision = await this.model.decide(task, controller.signal);
      const observed = task;
      await this.withTask(id, () =>
        this.applyDecision(id, deviceId, observed, decision, controller, lease),
      );
    } catch (error) {
      const observed = task;
      // Lost the lease or the race: never record a runtime error over another writer's change.
      if (!observed || error instanceof LeaseLostError || error instanceof StoreConflictError)
        throw error;
      await this.withTask(id, async () => {
        const current = await this.store.get(id, deviceId);
        if (current.status === 'RUNNING' && current.version === observed.version) {
          current.status = 'PAUSED';
          current.reason = 'RUNTIME_ERROR';
          this.message(current, error instanceof Error ? error.message : 'Task failed.');
          await this.commit(current, 'task.error', {}, { lease });
        }
      });
    } finally {
      clearTimeout(timeout);
      if (this.running.get(id) === controller) this.running.delete(id);
    }
  }
  private async applyDecision(
    id: string,
    deviceId: string,
    task: Task,
    decision: Awaited<ReturnType<Model['decide']>>,
    controller: AbortController,
    lease?: string,
  ) {
    {
      const current = await this.store.get(id, deviceId);
      if (
        controller.signal.aborted ||
        current.version !== task.version ||
        current.status !== 'RUNNING'
      )
        return;
      current.steps++;
      this.message(current, decision.message);
      if (decision.kind === 'question') {
        current.status = 'WAITING_FOR_USER';
        current.reason = 'ANSWER_REQUIRED';
        await this.commit(current, 'task.waiting', {}, { lease });
      } else if (decision.kind === 'answer') {
        const source = `${current.snapshot.title}\n${current.snapshot.text}`;
        if (decision.complete && (!decision.evidence.trim() || !source.includes(decision.evidence)))
          throw new Error('Completion evidence is absent from the current website observation.');
        current.status = decision.complete ? 'COMPLETED' : 'WAITING_FOR_USER';
        current.reason = decision.complete ? '' : 'ANSWER_REQUIRED';
        await this.commit(
          current,
          decision.complete ? 'task.completed' : 'task.waiting',
          { evidence: decision.evidence },
          { lease },
        );
      } else {
        const policy = actionPolicy(current.mode, current.snapshot, decision.action);
        if (policy === 'deny') {
          current.status = 'WAITING_FOR_USER';
          current.reason = 'MODE_RESTRICTED';
          this.message(
            current,
            'The current mode does not allow that action. Cancel and create a task in assist or delegate mode.',
          );
          await this.commit(current, 'action.denied', {}, { lease });
        } else if (policy === 'confirm') {
          current.pending = {
            id: randomUUID(),
            action: decision.action,
            message: decision.message,
            fingerprint: await fingerprint(current, current.snapshot, decision.action),
            expiresAt: Date.now() + 120000,
          };
          if ((await this.store.get(id, deviceId)).version !== current.version) return;
          current.status = 'WAITING_FOR_USER';
          current.reason = 'APPROVAL_REQUIRED';
          await this.commit(current, 'authorization.requested', {}, { lease });
        } else await this.dispatch(current, decision.action, undefined, lease);
      }
    }
  }
  /** Must be called while holding the task lock. */
  private async dispatch(
    task: Task,
    action: Action,
    authorization?: { id: string; fingerprint: string; expiresAt: number },
    lease?: string,
  ): Promise<Task> {
    task.command = {
      schemaVersion: SchemaVersion,
      frameId: task.snapshot.frameId ?? TOP_FRAME,
      id: randomUUID(),
      taskId: task.id,
      browserSessionId: task.snapshot.browserSessionId,
      tabId: task.snapshot.tabId,
      documentId: task.snapshot.documentId,
      snapshotId: task.snapshot.id,
      controlVersion: task.version,
      expiresAt: Date.now() + 25000,
      action,
      authorization,
    };
    // Journal the command before it is sent.
    await this.commit(
      task,
      'command.dispatched',
      { commandId: task.command.id, tool: action.tool },
      { lease },
    );
    // A worker only journals; the API process delivers the command when it sees the commit.
    if (this.role === 'worker') return task;
    return this.deliver(task);
  }
  /** Sends the task's journaled command to its device and arms the outcome timeout. */
  private async deliver(task: Task): Promise<Task> {
    const command = task.command!;
    this.delivered.set(task.id, command.id);
    if (!this.send(task.deviceId, { type: 'command', command })) {
      this.delivered.delete(task.id);
      return this.retrying(async () => {
        const current = await this.store.get(task.id, task.deviceId);
        if (current.command?.id !== command.id || terminal.has(current.status)) return current;
        current.status = 'PAUSED';
        current.reason = 'CLIENT_OFFLINE';
        current.version++;
        delete current.command;
        await this.commit(current, 'task.paused');
        return current;
      });
    }
    const commandId = command.id;
    const timer = setTimeout(() => {
      this.withTask(task.id, () =>
        this.retrying(async () => {
          const current = await this.store.get(task.id, task.deviceId);
          if (current.command?.id === commandId && current.status === 'RUNNING') {
            current.status = 'PAUSED';
            current.reason = 'OUTCOME_UNKNOWN';
            current.version++;
            current.lastResult = {
              commandId,
              status: 'UNKNOWN',
              detail: 'Command timed out. Inspect the website before resuming.',
            };
            await this.commit(current, 'command.timeout');
          }
        }),
      ).catch((error) => console.error('Command timeout handling failed:', error));
    }, 26000);
    timer.unref();
    const previous = this.timers.get(task.id);
    if (previous) clearTimeout(previous);
    this.timers.set(task.id, timer);
    return task;
  }
  /** Another process committed a change (queued roles only). */
  private onEvent(note: EventNote) {
    if (note.origin === this.queue.origin) return;
    if (this.role === 'worker') {
      if (INTERRUPTING.has(note.type)) this.abortStep(note.taskId);
      return;
    }
    void this.withTask(note.taskId, () => this.relay(note)).catch((error) =>
      console.error('Relaying a task change failed:', error),
    );
  }
  /** API role: forwards a worker's change to the device and delivers its dispatched command. */
  private async relay(note: EventNote) {
    const task = await this.store.get(note.taskId, note.deviceId);
    const [event] = (await this.store.events(note.taskId, note.deviceId, note.eventId - 1)).filter(
      (item) => item.id === note.eventId,
    );
    if (event) this.send(note.deviceId, { type: 'task', task, event });
    // Deliver only the command still outstanding now; a later state supersedes the note.
    if (
      task.command &&
      task.status === 'RUNNING' &&
      this.delivered.get(task.id) !== task.command.id
    )
      await this.deliver(task);
  }
  /** API role, after the listener reconnected: replays state that notifications may have missed. */
  private async resync() {
    for (const { id, deviceId } of await this.store.list({ nonterminal: true }))
      await this.withTask(id, async () => {
        const task = await this.store.get(id, deviceId);
        const online = this.send(deviceId, { type: 'task', task, event: null });
        if (
          online &&
          task.command &&
          task.status === 'RUNNING' &&
          this.delivered.get(id) !== task.command.id
        )
          await this.deliver(task);
      });
  }
  async disconnect(deviceId: string) {
    for (const { id } of await this.store.list({ deviceId, nonterminal: true })) {
      this.running.get(id)?.abort();
      await this.withTask(id, () =>
        this.retrying(async () => {
          // Re-read under the lock: the listed copy may be stale.
          const task = await this.store.get(id, deviceId);
          if (terminal.has(task.status)) return;
          task.version++;
          task.status = 'PAUSED';
          task.reason = 'CLIENT_OFFLINE';
          delete task.pending;
          if (task.command)
            task.lastResult = {
              commandId: task.command.id,
              status: 'UNKNOWN',
              detail: 'Connection lost; inspect the website.',
            };
          await this.commit(task, 'task.disconnected');
        }),
      );
    }
  }
  shutdown() {
    for (const controller of this.running.values()) controller.abort();
    for (const timer of this.timers.values()) clearTimeout(timer);
    const unsubscribe = this.unsubscribe;
    this.unsubscribe = undefined;
    return unsubscribe?.() ?? Promise.resolve();
  }
}
