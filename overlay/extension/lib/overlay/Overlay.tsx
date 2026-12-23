import { useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react';
import type { AgentState } from '../../../shared/protocol';
import type { VoicePhase } from '../voice/controller';
import { MAX_FILE_BYTES } from '../../../shared/files';
import {
  DEFAULT_PREFS, EMBED_ID, OVERLAY_PORT, PREFS_KEY, readPrefs, writePrefs,
  type HubState, type HubToOverlay, type OverlayPrefs, type OverlayToHub,
} from '../messages';

const PANEL_WIDTH = 360;
const MARGIN = 8;
/** Touch screens this narrow get a bottom sheet instead of a floating panel. */
const SHEET_WIDTH = 600;

/** The part of the page on screen: smaller than innerHeight with a phone keyboard open or a page wider than the screen. */
function visibleArea() {
  const v = window.visualViewport;
  const area = v ? { left: v.offsetLeft, top: v.offsetTop, width: v.width, height: v.height } : { left: 0, top: 0, width: innerWidth, height: innerHeight };
  return { ...area, sheet: matchMedia('(pointer: coarse)').matches && area.width <= SHEET_WIDTH };
}

export function Overlay() {
  const [prefs, setPrefs] = useState<OverlayPrefs>(DEFAULT_PREFS);
  const [hub, setHub] = useState<HubState>({ entries: [], agent: 'idle', connected: false, files: [], voice: { handsFree: false, phase: 'off' } });
  const [attachmentError, setAttachmentError] = useState('');
  const [level, setLevel] = useState(0);
  const [draft, setDraft] = useState('');
  const [drag, setDrag] = useState<{ left: number; top: number } | null>(null);
  const [viewport, setViewport] = useState(visibleArea);
  const port = useRef<chrome.runtime.Port | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const logEnd = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const filePicker = useRef<HTMLInputElement>(null);

  // Reflow a dragged panel when its tab moves to a smaller window. Otherwise its
  // saved top/left can put the composer outside the viewport while idle.
  useEffect(() => {
    const resize = () => {
      if ((window.visualViewport?.scale ?? 1) > 1.05) return; // pinch-zoomed: leave the panel where it is
      setViewport(visibleArea());
    };
    addEventListener('resize', resize);
    window.visualViewport?.addEventListener('resize', resize);
    window.visualViewport?.addEventListener('scroll', resize);
    return () => {
      removeEventListener('resize', resize);
      window.visualViewport?.removeEventListener('resize', resize);
      window.visualViewport?.removeEventListener('scroll', resize);
    };
  }, []);

  // Look and position are shared by all tabs.
  useEffect(() => {
    readPrefs().then(setPrefs);
    const onChange = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === 'local' && changes[PREFS_KEY]) setPrefs({ ...DEFAULT_PREFS, ...(changes[PREFS_KEY].newValue as Partial<OverlayPrefs> | undefined) });
    };
    chrome.storage.onChanged.addListener(onChange);
    return () => chrome.storage.onChanged.removeListener(onChange);
  }, []);

  // Connect to the background hub only while the overlay is shown; reconnect if the worker restarts.
  useEffect(() => {
    if (!prefs.visible) return;
    let closed = false;
    let retry: ReturnType<typeof setTimeout>;
    const open = () => {
      const p = chrome.runtime.connect({ name: OVERLAY_PORT });
      p.onMessage.addListener((m: HubToOverlay) => {
        if (m.type === 'sync') setHub(m.state);
        else if (m.type === 'level') setLevel(m.value);
      });
      p.onDisconnect.addListener(() => {
        port.current = null;
        if (!closed) retry = setTimeout(open, 1000);
      });
      port.current = p;
    };
    open();
    return () => { closed = true; clearTimeout(retry); port.current?.disconnect(); };
  }, [prefs.visible]);

  // A pending approval pops the chat open so it cannot be missed.
  const pending = hub.entries.filter((e) => e.kind === 'confirm' && !e.answer).length;
  useEffect(() => {
    if (pending > 0 && prefs.collapsed) void writePrefs({ collapsed: false });
  }, [pending]);

  // Braces matter: scrollIntoView returns a Promise in newer Chrome, and React would call it as a cleanup.
  useEffect(() => { void logEnd.current?.scrollIntoView({ block: 'end' }); }, [hub.entries.length, prefs.collapsed, viewport.height, hub.voice.phase === 'off']);
  useEffect(() => { if (prefs.visible && !prefs.collapsed && !viewport.sheet) input.current?.focus({ preventScroll: true }); }, [prefs.visible, prefs.collapsed]);

  if (!prefs.visible) return null;

  const send = (msg: OverlayToHub) => port.current?.postMessage(msg);
  const busy = hub.agent !== 'idle';
  const voice = hub.voice;
  const micActive = voice.phase === 'listening' || voice.phase === 'hearing';
  const ring = { '--level': micActive ? level.toFixed(2) : '0' } as CSSProperties;

  // Keep page shortcuts (e.g. "/" to search) from firing while typing in the chat.
  const isolate = (e: { stopPropagation(): void }) => e.stopPropagation();

  if (prefs.collapsed) {
    return (
      <div className="layer" onKeyDown={isolate}>
        <button
          className={`orb glass ${busy ? 'busy' : ''} ${pending ? 'attention' : ''} ${micActive ? 'mic-on' : ''}`}
          style={viewport.sheet ? { ...ring, right: 'auto', bottom: 'auto', left: viewport.left + viewport.width - 68, top: viewport.top + viewport.height - 72 } : ring}
          title={`Browser Agent: ${statusLabel(hub)} (click to open)`}
          aria-label="Open Browser Agent chat"
          onClick={() => writePrefs({ collapsed: false })}
        >
          {voice.handsFree ? <MicIcon /> : <ChatIcon />}
          <span className={`badge ${hub.connected ? 'on' : ''}`} />
        </button>
      </div>
    );
  }

  const pos = drag ?? clampPosition(prefs, viewport.width, viewport.height);
  // Leave some of the page in view, except while the keyboard already takes that space.
  const sheetHeight = Math.min(viewport.height - MARGIN * 2, Math.max(340, viewport.height * 0.6));
  const place: CSSProperties = viewport.sheet
    ? { left: viewport.left + MARGIN, width: viewport.width - MARGIN * 2, top: viewport.top + viewport.height - sheetHeight - MARGIN, height: sheetHeight }
    : pos ? { left: pos.left, top: pos.top } : { right: 20, bottom: 20 };

  function startDrag(e: ReactPointerEvent<HTMLElement>) {
    if (viewport.sheet || (e.target as HTMLElement).closest('button') || !panel.current) return;
    const rect = panel.current.getBoundingClientRect();
    const dx = e.clientX - rect.left;
    const dy = e.clientY - rect.top;
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    let last = { left: rect.left, top: rect.top };
    const move = (ev: PointerEvent) => {
      last = {
        left: clamp(ev.clientX - dx, MARGIN, innerWidth - rect.width - MARGIN),
        top: clamp(ev.clientY - dy, MARGIN, innerHeight - rect.height - MARGIN),
      };
      setDrag(last);
    };
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      void writePrefs(last).then(() => setDrag(null));
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
  }

  function submit(e?: { preventDefault(): void }) {
    e?.preventDefault();
    const text = draft.trim();
    if (!text || busy || !hub.connected) return;
    send({ type: 'user_message', text });
    setDraft('');
    if (viewport.sheet) input.current?.blur(); // closes the keyboard so the reply is visible
  }
  async function attachFiles(files: FileList | null) {
    setAttachmentError('');
    if (!files || busy) return;
    try {
      for (const file of Array.from(files)) {
        if (file.size > MAX_FILE_BYTES) throw new Error('Each attachment must be at most 5 MB.');
        const bytes = new Uint8Array(await file.arrayBuffer());
        const sha256 = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(byte => byte.toString(16).padStart(2, '0')).join('');
        let binary = '';
        for (let offset = 0; offset < bytes.length; offset += 32768) binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
        send({ type: 'file_add', file: { id: crypto.randomUUID(), name: file.name, size: file.size, mime: file.type, sha256 }, data: btoa(binary) });
      }
    } catch (error) { setAttachmentError(error instanceof Error ? error.message : 'Could not attach the document.'); }
  }

  return (
    <div className="layer" onKeyDown={isolate} onKeyUp={isolate} onKeyPress={isolate}>
      <div
        ref={panel}
        className="panel glass"
        role="dialog"
        aria-label="Browser Agent chat"
        style={place}
      >
        <header onPointerDown={startDrag}>
          <span className={`dot ${hub.connected ? 'on' : ''}`} />
          <span className="title">Browser Agent</span>
          <span className="status">{statusLabel(hub)}</span>
          {!hub.connected && <button className="btn" onClick={() => send({ type: 'reconnect' })}>Reconnect</button>}
          {busy && <button className="btn danger" onClick={() => send({ type: 'stop' })}>Stop</button>}
          <button className="icon-btn" title="New chat" aria-label="New chat" onClick={() => send({ type: 'reset' })}>↺</button>
          <button className="icon-btn" title="Retract" aria-label="Retract chat" onClick={() => writePrefs({ collapsed: true })}>–</button>
          {/* In-page build: no toolbar button to bring it back, so no Hide. */}
          {chrome.runtime.id !== EMBED_ID && <button className="icon-btn" title="Hide (toolbar button or Alt+Shift+A brings it back)" aria-label="Hide chat" onClick={() => writePrefs({ visible: false })}>×</button>}
        </header>

        {(voice.phase !== 'off' || voice.error) && (
          <div className={`voicebar ${voice.phase}`} style={ring}>
            <span className="meter" aria-hidden="true"><i /><i /><i /><i /><i /></span>
            <span>{voice.error && voice.phase === 'off' ? voice.error : voiceLabel(voice.phase, voice.handsFree)}</span>
          </div>
        )}

        <div className="log">
          {hub.entries.length === 0 && (
            <div className="hint">Ask about this page or give me a task, like “fill in the contact form with my name”.</div>
          )}
          {hub.entries.map((e, i) =>
            e.kind === 'confirm' ? (
              <div key={i} className="confirm">
                <div className="label">Approve this action?</div>
                <div>{e.text}</div>
                {e.answer ? (
                  <div className="done">{e.answer === 'approved' ? 'Approved' : e.answer === 'cancelled' ? 'Cancelled' : 'Rejected'}</div>
                ) : (
                  <div className="row">
                    <button className="btn primary" onClick={() => send({ type: 'confirmation', id: e.id, approved: true })}>Approve</button>
                    <button className="btn" onClick={() => send({ type: 'confirmation', id: e.id, approved: false })}>Reject</button>
                  </div>
                )}
              </div>
            ) : (
              <div key={i} className={`msg ${e.kind}`}>
                {e.kind === 'user' && e.voice && <span className="said" title="Spoken"><MicIcon /></span>}
                {e.text}
              </div>
            ),
          )}
          <div ref={logEnd} />
        </div>

        {(hub.files ?? []).length > 0 && <div className="attachments" aria-label="Selected documents">
          {hub.files.map(file => <span className="attachment" key={file.id} title={`${file.size} bytes · ${file.sha256.slice(0, 12)}`}>
            <span>{file.name}</span><button className="icon-btn" aria-label={`Remove ${file.name}`} disabled={busy} onClick={() => send({ type: 'file_remove', id: file.id })}>×</button>
          </span>)}
        </div>}
        {attachmentError && <div className="attachment-error" role="alert">{attachmentError}</div>}
        <form onSubmit={submit}>
          <input ref={filePicker} type="file" multiple aria-label="Attach documents" className="file-picker" disabled={busy} onChange={event => { void attachFiles(event.target.files); event.target.value = ''; }} />
          <button className="btn attach" type="button" title="Attach documents (5 MB each)" aria-label="Choose documents" disabled={busy} onClick={() => filePicker.current?.click()}>＋</button>
          <textarea
            ref={input}
            rows={1}
            value={draft}
            placeholder={viewport.sheet ? (hub.connected ? 'Message…' : 'Offline') : hub.connected ? 'Ask or give a task…' : 'Agent server is offline'}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); } }}
          />
          <button
            type="button"
            className={`mic ${micActive || voice.handsFree ? 'on' : ''} ${voice.phase === 'transcribing' ? 'busy' : ''}`}
            style={ring}
            title={voice.handsFree ? 'Voice is on: just talk. Click to turn off.' : 'Turn on voice: keeps listening until you turn it off'}
            aria-label={voice.handsFree ? 'Turn off voice' : 'Turn on voice'}
            aria-pressed={voice.handsFree}
            onClick={() => send({ type: 'voice_handsfree', on: !voice.handsFree })}
          >
            <MicIcon />
          </button>
          <button className="btn primary" type="submit" disabled={!draft.trim() || !hub.connected || busy}>Send</button>
        </form>
      </div>
    </div>
  );
}

