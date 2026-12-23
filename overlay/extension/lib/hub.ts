// Lives in the background service worker. Owns the server WebSocket, the transcript, tool
// execution and voice, so the chat survives page navigations and is the same in every tab.
import type { ClientMessage, ServerMessage, ToolName } from '../../shared/protocol';
import type { Entry, HubState, HubToOverlay, OverlayToHub } from './messages';
import { TabDriver } from './tools';
import { routeTranscript, speakable } from './voice/commands';
import { VoiceController } from './voice/controller';
import { FileVault } from './files';
import { checkServerConfig, readServerConfig, socketProtocols } from './server-config';

const STATE_KEY = 'hubState';
const MAX_ENTRIES = 300;
const PING_MS = 20_000; // socket traffic keeps an MV3 service worker alive

export class AgentHub {
  private ws: WebSocket | null = null;
  private ports = new Set<chrome.runtime.Port>();
  private driver: TabDriver | null = null;
  private ping: ReturnType<typeof setInterval> | undefined;
  private state: HubState = { entries: [], agent: 'idle', connected: false, files: [], voice: { handsFree: false, phase: 'off' } };
  private ready: Promise<void>;
  private voice: VoiceController;
  /** Speak replies aloud: on in hands-free, or when the last request was spoken. */
  private speakReplies = false;
  /** Hands-free was on before a page reload or worker restart; the first overlay to attach turns it back on. */
  private resumeHandsFree = false;
  /** A spoken request that arrived while the agent was busy; sent once it has stopped. */
  private queued: string | null = null;
  /** Tab that voice input is aimed at (the tab where the mic was used). */
  private voiceTab: number | undefined;
  private files = new FileVault();
  private acceptTools = false;
  private connecting = false;
  private generation = 0;
  private audioIds = new Set<string>();
  private toolResults = new Map<string, ClientMessage | null>();

  constructor() {
    this.voice = new VoiceController({
      onUtterance: (mime, data) => {
        const id = crypto.randomUUID(); this.audioIds.add(id);
        this.send({ type: 'audio', id, mime, data });
      },
      onState: (voice) => this.update({ voice }),
      onLevel: (value) => this.broadcast({ type: 'level', value }),
    });
    // Restore the transcript if the service worker was restarted.
    this.ready = chrome.storage.session.get(STATE_KEY).then((got) => {
      const saved = got[STATE_KEY] as HubState | undefined;
      this.resumeHandsFree = Boolean(saved?.voice?.handsFree);
      if (saved) this.state = { ...saved, entries: saved.entries.map(entry => entry.kind === 'confirm' && !entry.answer ? { ...entry, answer: 'cancelled' } : entry), files: [], agent: 'idle', connected: false, voice: { handsFree: false, phase: 'off' } };
    });
  }

  async attach(port: chrome.runtime.Port) {
    if (port.sender?.id !== chrome.runtime.id) return;
    await this.ready;
    this.ports.add(port);
    port.onDisconnect.addListener(() => this.ports.delete(port));
    port.onMessage.addListener((msg: OverlayToHub) => this.fromOverlay(port, msg));
    this.post(port, { type: 'sync', state: this.state });
    this.connect();
    if (this.resumeHandsFree) {
      this.resumeHandsFree = false;
      this.speakReplies = true;
      await this.voice.setHandsFree(true);
    }
  }

  stop(preserveQueued = false) {
    this.generation++;
    this.acceptTools = false;
    if (!preserveQueued) this.queued = null;
    this.driver?.stop();
    this.audioIds.clear(); this.voice.cancelTranscripts();
    this.closeConfirmations();
    this.voice.stopSpeaking();
    this.send({ type: 'stop' });
  }

  /** Keyboard shortcut for the mic. */
  async voiceTap(tabId?: number) {
    this.voiceTab = tabId ?? this.voiceTab;
    this.connect();
    await this.voice.tap();
  }

  // ---------- overlay -> hub ----------

  private async fromOverlay(port: chrome.runtime.Port, msg: OverlayToHub) {
    const tabId = port.sender?.tab?.id;
    switch (msg.type) {
      case 'file_add':
        if (this.state.agent !== 'idle') { this.add({ kind: 'error', text: 'Stop the current task before changing attachments.' }); break; }
        try {
          await this.files.add({ file: msg.file, data: msg.data });
          if (this.state.agent !== 'idle') { this.files.remove(msg.file.id); throw new Error('The task started before attachment registration finished. Attach it again after stopping.'); }
          this.update({ files: this.files.list() });
        } catch (error) { this.add({ kind: 'error', text: error instanceof Error ? error.message : 'Attachment failed.' }); }
        break;
      case 'file_remove':
        if (this.state.agent !== 'idle') break;
        this.files.remove(msg.id); this.update({ files: this.files.list() }); break;
      case 'user_message':
        this.speakReplies = this.state.voice.handsFree;
        this.sendUser(msg.text, tabId, false);
        break;
      case 'confirmation':
        this.answer(msg.id, msg.approved);
        break;
      case 'stop':
        this.stop();
        break;
      case 'reset':
        this.stop();
        this.speakReplies = this.state.voice.handsFree;
        this.queued = null;
        this.send({ type: 'reset' });
        this.update({ entries: [] });
        break;
      case 'reconnect':
        this.connect();
        break;
      case 'voice_tap':
        await this.voiceTap(tabId);
        break;
      case 'voice_handsfree':
        if (!msg.on) { this.audioIds.clear(); this.voice.cancelTranscripts(); }
        this.voiceTab = tabId ?? this.voiceTab;
        this.speakReplies = msg.on;
        this.connect();
        await this.voice.setHandsFree(msg.on);
        break;
    }
  }

