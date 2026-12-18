import { z } from 'zod';

/**
 * Wire and persistence format version. Version 1 is the MVP shape; version 2 adds the optional
 * frame, viewport, capability and lease fields below. New fields stay optional so a version-1
 * snapshot or command still validates. Consumers must reject versions newer than they support.
 */
export const SchemaVersion = 2 as const;
export const TOP_FRAME = 0;
export const MAX_SCREENSHOT_LENGTH = 1_000_000;
export const ScreenshotSchema = z.object({
  dataUrl: z
    .string()
    .max(MAX_SCREENSHOT_LENGTH)
    .regex(/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/),
  width: z.number().int().positive().max(1600),
  height: z.number().int().positive().max(1600),
  capturedAt: z.number().nonnegative(),
});
export const CapabilitySchema = z.enum(['dom', 'cdp', 'vision', 'shadow']);

export const ModeSchema = z.enum(['guide', 'assist', 'delegate']);
export const StatusSchema = z.enum([
  'RUNNING',
  'WAITING_FOR_USER',
  'PAUSED',
  'COMPLETED',
  'CANCELLED',
  'FAILED',
]);
export const ElementSchema = z.object({
  ref: z.string(),
  tag: z.string(),
  role: z.string(),
  label: z.string().max(300),
  type: z.string(),
  value: z.string().max(1000).optional(),
  options: z.array(z.string()).optional(),
  effect: z.enum(['read', 'write', 'external']),
  href: z.string().optional(),
  formAction: z.string().optional(),
  /** Frame that owns the element; absent means the top document. */
  frameId: z.number().int().nonnegative().optional(),
  boundingBox: z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() }).optional(),
});
export const SnapshotSchema = z.object({
  id: z.string(),
  documentId: z.string(),
  browserSessionId: z.string(),
  tabId: z.number().int(),
  url: z.string(),
  title: z.string().max(500),
  text: z.string().max(16000),
  elements: z.array(ElementSchema).max(150),
  observedAt: z.number(),
  warnings: z.array(z.string()).optional(),
  /** Frame this observation describes; absent means the top document. */
  frameId: z.number().int().nonnegative().optional(),
  viewport: z
    .object({
      w: z.number().nonnegative(),
      h: z.number().nonnegative(),
      dpr: z.number().positive(),
    })
    .optional(),
  /** Observation and execution methods available for this page; absent means ['dom']. */
  capabilities: z.array(CapabilitySchema).max(4).optional(),
  /** Artifact id of a screenshot, only when permitted and useful. */
  screenshotRef: z.string().max(200).optional(),
  /** Opt-in visible viewport image, stored with the task and sent to the model. */
  screenshot: ScreenshotSchema.optional(),
});
export const FileSchema = z.object({
  ref: z.string(),
  name: z.string().max(255),
  size: z
    .number()
    .int()
    .min(0)
    .max(5 * 1024 * 1024),
  type: z.string(),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
});
const target = { ref: z.string() };
export const ActionSchema = z.discriminatedUnion('tool', [
  z.object({ tool: z.literal('highlight'), ...target }),
  z.object({ tool: z.literal('click'), ...target }),
  z.object({ tool: z.literal('fill'), ...target, value: z.string().max(5000) }),
  z.object({ tool: z.literal('select'), ...target, value: z.string().max(1000) }),
  z.object({ tool: z.literal('upload'), ...target, fileRef: z.string() }),
  z.object({ tool: z.literal('navigate'), url: z.string().max(2000) }),
  z.object({ tool: z.literal('scroll'), direction: z.enum(['up', 'down']) }),
]);
export const DecisionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('action'), message: z.string().max(3000), action: ActionSchema }),
  z.object({
    kind: z.literal('answer'),
    message: z.string().max(6000),
    complete: z.boolean(),
    evidence: z.string().max(1000),
  }),
  z.object({ kind: z.literal('question'), message: z.string().max(3000) }),
]);
export const CommandSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  browserSessionId: z.string(),
  tabId: z.number().int(),
  snapshotId: z.string(),
  documentId: z.string(),
  controlVersion: z.number().int(),
  expiresAt: z.number(),
  action: ActionSchema,
  authorization: z
    .object({ id: z.string(), fingerprint: z.string(), expiresAt: z.number() })
    .optional(),
  /** Absent means a version-1 (MVP) command. */
  schemaVersion: z.number().int().positive().optional(),
  /** Frame the command targets; absent means the top document. */
  frameId: z.number().int().nonnegative().optional(),
  /** Worker lease the command was issued under (R2); absent for the in-process runtime. */
  leaseId: z.string().max(200).optional(),
});
export const ResultSchema = z.object({
  commandId: z.string(),
  status: z.enum(['SUCCEEDED', 'FAILED', 'REJECTED', 'UNKNOWN']),
  detail: z.string().max(2000),
  snapshot: SnapshotSchema.optional(),
});
export const CreateTaskSchema = z.object({
  goal: z.string().min(1).max(6000),
  mode: ModeSchema,
  snapshot: SnapshotSchema,
  modality: z.enum(['chat', 'voice']).default('chat'),
  files: z.array(FileSchema).max(10).default([]),
});
export const ControlSchema = z.object({
  operation: z.enum(['pause', 'cancel', 'takeover', 'resume']),
  version: z.number().int().nonnegative(),
  snapshot: SnapshotSchema.optional(),
});
/**
 * Optional on create, control, authorize and message (R2): a repeat of a request with the same
 * key returns the task instead of acting again; reusing a key for another request is refused.
 */
