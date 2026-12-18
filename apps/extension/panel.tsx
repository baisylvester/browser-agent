import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Task, AgentFile, Mode } from '../../packages/contracts.js';
import { BrowserVoice } from './voice.js';
import { actionDestination } from '../../packages/policy.js';
import './panel.css';

type State = {
  connected: boolean;
  task?: Task;
  boundTabId?: number;
  visionEnabled?: boolean;
  error: string;
  files: AgentFile[];
  control: { owner: string };
};
const initial: State = { connected: false, error: '', files: [], control: { owner: 'NONE' } };
function App() {
  const [state, setState] = useState<State>(initial);
  const [token, setToken] = useState('');
  const [tabs, setTabs] = useState<chrome.tabs.Tab[]>([]);
  const [selected, setSelected] = useState('');
  const [draft, setDraft] = useState('');
  const [mode, setMode] = useState<Mode>('assist');
  const [settings, setSettings] = useState(true);
  const [localError, setLocalError] = useState('');
  const [voiceStatus, setVoiceStatus] = useState('Microphone off');
  const [listening, setListening] = useState(false);
  const [partial, setPartial] = useState('');
  const [readReplies, setReadReplies] = useState(false);
  const port = useRef<chrome.runtime.Port | null>(null);
  const current = useRef(state);
  current.current = state;
  const read = useRef(false);
  read.current = readReplies;
  const voice = useRef<BrowserVoice | null>(null);
  const lastSpoken = useRef('');
  const send = (message: unknown) => {
    setLocalError('');
    if (!port.current) {
      setLocalError('Extension worker disconnected. Close and reopen the panel.');
      return;
    }
    try {
      port.current.postMessage(message);
    } catch {
      setLocalError('Extension worker disconnected. Close and reopen the panel.');
    }
  };
  const refreshTabs = async () => {
    const available = (await chrome.tabs.query({})).filter(
      (tab) => tab.id && /^https?:/.test(tab.url ?? ''),
    );
    setTabs(available);
    setSelected((value) =>
      available.some((t) => String(t.id) === value)
        ? value
        : String(available.find((t) => t.active)?.id ?? available[0]?.id ?? ''),
    );
  };
  const submitText = (text: string, modality: 'chat' | 'voice' = 'chat') => {
    if (!text.trim()) return;
    const task = current.current.task;
    if (task && !['COMPLETED', 'CANCELLED', 'FAILED'].includes(task.status))
      send({ type: 'message', text, modality });
    else send({ type: 'create', goal: text, mode, modality });
    setDraft('');
  };
  useEffect(() => {
    const connection = chrome.runtime.connect({ name: 'panel' });
    port.current = connection;
    connection.onMessage.addListener((message) => {
      if (message.type === 'state') setState(message.state);
    });
    connection.onDisconnect.addListener(() => {
      port.current = null;
      setLocalError('Worker disconnected. Reopen this panel.');
    });
    void chrome.storage.local.get('token').then((saved) => {
      if (typeof saved.token === 'string') setToken(saved.token);
    });
    void refreshTabs();
    return () => {
      port.current = null;
      connection.disconnect();
      voice.current?.stop();
    };
  }, []);
  useEffect(() => {
    if (state.connected) setSettings(false);
  }, [state.connected]);
  useEffect(() => {
    const last = state.task?.messages.filter((m) => m.role === 'assistant').at(-1);
    if (last && last.id !== lastSpoken.current) {
      lastSpoken.current = last.id;
      if (read.current) {
        if (!voice.current) voice.current = new BrowserVoice(() => {}, setVoiceStatus);
        voice.current.say(last.text);
      }
    }
  }, [state.task?.messages.length, state.task?.id]);
  async function bind() {
    try {
      const tab = tabs.find((t) => String(t.id) === selected);
      if (!tab?.url || !tab.id) throw new Error('Open a website and refresh the tab list.');
      const origin = new URL(tab.url).origin;
      if (!(await chrome.permissions.request({ origins: [`${origin}/*`] })))
        throw new Error('Website access was not granted.');
      send({ type: 'bind', tabId: tab.id });
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : 'Binding failed.');
    }
  }
  async function attach(list: FileList | null) {
    if (!list) return;
    try {
      for (const file of Array.from(list)) {
        if (file.size > 5 * 1024 * 1024) throw new Error('Maximum file size is 5 MB.');
        const bytes = new Uint8Array(await file.arrayBuffer());
        const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (b) =>
          b.toString(16).padStart(2, '0'),
        ).join('');
        let binary = '';
        for (let offset = 0; offset < bytes.length; offset += 32768)
          binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
        send({
          type: 'file',
          file: {
            ref: crypto.randomUUID(),
            name: file.name,
            size: file.size,
            type: file.type,
            hash,
            base64: btoa(binary),
          },
        });
      }
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : 'Attachment failed.');
    }
  }
  async function approve() {
    try {
      const task = current.current.task;
      if (!task?.pending) throw new Error('There is no pending action.');
      const destination = actionDestination(task.snapshot, task.pending.action);
      if (!(await chrome.permissions.request({ origins: [`${destination}/*`] })))
        throw new Error('Destination access was not granted.');
      send({ type: 'authorize', approved: true });
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : 'Authorization failed.');
    }
  }
  function toggleVoice() {
    if (listening) {
      voice.current?.stop();
      setListening(false);
      return;
    }
    voice.current?.stop();
    voice.current = new BrowserVoice(
      (text, final) => {
        setPartial(final ? '' : text);
        if (!final) return;
        const command = text
          .toLowerCase()
          .replace(/[.!?]+$/, '')
          .trim();
        if (/^(stop|pause|stop the task)$/.test(command)) {
          voice.current?.stopSpeech();
          send({ type: 'control', operation: 'pause' });
        } else if (/^(take over|handoff|hand off)$/.test(command))
          send({ type: 'control', operation: 'takeover' });
        else if (/^(continue|resume)$/.test(command))
          send({ type: 'control', operation: 'resume' });
        else if (/^(stop talking|stop speech)$/.test(command)) voice.current?.stopSpeech();
        else if (current.current.task?.pending)
          setLocalError(
            'Review the pending action in the panel. Voice cannot approve file transfer or submission in this MVP.',
          );
        else submitText(text, 'voice');
      },
      (status) => {
        setVoiceStatus(status);
        if (status.startsWith('Voice unavailable')) setListening(false);
      },
    );
    try {
      voice.current.start();
      setListening(true);
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : 'Voice failed.');
    }
  }
  const task = state.task;
  const active = task && !['COMPLETED', 'CANCELLED', 'FAILED'].includes(task.status);
  const pending = task?.pending;
  const pendingRef = pending && 'ref' in pending.action ? pending.action.ref : undefined;
  const pendingFile = pending?.action.tool === 'upload' ? pending.action.fileRef : undefined;
  return (
    <main>
      <header>
        <div className="brand">
          <span className="brand-mark">a</span>
          <div>
            <strong>Browser Agent</strong>
            <small>Your browser, with a copilot.</small>
          </div>
        </div>
        <button className="icon" onClick={() => setSettings(!settings)} aria-label="Settings">
          ⚙
        </button>
      </header>
      <div className="connection">
        <span className={`dot ${state.connected ? 'online' : ''}`} />
        {state.connected ? 'Local backend connected' : 'Backend disconnected'}
        <span className="version">MVP 0.1</span>
      </div>
      {settings && (
        <section className="card settings">
          <h2>Connect your workspace</h2>
          <p>
            Start the backend with <code>npm start</code>, then paste your local token.
          </p>
          <label>
            Backend token
            <input
              type="password"
              aria-label="Backend token"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder="From data/local-token.txt"
            />
          </label>
          <button className="primary" onClick={() => send({ type: 'connect', token })}>
            Connect backend
          </button>
          <small>127.0.0.1:4317 · keys stay in the backend</small>
        </section>
      )}
      <section className="binding">
        <label>
          Website tab
          <div className="row">
            <select
              aria-label="Website tab"
              value={selected}
              onChange={(e) => setSelected(e.target.value)}
            >
              {tabs.map((tab) => (
                <option key={tab.id} value={tab.id}>
                  {tab.title ?? tab.url}
                </option>
              ))}
            </select>
            <button onClick={() => void refreshTabs()} aria-label="Refresh tabs">
              ↻
            </button>
            <button onClick={() => void bind()}>Bind tab</button>
          </div>
        </label>
        <small>
          {state.boundTabId
            ? `Bound to tab ${state.boundTabId}. Actions stay in this tab.`
            : 'Choose the website you want help with.'}
        </small>
      </section>
      <section className="card">
        <label className="row">
          <input
            type="checkbox"
            checked={Boolean(state.visionEnabled)}
            onChange={(e) => send({ type: 'vision', enabled: e.target.checked })}
          />
          See browser screen
        </label>
        <small>
          {state.visionEnabled ? 'Vision on. ' : 'Vision off. '}
          Captures the active bound website with each task step. Visible content is sent to your
          configured model and saved in local task history. Requires an image-capable model.
          Changing this setting pauses the task. Closing the panel turns capture off.
        </small>
        {state.visionEnabled && task?.snapshot.screenshot && (
          <details>
            <summary>Latest screen capture</summary>
            <img
              src={task.snapshot.screenshot.dataUrl}
              alt="Latest bound website screen capture"
              style={{ width: '100%', display: 'block' }}
            />
            <small>
              Captured {new Date(task.snapshot.screenshot.capturedAt).toLocaleTimeString()}
            </small>
          </details>
        )}
      </section>
      {(localError || state.error) && (
        <div className="error" role="alert">
          {localError || state.error}
        </div>
      )}
      {task ? (
        <section className="taskbar">
          <div>
            <span className={`status status-${task.status.toLowerCase()}`}>
              {task.status.replaceAll('_', ' ')}
            </span>
            <small>
              {task.reason
                ? task.reason.replaceAll('_', ' ').toLowerCase()
                : `${task.steps} steps · ${task.mode}`}
            </small>
          </div>
          <div className="row">
            {active && (
              <>
                <button onClick={() => send({ type: 'control', operation: 'takeover' })}>
                  Take over
                </button>
                <button
                  className="danger"
                  onClick={() => {
                    voice.current?.stopSpeech();
                    send({ type: 'control', operation: 'pause' });
                  }}
                >
                  Stop
                </button>
              </>
            )}
            {task.status === 'PAUSED' && (
              <button
                className="primary"
                onClick={() => send({ type: 'control', operation: 'resume' })}
              >
                Resume
              </button>
            )}
            {active && (
              <button onClick={() => send({ type: 'control', operation: 'cancel' })}>Cancel</button>
            )}
          </div>
        </section>
      ) : null}
      <section className="conversation" aria-label="Conversation" aria-live="polite">
        {!task && (
          <div className="welcome">
            <span className="spark">✦</span>
            <h1>
              A little help,
              <br />
              right where you are.
            </h1>
            <p>
              Ask about this page, prepare a form, or delegate a website task. You can take over at
              any time.
            </p>
            <button
              className="suggestion"
              onClick={() => setDraft('Describe this page and explain what I can do here.')}
            >
              Help me understand this page <span>↗</span>
            </button>
            <button
              className="suggestion"
              onClick={() =>
                setDraft(
                  'Complete the demo application with name Alex Morgan and email alex@example.com, and submit.',
                )
              }
            >
              Try the local demo form <span>↗</span>
            </button>
          </div>
        )}
        {task?.messages.map((message) => (
          <article key={message.id} className={`message ${message.role}`}>
            <div className="message-label">
              {message.role === 'user' ? 'You' : 'Agent'}
              {message.modality === 'voice' ? ' · voice' : ''}
            </div>
            <div>{message.text}</div>
          </article>
        ))}
        {pending && (
          <section className="approval" aria-label="Review action">
            <div className="eyebrow">Your review</div>
            <h2>
              {pending.action.tool === 'upload'
                ? 'Share this document?'
                : 'Allow this website action?'}
            </h2>
            <p>{pending.message}</p>
            <dl>
              <dt>Destination</dt>
              <dd>{actionDestination(task!.snapshot, pending.action)}</dd>
              <dt>Action</dt>
              <dd>
                {pending.action.tool}
                {pendingRef
                  ? ` · ${task!.snapshot.elements.find((e) => e.ref === pendingRef)?.label ?? ''}`
                  : ''}
              </dd>
              {pendingFile && (
                <>
                  <dt>File</dt>
                  <dd>{task!.files.find((f) => f.ref === pendingFile)?.name}</dd>
                </>
              )}
            </dl>
            <p className="fine">
              Review the current website fields. Approval applies to these page details and expires
              after two minutes.
            </p>
            <div className="row">
              <button className="primary" onClick={() => void approve()}>
                Approve action
              </button>
              <button onClick={() => send({ type: 'authorize', approved: false })}>Decline</button>
            </div>
          </section>
        )}
      </section>
      <footer>
        <div className="row mode-row">
          <label>
            Mode{' '}
            <select
              aria-label="Mode"
              value={mode}
              disabled={Boolean(active)}
              onChange={(e) => setMode(e.target.value as Mode)}
            >
              <option value="guide">Guide</option>
              <option value="assist">Assist</option>
              <option value="delegate">Delegate</option>
            </select>
          </label>
          <label className="file-button">
            ＋ Attach
            <input
              aria-label="Attach files"
              type="file"
              multiple
              disabled={Boolean(active)}
              onChange={(e) => {
                void attach(e.target.files);
                e.target.value = '';
              }}
            />
          </label>
        </div>
        {state.files.length > 0 && (
          <div className="files">
            {state.files.map((file) => (
              <span key={file.ref}>
                {file.name}
                <button
                  disabled={Boolean(active)}
                  aria-label={`Remove ${file.name}`}
                  onClick={() => send({ type: 'remove-file', ref: file.ref })}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        )}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            submitText(draft);
          }}
        >
          <textarea
            aria-label="Message"
            placeholder={active ? 'Add a correction or answer…' : 'What would you like to do?'}
            value={draft}
            disabled={Boolean(pending)}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                submitText(draft);
              }
            }}
          />
          <button
            className="send"
            aria-label="Send message"
            disabled={!state.connected || !state.boundTabId || !draft.trim() || Boolean(pending)}
            type="submit"
          >
            ↑
          </button>
        </form>
        <div className="voice-row">
          <button className={listening ? 'mic listening' : 'mic'} onClick={toggleVoice}>
            {listening ? '■ Mic off' : '◉ Talk'}
          </button>
          <small>{partial || voiceStatus}</small>
          <button className="text-button" onClick={() => voice.current?.stopSpeech()}>
            Stop speech
          </button>
        </div>
        <label className="read-replies">
          <input
            type="checkbox"
            checked={readReplies}
            onChange={(e) => setReadReplies(e.target.checked)}
          />{' '}
          Read replies aloud
        </label>
        <p className="footnote">
          Voice availability depends on Chrome. Website text is sent to the configured model
          provider in AI mode. Alt+Shift+S stops actions.
        </p>
      </footer>
    </main>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
