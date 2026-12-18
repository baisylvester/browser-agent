import { build } from 'esbuild';
import { runInNewContext } from 'node:vm';
import { resolve } from 'node:path';
import { projectResolver } from '../scripts/project-resolver.mjs';
import { SqliteTaskStore } from '../packages/store/index.js';
import { Runtime } from '../packages/runtime/runtime.js';
import type { Model } from '../packages/model.js';
import { snapshot, until } from './helpers.js';

class Event {
  private listeners: ((...args: any[]) => unknown)[] = [];
  addListener = (listener: (...args: any[]) => unknown) => this.listeners.push(listener);
  removeListener = (listener: (...args: any[]) => unknown) => {
    this.listeners = this.listeners.filter((value) => value !== listener);
  };
  emit(...args: any[]) {
    for (const listener of this.listeners) listener(...args);
  }
}
let compiled: Promise<string> | undefined;
function workerCode() {
  compiled ??= build({
    absWorkingDir: process.cwd(),
    entryPoints: [resolve('apps/extension/background.ts')],
    plugins: [projectResolver(process.cwd())],
    tsconfigRaw: {},
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: 'es2023',
    define: { __AGENT_SERVER_PORT__: '4318', 'process.env.NODE_ENV': '"production"' },
  }).then((result) => result.outputFiles[0].text);
  return compiled;
}