function clampPosition(p: OverlayPrefs, width: number, height: number): { left: number; top: number } | null {
  if (p.left === null || p.top === null) return null;
  return {
    left: clamp(p.left, MARGIN, width - Math.min(PANEL_WIDTH, Math.max(0, width - MARGIN * 2)) - MARGIN),
    top: clamp(p.top, MARGIN, height - Math.min(540, Math.max(0, height - 40)) - MARGIN),
  };
}

function clamp(v: number, lo: number, hi: number) {
  return Math.max(lo, Math.min(v, Math.max(lo, hi)));
}

function statusLabel(hub: HubState) {
  if (!hub.connected) return 'offline';
  const labels: Record<AgentState, string> = { idle: 'ready', thinking: 'thinking…', acting: 'acting…', awaiting_confirmation: 'needs your OK' };
  return labels[hub.agent];
}

function ChatIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 5h16v11H9l-5 4z" />
      <path d="M8 10h8M8 13h5" />
    </svg>
  );
}

function voiceLabel(phase: VoicePhase, handsFree: boolean) {
  switch (phase) {
    case 'starting': return 'Starting the microphone… choose Allow if asked';
    case 'listening': return handsFree ? 'Listening… tap the mic to turn off' : 'Listening… press the shortcut again when done';
    case 'hearing': return 'Hearing you…';
    case 'transcribing': return 'Getting your words…';
    case 'speaking': return handsFree ? 'Speaking… talk to interrupt' : 'Speaking…';
    default: return '';
  }
}

function MicIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="9" y="3" width="6" height="11" rx="3" />
      <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
    </svg>
  );
}
