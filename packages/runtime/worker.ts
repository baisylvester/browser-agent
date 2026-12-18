import { randomUUID } from 'node:crypto';
import type { Job, QueueStore } from '../store/index.js';
import type { Runtime } from './runtime.js';

export type WorkerOptions = {
  id?: string;
  /** Jobs run at the same time by this process. Default 4. */
  concurrency?: number;
  /** Lease length; renewed every third of it while a step runs. Default 30 s. */
  leaseMs?: number;
  /** Fallback poll interval when no job notification arrives. Default 1 s. */
  pollMs?: number;
};

/**
 * Claims runtime steps from the durable queue and runs them under a renewable lease (R2).
 * A lease that cannot be renewed aborts the step; the store's fencing then rejects any write
 * the step still attempts, so a stalled worker can never dispatch after another took over.
 */
export class Worker {
  readonly id: string;
  private concurrency: number;
  private leaseMs: number;
  private pollMs: number;
  private stopped = true;
  private loops: Promise<void>[] = [];
  private wakers = new Set<() => void>();
  private unsubscribe?: () => Promise<void>;

  constructor(
    private runtime: Runtime,
    private store: QueueStore,
    options: WorkerOptions = {},
  ) {
    if (runtime.role !== 'worker') throw new Error('A Worker needs a runtime in the worker role.');
    this.id = options.id ?? `worker-${randomUUID().slice(0, 8)}`;
    this.concurrency = options.concurrency ?? 4;
    this.leaseMs = options.leaseMs ?? 30000;
    this.pollMs = options.pollMs ?? 1000;
  }

  async start() {
    if (!this.stopped) return;
    this.stopped = false;
    await this.runtime.start();
    this.unsubscribe = await this.store.subscribe({ onJob: () => this.wake() });
    this.loops = Array.from({ length: this.concurrency }, () => this.loop());
  }

  /** Stops claiming, aborts running steps and waits for the loops to finish. */
  async stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.wake();
    await this.runtime.shutdown();
    await Promise.allSettled(this.loops);
    await this.unsubscribe?.();
  }

  private wake() {
    for (const wake of [...this.wakers]) wake();
  }

  private idle(): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.wakers.delete(done);
        resolve();
      };
      const timer = setTimeout(done, this.pollMs);
      timer.unref();
      this.wakers.add(done);
    });
  }

  private async loop() {
    while (!this.stopped) {
      let job: Job | undefined;
      try {
        job = await this.store.jobs.claim(this.id, this.leaseMs);
      } catch (error) {
        console.error(`${this.id}: claiming a job failed:`, (error as Error).message);
      }
      if (job) await this.run(job);
      else await this.idle();
    }
  }

  /** Runs one claimed job. Exposed for tests; normally called by the claim loops. */
  async run(job: Job) {
    let lost = false;
    const renewal = setInterval(() => {
      void this.store.jobs
        .renew(job.taskId, job.lease, this.leaseMs)
        .catch(() => false)
        .then((held: boolean) => {
          if (held || lost) return;
          lost = true;
          this.runtime.abortStep(job.taskId);
        });
    }, this.leaseMs / 3);
    renewal.unref();
    let again = false;
    try {
      again = (await this.runtime.runStep(job.taskId, job.deviceId, job.lease)) === 'again';
    } catch (error) {
      console.error(`${this.id}: step for task ${job.taskId} failed:`, error);
    } finally {
      clearInterval(renewal);
    }
    try {
      await this.store.jobs.complete(job.taskId, job.lease, again);
    } catch (error) {
      // The lease simply expires and another worker retries the step.
      console.error(`${this.id}: releasing a job failed:`, (error as Error).message);
    }
  }
}
