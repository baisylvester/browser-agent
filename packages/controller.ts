import { SchemaVersion, TOP_FRAME, type Command, type Snapshot } from './contracts.js';

export type ControlState = {
  version: number;
  owner: 'AGENT' | 'USER' | 'NONE';
  taskId?: string;
  tabId?: number;
};
export function checkCommand(
  command: Command,
  control: ControlState,
  snapshot: Snapshot,
  now = Date.now(),
): string | undefined {
  if (control.owner !== 'AGENT') return 'User owns control or execution is paused.';
  if ((command.schemaVersion ?? 1) > SchemaVersion)
    return 'Command uses a newer protocol version. Update the extension.';
  // Never fall back to the top document when the target frame is not the observed one.
  if ((command.frameId ?? TOP_FRAME) !== (snapshot.frameId ?? TOP_FRAME))
    return 'Target frame is unavailable.';
  if (
    command.taskId !== control.taskId ||
    command.tabId !== control.tabId ||
    command.tabId !== snapshot.tabId
  )
    return 'Task or tab binding does not match.';
  if (command.controlVersion !== control.version) return 'Control version is stale.';
  if (command.browserSessionId !== snapshot.browserSessionId) return 'Browser session is stale.';
  if (command.expiresAt <= now) return 'Command expired.';
  if (command.documentId !== snapshot.documentId || command.snapshotId !== snapshot.id)
    return 'Page observation is stale.';
  return undefined;
}