export const IdempotencyKeySchema = z.string().regex(/^[A-Za-z0-9_.:-]{8,128}$/);
export const ClientMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('auth'),
    token: z.string(),
    deviceId: z.string().min(1).max(128),
    /** Last event-stream seq the client processed; the server replays everything after it. */
    cursor: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal('rpc'),
    id: z.string(),
    method: z.enum(['create', 'get', 'message', 'control', 'authorize', 'result']),
    payload: z.unknown(),
  }),
]);
export type Mode = z.infer<typeof ModeSchema>;
export type Snapshot = z.infer<typeof SnapshotSchema>;
export type PageElement = z.infer<typeof ElementSchema>;
export type AgentFile = z.infer<typeof FileSchema>;
export type Action = z.infer<typeof ActionSchema>;
export type Decision = z.infer<typeof DecisionSchema>;
export type Command = z.infer<typeof CommandSchema>;
export type CommandResult = z.infer<typeof ResultSchema>;
export type Message = {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  modality: 'chat' | 'voice';
  at: number;
};
export type Pending = {
  id: string;
  action: Action;
  message: string;
  fingerprint: string;
  expiresAt: number;
};
export type Task = {
  /** Persistence format version of this record; stamped by the store on every commit. */
  schemaVersion?: number;
  /** Store-managed commit counter used for optimistic concurrency. Absent before first commit. */
  revision?: number;
  id: string;
  deviceId: string;
  goal: string;
  mode: Mode;
  status: z.infer<typeof StatusSchema>;
  reason: string;
  version: number;
  createdAt: number;
  updatedAt: number;
  origin: string;
  snapshot: Snapshot;
  files: AgentFile[];
  messages: Message[];
  steps: number;
  pending?: Pending;
  command?: Command;
  lastResult?: CommandResult;
};
export type TaskEvent = { id: number; taskId: string; type: string; at: number; payload: unknown };

export function assertPublicWebUrl(value: string): URL {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new Error('Only HTTP(S) website URLs without credentials are supported.');
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.includes(':') ||
    /^\d+(\.\d+){3}$/.test(host)
  ) {
    throw new Error(
      'Navigation to local addresses is blocked. Open the local test website manually.',
    );
  }
  return url;
}
