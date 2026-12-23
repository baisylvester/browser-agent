// Messages inside the extension: overlay <-> background hub, and hub/panel -> page runtime.
import type { AgentState, FileDescriptor } from '../../shared/protocol';
import type { VoiceState } from './voice/controller';

// ---- page runtime (content script) ----
export type PageOp = 'ping' | 'snapshot' | 'click' | 'type_text' | 'select_option' | 'press_key' | 'scroll' | 'set_running' | 'upload_file' | 'revoke';
export interface PageRequest { target: 'page'; op: PageOp; args: Record<string, any> }
export type PageResponse = { ok: true; result: unknown } | { ok: false; error: string };

// ---- chat transcript, owned by the background hub ----
export type Entry =
  | { kind: 'user'; text: string; voice?: boolean }
  | { kind: 'agent' | 'action' | 'error'; text: string }
  | { kind: 'confirm'; id: string; text: string; answer?: 'approved' | 'rejected' | 'cancelled' };

export interface HubState {
  entries: Entry[];
  agent: AgentState;
  connected: boolean;
  voice: VoiceState;
  files: FileDescriptor[];
}

export type OverlayToHub =
  | { type: 'file_add'; file: FileDescriptor; data: string }
  | { type: 'file_remove'; id: string }
  | { type: 'user_message'; text: string }
  | { type: 'confirmation'; id: string; approved: boolean }
  | { type: 'stop' }
  | { type: 'reset' }
  | { type: 'reconnect' }
  /** Mic button: talk once, or tap again to send. */
  | { type: 'voice_tap' }
  | { type: 'voice_handsfree'; on: boolean };

export type HubToOverlay =
  | { type: 'sync'; state: HubState }
  /** Mic input level 0..1, about 10 times a second while listening. */
  | { type: 'level'; value: number };

export const OVERLAY_PORT = 'overlay';
/** chrome.runtime.id in the in-page build (extension/embed). */
export const EMBED_ID = 'browser-agent-embed';

// ---- overlay look, shared by every tab through chrome.storage.local ----
export interface OverlayPrefs {
  visible: boolean;
  collapsed: boolean;
  /** Panel position; null = default bottom-right corner. */
  left: number | null;
  top: number | null;
}
export const PREFS_KEY = 'overlayPrefs';
export const DEFAULT_PREFS: OverlayPrefs = { visible: false, collapsed: false, left: null, top: null };

export async function readPrefs(): Promise<OverlayPrefs> {
  const got = await chrome.storage.local.get(PREFS_KEY);
  return { ...DEFAULT_PREFS, ...(got[PREFS_KEY] as Partial<OverlayPrefs> | undefined) };
}

export async function writePrefs(patch: Partial<OverlayPrefs>) {
  await chrome.storage.local.set({ [PREFS_KEY]: { ...(await readPrefs()), ...patch } });
}
