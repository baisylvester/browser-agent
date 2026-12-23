// In-page build of the agent overlay for a site you own, no extension needed.
// A small `chrome` shim lets the unchanged hub, overlay and page runtime run in the page itself.
// The extension's offscreen recorder runs in the page too, so the site itself asks for the microphone.
// shortcut: `navigate` reloads the page, which ends the running task; use the extension for multi-page tasks.
import { EMBED_ID as ID, type PageOp, type PageRequest } from '../lib/messages';
import * as runtime from '../lib/page-runtime';

const ops: Record<PageOp, (args: any) => unknown> = {
  ping: () => true,
  snapshot: () => runtime.snapshot(),
  click: runtime.click,
  type_text: runtime.typeText,
  select_option: runtime.selectOption,
  press_key: runtime.pressKey,
  scroll: runtime.scroll,
  upload_file: runtime.uploadFile,
  revoke: (a: { executionId?: string }) => runtime.revoke(a.executionId),
  set_running: (a: { running: boolean }) => runtime.setRunning(a.running),
};

type Listener = (...args: any[]) => void;
const event = () => {
  const ls = new Set<Listener>();
  return { ls, addListener: (l: Listener) => ls.add(l), removeListener: (l: Listener) => ls.delete(l) };
};
const storageChanged = event();
const runtimeMessage = event();

/** chrome.storage area on Web Storage; the overlay listens for its changes. */
function area(store: Storage, name: string) {
  const key = (k: string) => `browserAgent.${k}`;
  return {
    async get(keys: string | string[]) {
      return Object.fromEntries([keys].flat().map(k => {
        const raw = store.getItem(key(k));
        return [k, raw === null ? undefined : JSON.parse(raw)];
      }));
    },
    async set(items: Record<string, unknown>) {
      for (const [k, v] of Object.entries(items)) store.setItem(key(k), JSON.stringify(v));
      const changes = Object.fromEntries(Object.entries(items).map(([k, v]) => [k, { newValue: v }]));
      storageChanged.ls.forEach(l => l(changes, name));
    },
  };
}

let hub: { attach(port: unknown): void; stop(): void } | undefined;

/** Two linked ends of a runtime port: the overlay keeps one, the hub gets the other. */
function portPair(name: string) {
  const make = () => ({ name, sender: { id: ID, tab: { id: 1 } }, onMessage: event(), onDisconnect: event(), other: null as any,
    postMessage(m: unknown) { const to = this.other; queueMicrotask(() => to.onMessage.ls.forEach((l: Listener) => l(m, to))); },
    disconnect() { const to = this.other; queueMicrotask(() => to.onDisconnect.ls.forEach((l: Listener) => l(to))); } });
  const a = make(), b = make();
  a.other = b; b.other = a;
  return [a, b];
}

(globalThis as any).chrome = {
  storage: { local: area(localStorage, 'local'), session: area(sessionStorage, 'session'), onChanged: storageChanged },
  runtime: {
    id: ID,
    ContextType: { OFFSCREEN_DOCUMENT: 'OFFSCREEN_DOCUMENT' },
    onMessage: runtimeMessage,
    connect({ name }: { name: string }) { const [overlay, hubEnd] = portPair(name); hub?.attach(hubEnd); return overlay; },
    // Hub and recorder share this page, so messages go straight to every listener.
    async sendMessage(msg: any) {
      // The extension opens its own grant page here; a site can only point at the browser's permission.
      if (msg.event === 'error' && msg.name === 'NotAllowedError') {
        void navigator.permissions?.query({ name: 'microphone' as PermissionName }).then(p => {
          p.onchange = () => { if (p.state === 'granted') runtimeMessage.ls.forEach(l => l({ source: 'mic_page', event: 'granted' })); };
        }).catch(() => {});
        msg = { ...msg, name: 'Blocked', message: 'access is blocked. Allow the microphone for this site in the address bar, or open this page in Chrome if there is no such option.' };
      }
      runtimeMessage.ls.forEach(l => l(msg));
    },
    getContexts: async () => [{}], // the recorder is always loaded, see below
    getURL: (p: string) => p,
  },
  tabs: {
    async sendMessage(_tab: number, msg: PageRequest) {
      try { return { ok: true, result: await ops[msg.op](msg.args ?? {}) }; }
      catch (err) { return { ok: false, error: err instanceof Error ? err.message : String(err) }; }
    },
    get: async () => ({ id: 1, status: document.readyState === 'complete' ? 'complete' : 'loading' }),
    update: async (_tab: number, { url }: { url: string }) => { location.assign(url); },
    query: async () => [{ id: 1 }],
    create: async ({ url }: { url: string }) => { open(url); },
    onUpdated: event(),
  },
  scripting: { executeScript: async () => [] },
  tts: {
    speak(text: string, opts: { rate?: number; onEvent?: (e: { type: string }) => void }) {
      // Android's WebView has no speech synthesis; the reply still shows in the chat.
      if (!('speechSynthesis' in window)) { queueMicrotask(() => opts.onEvent?.({ type: 'end' })); return; }
      const u = new SpeechSynthesisUtterance(text);
      u.rate = opts.rate ?? 1;
      u.onend = () => opts.onEvent?.({ type: 'end' });
      u.onerror = () => opts.onEvent?.({ type: 'error' });
      speechSynthesis.speak(u);
    },
    stop: () => window.speechSynthesis?.cancel(),
  },
};

// After the shim exists: these modules touch `chrome` when they load or construct.
const [{ AgentHub }, { mountOverlay }, { readPrefs, writePrefs }] = await Promise.all([
  import('../lib/hub'), import('../lib/overlay/mount'), import('../lib/messages'),
  import('../entrypoints/offscreen/main'),
]);
hub = new AgentHub() as any;
addEventListener('keydown', (e) => { if (e.key === 'Escape' && e.isTrusted) { runtime.revoke(); hub?.stop(); } }, true);
if (!(await readPrefs()).visible) await writePrefs({ visible: true, collapsed: true });
mountOverlay();
// Phones close the connection while the browser is in the background; pick it up again on return.
document.addEventListener('visibilitychange', () => { if (!document.hidden) void (hub as any).connect(); });
