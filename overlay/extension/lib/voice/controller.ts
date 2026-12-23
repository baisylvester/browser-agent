// Background-side voice: drives the offscreen recorder, speaks replies with chrome.tts,
// and handles barge-in (talking over the agent stops its speech).
import type { CaptureMode, FromOffscreen, ToOffscreen } from './messages';

export type VoicePhase = 'off' | 'starting' | 'listening' | 'hearing' | 'transcribing' | 'speaking';

export interface VoiceState {
  handsFree: boolean;
  phase: VoicePhase;
  error?: string;
}

interface Hooks {
  onUtterance(mime: string, data: string): void;
  onState(state: VoiceState): void;
  onLevel(value: number): void;
}

const OFFSCREEN_URL = 'offscreen.html';

export class VoiceController {
  private handsFree = false;
  private capturing: CaptureMode | null = null;
  /** The microphone is open; false while the browser is still asking for permission. */
  private live = false;
  private hearing = false;
  private transcribing = 0;
  private ttsQueue = 0;
  private error: string | undefined;
  private startAfterGrant: CaptureMode | null = null;
  private creating: Promise<void> | null = null;
  private captureId: string | null = null;
  private version = 0;
  private ttsVersion = 0;

  constructor(private hooks: Hooks) {
    chrome.runtime.onMessage.addListener((msg: FromOffscreen) => {
      if (msg?.source === 'offscreen' || msg?.source === 'mic_page') this.fromOffscreen(msg);
    });
  }

  get state(): VoiceState {
    const phase: VoicePhase = this.hearing ? 'hearing'
      : this.transcribing > 0 ? 'transcribing'
      : this.ttsQueue > 0 ? 'speaking'
      : this.capturing ? (this.live ? 'listening' : 'starting')
      : 'off';
    return { handsFree: this.handsFree, phase, error: this.error };
  }

  /** Mic button: start one utterance, or send what was said so far. */
  async tap() {
    this.stopSpeaking();
    if (this.capturing === 'once') return this.toOffscreen({ target: 'offscreen', cmd: 'finish' });
    if (this.capturing === 'continuous') return; // hands-free is already listening
    await this.start('once');
  }

  async setHandsFree(on: boolean) {
    this.handsFree = on;
    if (on) {
      await this.start('continuous');
    } else {
      this.version++; this.captureId = null; this.startAfterGrant = null;
      this.stopSpeaking();
      const wasCapturing = Boolean(this.capturing);
      this.capturing = null;
      this.hearing = false;
      this.transcribing = 0;
      if (wasCapturing) await this.toOffscreen({ target: 'offscreen', cmd: 'stop' });
    }
    this.changed();
  }

  speak(text: string) {
    if (!text) return;
    this.ttsQueue++;
    const version = this.ttsVersion;
    let finished = false;
    this.changed();
    chrome.tts.speak(text, {
      enqueue: true,
      rate: 1.05,
      onEvent: (e) => {
        if (version !== this.ttsVersion || finished) return;
        if (e.type === 'end' || e.type === 'interrupted' || e.type === 'cancelled' || e.type === 'error') {
          finished = true;
          this.ttsQueue = Math.max(0, this.ttsQueue - 1);
          this.changed();
        }
      },
    });
  }

  stopSpeaking() {
    this.ttsVersion++;
    if (this.ttsQueue === 0) return;
    chrome.tts.stop();
    this.ttsQueue = 0;
    this.changed();
  }

  /** The hub got a transcript (or a failure) for an utterance. */
  transcriptDone(error?: string) {
    this.transcribing = Math.max(0, this.transcribing - 1);
    if (error) this.error = error;
    this.changed();
  }
  cancelTranscripts() { this.transcribing = 0; this.changed(); }

  // ---------- offscreen ----------

  private async start(mode: CaptureMode) {
    const version = ++this.version;
    const captureId = crypto.randomUUID(); this.captureId = captureId;
    this.error = undefined;
    this.capturing = mode;
    this.live = false;
    this.changed();
    await this.ensureOffscreen();
    if (version !== this.version || this.captureId !== captureId) return;
    await this.toOffscreen({ target: 'offscreen', cmd: 'start', mode, captureId });
    if (version === this.version && this.captureId === captureId) {
      await this.toOffscreen({ target: 'offscreen', cmd: 'tts', speaking: this.ttsQueue > 0 });
    }
  }

  private fromOffscreen(msg: FromOffscreen) {
    if (msg.source === 'offscreen' && (msg.captureId !== this.captureId || !this.capturing)) return;
    switch (msg.event) {
      case 'listening':
        this.live = true;
        break;
      case 'speech_start':
        this.hearing = true;
        this.stopSpeaking(); // barge-in
        break;
      case 'utterance':
        this.hearing = false;
        this.transcribing++;
        this.hooks.onUtterance(msg.mime, msg.data);
        break;
      case 'level':
        this.hooks.onLevel(msg.value);
        return;
      case 'stopped':
        this.hearing = false;
        this.capturing = null;
        if (msg.reason === 'no_speech') this.error = "I didn't hear anything.";
        // Hands-free keeps listening unless it was switched off.
        if (this.handsFree && msg.reason !== 'stopped') void this.start('continuous');
        break;
      case 'error':
        this.capturing = null;
        this.hearing = false;
        if (msg.name === 'NotAllowedError') {
          this.startAfterGrant = this.handsFree ? 'continuous' : 'once';
          this.error = 'Allow the microphone in the tab that just opened.';
          void chrome.tabs.create({ url: chrome.runtime.getURL('/mic.html') });
        } else {
          // Hands-free stays on, showing the error, until the user turns it off.
          this.startAfterGrant = this.handsFree ? 'continuous' : null;
          this.error = msg.name === 'NotFoundError' ? 'No microphone found.' : `Microphone error: ${msg.message || msg.name}`;
        }
        break;
      case 'granted':
        if (this.startAfterGrant) void this.start(this.startAfterGrant);
        this.startAfterGrant = null;
        break;
    }
    this.changed();
  }

  private async ensureOffscreen() {
    const existing = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT] });
    if (existing.length) return;
    this.creating ??= chrome.offscreen
      .createDocument({ url: OFFSCREEN_URL, reasons: [chrome.offscreen.Reason.USER_MEDIA], justification: 'Hear voice commands for Browser Agent' })
      .finally(() => { this.creating = null; });
    await this.creating;
  }

  private toOffscreen(msg: ToOffscreen) {
    return chrome.runtime.sendMessage(msg).catch(() => {});
  }

  private lastSpeaking = false;

  private changed() {
    const speaking = this.ttsQueue > 0;
    if (speaking !== this.lastSpeaking) {
      this.lastSpeaking = speaking;
      if (this.capturing) void this.toOffscreen({ target: 'offscreen', cmd: 'tts', speaking });
    }
    this.hooks.onState(this.state);
  }
}