  private sendUser(text: string, tabId: number | undefined, voice: boolean, display = true) {
    if (!this.state.connected) {
      this.add({ kind: 'error', text: 'Not connected to the agent server. Start it, then press Reconnect.' });
      return;
    }
    if (this.state.agent !== 'idle') { this.add({ kind: 'error', text: 'Stop the current task or wait before giving a new instruction.' }); return; }
    // The agent works in the tab the request came from.
    if (tabId === undefined) { this.add({ kind: 'error', text: 'No website tab is selected.' }); return; }
    this.audioIds.clear(); this.voice.cancelTranscripts();
    this.driver?.stop();
    this.driver = new TabDriver(tabId, id => this.files.get(id));
    this.generation++; this.acceptTools = true;
    if (display) this.add({ kind: 'user', text, voice: voice || undefined });
    this.update({ agent: 'thinking' });
    this.send({ type: 'user_message', text, files: this.files.list() });
  }

  private answer(id: string, approved: boolean) {
    if (!this.state.connected || !this.acceptTools || !this.state.entries.some(e => e.kind === 'confirm' && e.id === id && !e.answer)) return;
    this.send({ type: 'confirmation', id, approved });
    this.update({
      entries: this.state.entries.map((e) =>
        e.kind === 'confirm' && e.id === id ? { ...e, answer: approved ? 'approved' : 'rejected' } : e,
      ),
    });
  }

  // ---------- voice -> hub ----------

  private async onTranscript(text: string, error?: string) {
    const generation = this.generation;
    this.voice.transcriptDone(error);
    if (error) {
      this.add({ kind: 'error', text: error });
      return;
    }
    if (!text.trim() && !this.state.voice.handsFree) {
      this.add({ kind: 'error', text: "I didn't catch any words. Try again, closer to the microphone." });
      return;
    }
    const pending = this.state.entries.find((e) => e.kind === 'confirm' && !e.answer);
    const busy = this.state.agent !== 'idle';
    const action = routeTranscript(text, { pendingConfirm: Boolean(pending), busy });

    switch (action.kind) {
      case 'ignore':
        return;
      case 'approve':
      case 'reject':
        if (pending?.kind === 'confirm') {
          this.add({ kind: 'user', text, voice: true });
          this.answer(pending.id, action.kind === 'approve');
        }
        return;
      case 'stop':
        this.add({ kind: 'user', text, voice: true });
        this.stop();
        return;
      case 'exit_handsfree':
        await this.voice.setHandsFree(false);
        this.say('Voice is off.');
        return;
      case 'message': {
        this.speakReplies = true;
        if (busy) {
          // A new instruction mid-task redirects: stop, then send it once the agent is idle.
          this.queued = action.text;
          this.add({ kind: 'user', text: action.text, voice: true });
          this.stop(true);
          return;
        }
        const tabId = this.voiceTab ?? (await activeTabId());
        if (generation !== this.generation) return;
        this.sendUser(action.text, tabId, true);
        return;
      }
    }
  }

  private say(text: string) {
    if (this.speakReplies) this.voice.speak(speakable(text));
  }

  // ---------- server -> hub ----------

