import {
  EVENT_PAGE_SIZE,
  isQueueStore,
  type QueueStore,
  type TaskStore,
} from '../../packages/store/index.js';

type Socket = { send(data: string): void; readyState: number };
type Pump = { socket: Socket; cursor: number; busy: boolean; again: boolean };

/**
 * Delivers each device's event stream to its socket from a cursor (R2): on connect it replays
 * everything after the cursor the client reported, then sends new events as they are published.
 * Events go out in seq order, each once per connection; a client that keeps the last seq it
 * processed and ignores anything at or below it sees every event exactly once across reconnects.
 */
export class DeviceStreams {
  private pumps = new Map<string, Pump>();
  private publishing = false;
  private publishAgain = false;
  private timer?: ReturnType<typeof setInterval>;
  private unsubscribe?: () => Promise<void>;

  constructor(
    private store: TaskStore,
    private log: (message: string, error: unknown) => void,
  ) {}

  /** For PostgreSQL: runs the outbox publisher and listens for published events. */
  async start(pollMs = 500) {
    if (!isQueueStore(this.store)) return;
    const store: QueueStore = this.store;
    this.unsubscribe = await store.subscribe({
      onEvent: () => this.publish(),
      onStream: () => this.wakeAll(),
      onReset: () => {
        this.publish();
        this.wakeAll();
      },
    });
    // Fallback for missed notifications; publishing an empty outbox is one cheap query.
    this.timer = setInterval(() => this.publish(), pollMs);
    this.timer.unref();
    this.publish();
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    await this.unsubscribe?.();
    this.pumps.clear();
  }

  /**
   * Registers a newly authenticated socket. A cursor ahead of the stream (for example from
   * another database) cannot be trusted, so such a client, like one without a cursor, starts
   * at the head. Returns the cursor the stream starts after.
   */
  async attach(deviceId: string, socket: Socket, cursor?: number): Promise<number> {
    const head = await this.store.streamHead();
    const start = cursor !== undefined && cursor <= head ? cursor : head;
    this.pumps.set(deviceId, { socket, cursor: start, busy: false, again: false });
    return start;
  }

  detach(deviceId: string, socket: Socket) {
    if (this.pumps.get(deviceId)?.socket === socket) this.pumps.delete(deviceId);
  }

  /** Sends the device any events after its cursor. Coalesces concurrent calls. */
  wake(deviceId: string) {
    const pump = this.pumps.get(deviceId);
    if (!pump) return;
    if (pump.busy) {
      pump.again = true;
      return;
    }
    pump.busy = true;
    void this.drain(deviceId, pump)
      .catch((error) => this.log('Event stream delivery failed:', error))
      .finally(() => {
        pump.busy = false;
        // A wake that arrived after the drain's last check must not be lost.
        if (pump.again && this.pumps.get(deviceId) === pump) this.wake(deviceId);
      });
  }

  private wakeAll() {
    for (const deviceId of this.pumps.keys()) this.wake(deviceId);
  }

  private async drain(deviceId: string, pump: Pump) {
    do {
      pump.again = false;
      for (;;) {
        const page = await this.store.stream(deviceId, pump.cursor);
        for (const { seq, ...event } of page) {
          if (this.pumps.get(deviceId) !== pump || pump.socket.readyState !== 1) return;
          pump.socket.send(JSON.stringify({ type: 'event', seq, event }));
          pump.cursor = seq;
        }
        if (page.length < EVENT_PAGE_SIZE) break;
      }
    } while (pump.again);
  }

  private publish() {
    if (!isQueueStore(this.store)) return;
    if (this.publishing) {
      this.publishAgain = true;
      return;
    }
    this.publishing = true;
    const store = this.store;
    void (async () => {
      do {
        this.publishAgain = false;
        while ((await store.publish()) === EVENT_PAGE_SIZE);
      } while (this.publishAgain);
    })()
      .catch((error) => this.log('Publishing events failed:', error))
      .finally(() => {
        this.publishing = false;
        if (this.publishAgain) this.publish();
      });
  }
}
