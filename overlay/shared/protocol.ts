// Wire protocol between the extension overlay hub and the agent server.
// File bytes never travel over this socket; only descriptors and scoped grants do.

export interface FileDescriptor { id: string; name: string; size: number; mime: string; sha256: string }
export interface UploadGrant {
  fileId: string; sha256: string; origin: string; documentId: string; snapshotId: string; expiresAt: number;
}

/** Browser tools the agent can call. The extension executes them in the target tab. */
export type ToolName =
  | 'read_page'
  | 'navigate'
  | 'click'
  | 'type_text'
  | 'select_option'
  | 'press_key'
  | 'scroll'
  | 'upload_file'
  | 'wait';

// ---- extension -> server ----
export type ClientMessage =
  | { type: 'user_message'; text: string; files?: FileDescriptor[] }
  | { type: 'tool_result'; id: string; ok: true; result: string }
  | { type: 'tool_result'; id: string; ok: false; error: string }
  | { type: 'confirmation'; id: string; approved: boolean }
  | { type: 'stop' }
  /** Start a new conversation. */
  | { type: 'reset' }
  /** Keep-alive from the extension's service worker; ignored by the server. */
  | { type: 'ping' }
  /** One spoken utterance to transcribe. `data` is base64. */
  | { type: 'audio'; id: string; mime: string; data: string };

// ---- server -> extension ----
export type AgentState = 'idle' | 'thinking' | 'acting' | 'awaiting_confirmation';

export type ServerMessage =
  | { type: 'status'; state: AgentState }
  | { type: 'assistant_text'; text: string }
  | { type: 'tool_call'; id: string; name: ToolName; input: Record<string, unknown>; uploadGrant?: UploadGrant }
  | { type: 'confirm_request'; id: string; summary: string }
  | { type: 'error'; message: string }
  /** Result for an `audio` message: the text, or why transcription failed. */
  | { type: 'transcript'; id: string; text: string; error?: string };

/** One interactive element in a page snapshot. `ref` is valid until the next read_page. */
export interface PageElement {
  ref: string;
  role: string;
  name: string;
  type?: string;
  value?: string;
  checked?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
  href?: string;
  sensitive?: boolean;
  inViewport: boolean;
}

export interface PageSnapshot {
  documentId: string;
  snapshotId: string;
  url: string;
  title: string;
  text: string;
  elements: PageElement[];
}