  private async fromServer(msg: ServerMessage) {
    switch (msg.type) {
      case 'status':
        if (msg.state !== 'idle' && !this.acceptTools) return;
        this.update({ agent: msg.state });
        void this.driver?.setRunning(msg.state !== 'idle');
        if (msg.state === 'idle') { this.acceptTools = false; this.driver?.stop(); this.closeConfirmations(); }
        if (msg.state === 'idle' && this.queued) {
          const text = this.queued;
          this.queued = null;
          // Already shown in the chat when it was heard.
          this.sendUser(text, this.voiceTab ?? this.driver?.tabId, true, false);
        }
        break;
      case 'assistant_text':
        this.add({ kind: 'agent', text: msg.text });
        if (!(this.queued && msg.text === 'Stopped.')) this.say(msg.text);
        break;
      case 'error':
        this.add({ kind: 'error', text: msg.message });
        this.say(`Something went wrong. ${msg.message}`);
        break;
      case 'confirm_request':
        if (!this.acceptTools) return;
        this.add({ kind: 'confirm', id: msg.id, text: msg.summary });
        this.say(`I need your OK: ${msg.summary}. Say yes or no.`);
        break;
      case 'transcript':
        if (!this.audioIds.delete(msg.id)) return;
        await this.onTranscript(msg.text, msg.error);
        break;
      case 'tool_call':
        if (!this.acceptTools) { this.send({ type: 'tool_result', id: msg.id, ok: false, error: 'Execution was stopped.' }); return; }
        if (this.toolResults.has(msg.id)) { const cached = this.toolResults.get(msg.id); if (cached) this.send(cached); return; }
        this.toolResults.set(msg.id, null);
        const source = this.ws;
        this.add({ kind: 'action', text: describe(msg.name, msg.input) });
        try {
          if (!this.driver) throw new Error('No target tab.');
          const result = await this.driver.run(msg.name as ToolName, msg.input, msg.uploadGrant);
          const response: ClientMessage = { type: 'tool_result', id: msg.id, ok: true, result };
          this.toolResults.set(msg.id, response);
          if (this.ws === source) this.send(response);
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err);
          this.add({ kind: 'action', text: `  ✗ ${error}` });
          const response: ClientMessage = { type: 'tool_result', id: msg.id, ok: false, error };
          this.toolResults.set(msg.id, response);
          if (this.ws === source) this.send(response);
        }
        break;
    }
  }

  // ---------- plumbing ----------

  private async connect() {
    if (this.connecting || (this.ws && this.ws.readyState <= WebSocket.OPEN)) return;
    this.connecting = true;
    try {
    const config = await readServerConfig();
    const invalid = checkServerConfig(config);
    if (invalid) { this.add({ kind: 'error', text: `${invalid} Fix it on the extension's Options page.` }); return; }
    const sock = new WebSocket(config.url, socketProtocols(config.token));
    let opened = false;
    this.ws = sock;
    this.toolResults.clear();
    sock.onopen = () => {
      if (this.ws !== sock) return;
      opened = true;
      this.update({ connected: true });
      clearInterval(this.ping);
      this.ping = setInterval(() => this.send({ type: 'ping' }), PING_MS);
    };
    sock.onclose = () => {
      if (this.ws !== sock) return;
      this.ws = null;
      this.driver?.stop(); this.acceptTools = false; this.queued = null; this.audioIds.clear();
      this.voice.cancelTranscripts(); this.voice.stopSpeaking(); this.closeConfirmations();
      clearInterval(this.ping);
      this.update({ connected: false, agent: 'idle' });
      // Browsers hide the handshake status, so a refused token looks like any failed connection.
      if (!opened) this.add({ kind: 'error', text: `Could not connect to ${config.url}. Check that the server is running, and its address and access token on the extension's Options page.` });
    };
    sock.onmessage = (ev) => {
      if (this.ws !== sock) return;
      try { void this.fromServer(JSON.parse(String(ev.data)) as ServerMessage).catch(error => this.add({ kind: 'error', text: error instanceof Error ? error.message : 'Server message failed.' })); }
      catch { this.add({ kind: 'error', text: 'Invalid response from the agent server.' }); }
    };
    } catch (error) { this.add({ kind: 'error', text: error instanceof Error ? error.message : 'Connection failed.' }); }
    finally { this.connecting = false; }
  }
  private closeConfirmations() {
    this.update({ entries: this.state.entries.map(e => e.kind === 'confirm' && !e.answer ? { ...e, answer: 'cancelled' } : e) });
  }

  private send(msg: ClientMessage) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    } else if (msg.type === 'audio') {
      this.voice.transcriptDone('Not connected to the agent server, so voice could not be transcribed.');
    }
  }

  private add(entry: Entry) {
    this.update({ entries: [...this.state.entries, entry].slice(-MAX_ENTRIES) });
  }

  private update(patch: Partial<HubState>) {
    this.state = { ...this.state, ...patch };
    void chrome.storage.session.set({ [STATE_KEY]: this.state });
    this.broadcast({ type: 'sync', state: this.state });
  }

  private broadcast(msg: HubToOverlay) {
    for (const port of this.ports) this.post(port, msg);
  }

  private post(port: chrome.runtime.Port, msg: HubToOverlay) {
    try {
      port.postMessage(msg);
    } catch {
      this.ports.delete(port);
    }
  }
}

async function activeTabId(): Promise<number | undefined> {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab?.id;
}

function describe(name: string, input: Record<string, unknown>) {
  const args = Object.entries(input)
    .filter(([k, v]) => k !== 'irreversible' && v !== '')
    .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
    .join(' ');
  return `→ ${name} ${args}`;
}