export async function workerHarness(
  model: Model = {
    async decide() {
      return { kind: 'question', message: 'What next?' };
    },
  },
) {
  const storage: Record<string, unknown> = {};
  const sessionStorage: Record<string, unknown> = {};
  const states: any[] = [];
  const calls: { method: string; payload: any }[] = [];
  const sockets: Socket[] = [];
  const intervals: ReturnType<typeof setInterval>[] = [];
  const store = new SqliteTaskStore(':memory:');
  let observation: (() => Promise<unknown>) | undefined;
  let capture: (() => Promise<string>) | undefined;
  let captureCalls = 0;
  let tabActive = true;
  const storeApi = (data: Record<string, unknown>) => ({
    async get(keys: string | string[]) {
      return structuredClone(
        Object.fromEntries(
          (typeof keys === 'string' ? [keys] : keys)
            .filter((key) => key in data)
            .map((key) => [key, data[key]]),
        ),
      );
    },
    async set(values: Record<string, unknown>) {
      Object.assign(data, structuredClone(values));
    },
    async remove(keys: string | string[]) {
      for (const key of typeof keys === 'string' ? [keys] : keys) delete data[key];
    },
  });
  const runtime = new Runtime(store, model, (device, message) => {
    const socket = sockets.findLast((value) => value.deviceId === device && value.readyState === 1);
    if (!socket) return false;
    queueMicrotask(() => socket.receive(message));
    return true;
  });
  class Socket {
    static OPEN = 1;
    readyState = 0;
    deviceId = '';
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    onclose?: () => void;
    onerror?: () => void;
    constructor(_url: string) {
      sockets.push(this);
      queueMicrotask(() => {
        this.readyState = 1;
        this.onopen?.();
      });
    }
    receive(message: unknown) {
      if (this.readyState === 1) this.onmessage?.({ data: JSON.stringify(message) });
    }
    send(raw: string) {
      const input = JSON.parse(raw);
      if (input.type === 'auth') {
        this.deviceId = input.deviceId;
        queueMicrotask(() => this.receive({ type: 'ready' }));
        return;
      }
      calls.push({ method: input.method, payload: input.payload });
      void runtime.rpc(this.deviceId, input.method, input.payload).then(
        (task) => this.receive({ type: 'rpc', id: input.id, task }),
        (error) => this.receive({ type: 'error', id: input.id, error: error.message }),
      );
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      if (this.deviceId) runtime.disconnect(this.deviceId);
      this.onclose?.();
    }
  }
  const runtimeConnect = new Event();
  const chrome = {
    sidePanel: { async setPanelBehavior() {} },
    storage: { local: storeApi(storage), session: storeApi(sessionStorage) },
    runtime: {
      id: 'test-extension',
      getURL: (path: string) => `chrome-extension://test-extension/${path}`,
      onConnect: runtimeConnect,
      onMessage: new Event(),
    },
    scripting: { async executeScript() {} },
    windows: {
      async get() {
        return { focused: true };
      },
    },
    tabs: {
      async get() {
        return { id: 12, active: tabActive, windowId: 1, url: 'https://example.com/apply' };
      },
      async captureVisibleTab() {
        captureCalls++;
        return capture ? capture() : 'data:image/jpeg;base64,/9j/2Q==';
      },
      onActivated: new Event(),
      onUpdated: new Event(),
      async sendMessage(_tabId: number, message: any) {
        if (message.type === 'observe')
          return observation
            ? observation()
            : { ok: true, snapshot: snapshot({ browserSessionId: message.browserSessionId }) };
        return { ok: true };
      },
    },
    commands: { onCommand: new Event() },
  };
  runInNewContext(await workerCode(), {
    chrome,
    WebSocket: Socket,
    crypto,
    URL,
    TextEncoder,
    Uint8Array,
    Blob,
    atob,
    btoa,
    structuredClone,
    createImageBitmap: async () => ({ width: 1920, height: 1080, close() {} }),
    OffscreenCanvas: class {
      getContext() {
        return { drawImage() {} };
      }
      async convertToBlob() {
        return new Blob([Uint8Array.from([255, 216, 255, 217])]);
      }
    },
    console,
    setTimeout,
    clearTimeout,
    clearInterval,
    setInterval(callback: () => void, delay: number) {
      const timer = setInterval(callback, delay);
      timer.unref();
      intervals.push(timer);
      return timer;
    },
  });
  const port = {
    name: 'panel',
    sender: { id: 'test-extension', url: 'chrome-extension://test-extension/sidepanel.html' },
    onMessage: new Event(),
    onDisconnect: new Event(),
    postMessage(message: any) {
      if (message.type === 'state') states.push(structuredClone(message.state));
    },
  };
  runtimeConnect.emit(port);
  const fixture = {
    store,
    calls,
    get captureCalls() {
      return captureCalls;
    },
    setTabActive(value: boolean) {
      tabActive = value;
    },
    switchTabs() {
      chrome.tabs.onActivated.emit({ tabId: 99 });
    },
    delayCapture() {
      let release: (() => void) | undefined;
      capture = () =>
        new Promise((done) => {
          release = () => done('data:image/jpeg;base64,/9j/2Q==');
        });
      return {
        get started() {
          return Boolean(release);
        },
        release() {
          capture = undefined;
          release?.();
        },
      };
    },
    get state() {
      return states.at(-1);
    },
    get socket() {
      return sockets.at(-1)!;
    },
    send(message: unknown) {
      port.onMessage.emit(message);
    },
    delayObservation() {
      let release: (() => void) | undefined;
      observation = () =>
        new Promise((done) => {
          release = () =>
            done({
              ok: true,
              snapshot: snapshot({ browserSessionId: sessionStorage.browserSessionId as string }),
            });
        });
      return {
        get started() {
          return Boolean(release);
        },
        release() {
          observation = undefined;
          release?.();
        },
      };
    },
    async flush() {
      await new Promise((done) => setTimeout(done, 30));
    },
    async connect() {
      this.send({ type: 'connect', token: 'test-token-at-least-24-characters' });
      await until(() => this.state.connected);
      await this.flush();
    },
    async create() {
      this.send({ type: 'create', goal: 'Help me', mode: 'assist' });
      await until(() => Boolean(this.state.task));
      await until(() => this.state.task.status === 'WAITING_FOR_USER');
    },
    async close() {
      for (const socket of sockets) socket.close();
      runtime.shutdown();
      for (const timer of intervals) clearInterval(timer);
      await this.flush();
      await store.close();
    },
  };
  await fixture.connect();
  fixture.send({ type: 'bind', tabId: 12 });
  await until(() => fixture.state.boundTabId === 12);
  return fixture;
}
