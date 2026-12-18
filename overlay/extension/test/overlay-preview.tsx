// Renders the real overlay on a plain page with a fake `chrome` API, so its look and
// behavior can be checked in any browser without loading the extension.
import type { HubState } from '../lib/messages';

const store: Record<string, unknown> = {};
const storageListeners: Array<(c: Record<string, { newValue?: unknown }>, area: string) => void> = [];

const demo: HubState = {
  files: [],
  connected: true,
  voice: { handsFree: false, phase: 'off' },
  agent: 'awaiting_confirmation',
  entries: [
    { kind: 'user', voice: true, text: 'Fill in the contact form with my name, Ada Lovelace, topic Support, and send it.' },
    { kind: 'agent', text: "I'll read the page and fill in the form." },
    { kind: 'action', text: '→ read_page ' },
    { kind: 'action', text: '→ type_text ref="e1" text="Ada Lovelace" clear=true' },
    { kind: 'action', text: '→ select_option ref="e3" option="Support"' },
    { kind: 'agent', text: 'The form is filled in. Sending it needs your approval.' },
    { kind: 'confirm', id: 'c1', text: 'Click button "Send message"' },
  ],
};

(globalThis as any).chrome = {
  storage: {
    local: {
      get: async (key: string) => ({ [key]: store[key] }),
      set: async (items: Record<string, unknown>) => {
        Object.assign(store, items);
        const changes = Object.fromEntries(Object.entries(items).map(([k, v]) => [k, { newValue: v }]));
        storageListeners.forEach((l) => l(changes, 'local'));
      },
    },
    onChanged: {
      addListener: (l: (typeof storageListeners)[number]) => storageListeners.push(l),
      removeListener: () => {},
    },
  },
  runtime: {
    connect: () => {
      const onMsg: Array<(m: unknown) => void> = [];
      const push = () => onMsg.forEach((l) => l({ type: 'sync', state: { ...demo } }));
      // Fake mic: a wobbling level while "listening", like someone talking.
      let t = 0;
      setInterval(() => {
        const on = demo.voice.phase === 'listening' || demo.voice.phase === 'hearing';
        t += 1;
        onMsg.forEach((l) => l({ type: 'level', value: on ? Math.abs(Math.sin(t / 2)) * 0.8 : 0 }));
      }, 100);
      const port = {
        onMessage: { addListener: (l: (m: unknown) => void) => { onMsg.push(l); setTimeout(() => l({ type: 'sync', state: demo }), 0); } },
        onDisconnect: { addListener: () => {} },
        disconnect: () => {},
        postMessage: (m: any) => {
          (window as any).__sent = [...((window as any).__sent ?? []), m];
          if (m.type === 'confirmation') {
            demo.entries = demo.entries.map((e) => (e.kind === 'confirm' && e.id === m.id ? { ...e, answer: m.approved ? 'approved' : 'rejected' } : e));
            demo.agent = 'acting';
          }
          if (m.type === 'user_message') demo.entries = [...demo.entries, { kind: 'user', text: m.text }];
          if (m.type === 'file_add') demo.files = [...demo.files, m.file];
          if (m.type === 'file_remove') demo.files = demo.files.filter(file => file.id !== m.id);
          if (m.type === 'voice_handsfree') demo.voice = { handsFree: m.on, phase: m.on ? 'listening' : 'off' };
          if (m.type === 'voice_tap') {
            if (demo.voice.phase === 'off') demo.voice = { ...demo.voice, phase: 'listening' };
            else {
              demo.voice = { ...demo.voice, phase: 'transcribing' };
              setTimeout(() => {
                demo.entries = [...demo.entries, { kind: 'user', voice: true, text: 'Now open the pricing page' }];
                demo.voice = { ...demo.voice, phase: 'off' };
                push();
              }, 900);
            }
          }
          onMsg.forEach((l) => l({ type: 'sync', state: { ...demo } }));
        },
      };
      return port;
    },
    sendMessage: async () => {},
  },
};

store.overlayPrefs = { visible: true, collapsed: false, left: null, top: null };
const { mountOverlay } = await import('../lib/overlay/mount');
mountOverlay();
