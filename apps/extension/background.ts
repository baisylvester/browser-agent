import {
  CommandSchema,
  type Task,
  type Snapshot,
  type Command,
  type CommandResult,
  type AgentFile,
} from '../../packages/contracts.js';
import { actionPolicy, fingerprint } from '../../packages/policy.js';
import { checkCommand, type ControlState } from '../../packages/controller.js';
import { SERVER_PORT } from './config.js';
import { captureScreen } from './vision.js';

const SERVER = `ws://127.0.0.1:${SERVER_PORT}/device`;
const ports = new Set<chrome.runtime.Port>();
let socket: WebSocket | undefined;
let ready = false;
let syncing = false;
let intentVersion = 0;
let task: Task | undefined;
let boundTabId: number | undefined;
let armed = false;
let busy = false;
let visionEnabled = false;
let error = '';
let deviceId = '';
/** Last event-stream seq processed; sent on connect so the backend replays only what was missed. */
let eventCursor: number | undefined;
/** Requests a repeat of which must not act twice carry an idempotency key (R2). */
const KEYED_METHODS = new Set(['create', 'control', 'authorize', 'message']);
let control: ControlState = { version: 0, owner: 'NONE' };
const awaiting = new Map<
  string,
  { resolve(value: Task): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }
>();
const files = new Map<string, AgentFile & { base64: string }>();
const browserSession = chrome.storage.session.get('browserSessionId').then(async (saved) => {
  const id =
    typeof saved.browserSessionId === 'string' ? saved.browserSessionId : crypto.randomUUID();
  await chrome.storage.session.set({ browserSessionId: id });
  return id;
});

void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
function state() {
  return {
    connected: ready && !syncing,
    task,
    boundTabId,
    visionEnabled,
    error,
    control,
    files: Array.from(files.values()).map(({ base64: _bytes, ...file }) => file),
  };
}
function publish() {
  for (const port of ports) {
    try {
      port.postMessage({ type: 'state', state: state() });
    } catch {}
  }
}
async function rpc(
  method: string,
  payload: Record<string, unknown>,
  idempotencyKey: string = crypto.randomUUID(),
): Promise<Task> {
  if (!ready || socket?.readyState !== WebSocket.OPEN)
    throw new Error('Connect to the local backend first.');
  const id = crypto.randomUUID();
  if (KEYED_METHODS.has(method)) payload = { ...payload, idempotencyKey };
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      awaiting.delete(id);
      reject(new Error('Backend request timed out.'));
    }, 10000);
    awaiting.set(id, { resolve, reject, timer });
    socket!.send(JSON.stringify({ type: 'rpc', id, method, payload }));
  });
}
function acceptTask(next: Task) {
  if (task?.id === next.id && next.version < task.version) return;
  if (task?.id !== next.id)
    control = { version: next.version, owner: 'NONE', taskId: next.id, tabId: next.snapshot.tabId };
  task = next;
  boundTabId = next.snapshot.tabId;
  control.version = Math.max(control.version, next.version);
  control.owner =
    armed && next.status === 'RUNNING' && next.version === control.version ? 'AGENT' : 'NONE';
  void chrome.storage.local.set({ lastTaskId: next.id });
  publish();
}
async function revoke() {
  intentVersion++;
  armed = false;
  control.owner = 'USER';
  control.version++;
  if (boundTabId !== undefined)
    void chrome.tabs.sendMessage(boundTabId, { type: 'revoke' }).catch(() => {});
  publish();
}
async function stop(operation: 'pause' | 'cancel' | 'takeover' = 'pause') {
  await revoke();
  if (task && !['COMPLETED', 'CANCELLED', 'FAILED'].includes(task.status)) {
    const taskId = task.id;
    // A cancel that may be resent after a reconnect keeps one key, so the resend cannot act twice.
    const key = crypto.randomUUID();
    if (operation === 'cancel') {
      await chrome.storage.local.set({
        pendingCancellation: { taskId, version: control.version, key },
      });
      task = { ...task, status: 'CANCELLED', reason: 'USER_CONTROL', version: control.version };
      delete task.pending;
      publish();
    }
    if (ready) {
      acceptTask(await rpc('control', { taskId, operation, version: control.version }, key));
      if (operation === 'cancel') await chrome.storage.local.remove('pendingCancellation');
    } else {
      task = {
        ...task,
        status: operation === 'cancel' ? 'CANCELLED' : 'PAUSED',
        reason: 'CLIENT_OFFLINE',
        version: control.version,
      };
      publish();
    }
  }
}
function requireCurrentIntent(version: number) {
  if (version !== intentVersion) throw new Error('Request cancelled by Stop or takeover.');
  if (!ready || syncing) throw new Error('Wait for the backend connection to finish restoring.');
}
async function restoreConnection(ws: WebSocket) {
  const saved = await chrome.storage.local.get(['lastTaskId', 'pendingCancellation']);
  if (socket !== ws || !ready) return;
  const pending = saved.pendingCancellation as
    { taskId: string; version: number; key?: string } | undefined;
  if (pending) {
    try {
      const remote = await rpc('get', { taskId: pending.taskId });
      if (!['COMPLETED', 'CANCELLED', 'FAILED'].includes(remote.status)) {
        const version = Math.max(control.version, pending.version);
        // Same request as the original only if the version is unchanged; otherwise a new key.
        await rpc(
          'control',
          { taskId: pending.taskId, operation: 'cancel', version },
          version === pending.version && pending.key ? pending.key : crypto.randomUUID(),
        );
      }
    } catch (failure) {
      if (!(failure instanceof Error) || failure.message !== 'Task not found.') throw failure;
    }
    if (socket !== ws || !ready) return;
    await chrome.storage.local.remove('pendingCancellation');
  }
  if (typeof saved.lastTaskId === 'string') {
    try {
      const restored = await rpc('get', { taskId: saved.lastTaskId });
      if (socket === ws && ready && (!task || task.id === restored.id)) acceptTask(restored);
    } catch (failure) {
      if (!(failure instanceof Error) || failure.message !== 'Task not found.') throw failure;
    }
  }
}
async function observeDom(tabId = boundTabId): Promise<Snapshot> {
  if (tabId === undefined) throw new Error('Choose and bind a website tab.');
  const browserSessionId = await browserSession;
  try {
    const response = await chrome.tabs.sendMessage(
      tabId,
      { type: 'observe', tabId, browserSessionId },
      { frameId: 0 },
    );
    if (response?.ok) return response.snapshot;
  } catch {
    /* First injection or a navigated document. */
  }
  await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
  const response = await chrome.tabs.sendMessage(
    tabId,
    { type: 'observe', tabId, browserSessionId },
    { frameId: 0 },
  );
  if (!response?.ok)
    throw new Error(
      response?.error ?? 'Cannot inspect this website. Grant website access and try again.',
    );
  return response.snapshot;
}
async function observe(tabId = boundTabId, withVision = true): Promise<Snapshot> {
  const intent = intentVersion;
  const snapshot = await observeDom(tabId);
  if (!visionEnabled || !withVision) return snapshot;
  return captureScreen(
    snapshot,
    () => observeDom(tabId),
    () => visionEnabled && ports.size > 0 && intent === intentVersion,
  );
}
async function connect(token: string) {
  if (token.length < 24) throw new Error('Enter the local backend token (at least 24 characters).');
  await revoke();
  socket?.close();
  ready = false;
  syncing = false;
  error = '';
  const saved = await chrome.storage.local.get(['deviceId', 'eventCursor']);
  deviceId = typeof saved.deviceId === 'string' ? saved.deviceId : crypto.randomUUID();
  const storedCursor = saved.eventCursor;
  eventCursor =
    typeof storedCursor === 'number' && Number.isSafeInteger(storedCursor) && storedCursor >= 0
      ? storedCursor
      : undefined;
  await chrome.storage.local.set({ deviceId, token });
  const ws = new WebSocket(SERVER);
  socket = ws;
  ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', token, deviceId, cursor: eventCursor }));
  ws.onmessage = (event) => {
    if (socket !== ws) return;
    try {
      const message = JSON.parse(event.data);
      if (message.type === 'ready') {
        // The backend may move the cursor (for example to its head after a database change).
        if (Number.isSafeInteger(message.cursor)) {
          eventCursor = message.cursor;
          void chrome.storage.local.set({ eventCursor });
        }
        ready = true;
        syncing = true;
        error = '';
        publish();
        void restoreConnection(ws)
          .then(() => {
            if (socket !== ws || !ready) return;
            syncing = false;
            publish();
          })
          .catch((failure) => {
            if (socket !== ws) return;
            error = failure instanceof Error ? failure.message : 'Task restoration failed.';
            ws.close();
            publish();
          });
      } else if (message.type === 'task') acceptTask(message.task);
      else if (message.type === 'event') {
        // Exactly once per seq: replays after a reconnect skip what was already processed.
        if (Number.isSafeInteger(message.seq) && message.seq > (eventCursor ?? -1)) {
          eventCursor = message.seq;
          void chrome.storage.local.set({ eventCursor });
        }
      } else if (message.type === 'command')
        void execute(CommandSchema.parse(message.command)).catch((failure) => {
          error = failure instanceof Error ? failure.message : 'Execution failed.';
          busy = false;
          void stop('pause').catch(() => {});
          publish();
        });
      else if (message.type === 'rpc' || message.type === 'error') {
        const entry = awaiting.get(message.id);
        if (entry) {
          clearTimeout(entry.timer);
          awaiting.delete(message.id);
          message.type === 'error'
            ? entry.reject(new Error(message.error))
            : entry.resolve(message.task);
        } else if (message.type === 'error') {
          error = message.error;
          publish();
        }
      }
    } catch (failure) {
      error = failure instanceof Error ? failure.message : 'Invalid server response.';
      publish();
    }
  };
  ws.onclose = () => {
    if (socket !== ws) return;
    ready = false;
    syncing = false;
    void revoke();
    if (task && !['COMPLETED', 'CANCELLED', 'FAILED'].includes(task.status)) {
      task = { ...task, status: 'PAUSED', reason: 'CLIENT_OFFLINE', version: control.version };
      delete task.pending;
      if (task.command)
        task.lastResult = {
          commandId: task.command.id,
          status: 'UNKNOWN',
          detail: 'Connection lost. Inspect the website before resuming.',
        };
    }
    for (const entry of awaiting.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('Backend disconnected.'));
    }
    awaiting.clear();
    error =
      'Disconnected. Browser actions are paused. Reconnect and inspect the page before resuming.';
    publish();
  };
  ws.onerror = () => {
    if (socket !== ws) return;
    error = `Cannot connect to the backend at 127.0.0.1:${SERVER_PORT}. Run npm start.`;
    publish();
  };
}
async function execute(command: Command) {
  if (busy) {
    if (ready)
      void rpc('result', {
        taskId: command.taskId,
        commandId: command.id,
        status: 'REJECTED',
        detail: 'Another browser action is in flight.',
      }).catch(() => {});
    return;
  }
  busy = true;
  const journal = ((await chrome.storage.local.get('journal')).journal ?? {}) as Record<
    string,
    { acceptedAt?: number; authorizationId?: string; result?: CommandResult }
  >;
  if (journal[command.id]) {
    const result: CommandResult = journal[command.id].result ?? {
      commandId: command.id,
      status: 'UNKNOWN',
      detail: 'This command was previously accepted. It will not be executed twice.',
    };
    if (ready) void rpc('result', { taskId: command.taskId, ...result }).catch(() => {});
    busy = false;
    return;
  }
  let result: CommandResult;
  let accepted = false;
  try {
    if (!ports.size || !ready || !task || !armed)
      throw new Error('The panel is closed or execution is not armed.');
    const snapshot = await observe(command.tabId, false);
    const rejection = checkCommand(command, control, snapshot);
    if (rejection) throw new Error(rejection);
    const policy = actionPolicy(task.mode, snapshot, command.action);
    if (policy === 'deny') throw new Error('Action is not allowed in this mode.');
    if (policy === 'confirm') {
      if (
        !command.authorization ||
        command.authorization.expiresAt <= Date.now() ||
        command.authorization.fingerprint !== (await fingerprint(task, snapshot, command.action))
      )
        throw new Error('Action authorization is absent, expired, or invalid.');
      if (
        Object.values(journal).some((entry) => entry.authorizationId === command.authorization?.id)
      )
        throw new Error('This single-use authorization was already consumed.');
    }
    const recheck = checkCommand(command, control, snapshot);
    if (recheck) throw new Error(recheck);
    journal[command.id] = { acceptedAt: Date.now(), authorizationId: command.authorization?.id };
    await chrome.storage.local.set({ journal });
    accepted = true;
    // Recheck after asynchronous storage/authorization work, immediately before dispatch.
    const finalCheck = checkCommand(command, control, snapshot);
    if (finalCheck) throw new Error(finalCheck);
    let after: Snapshot;
    if (command.action.tool === 'navigate') {
      const navigation = new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          chrome.tabs.onUpdated.removeListener(listener);
          reject(new Error('Navigation is still pending.'));
        }, 12000);
        const listener = (id: number, change: chrome.tabs.OnUpdatedInfo) => {
          if (id === command.tabId && change.status === 'complete') {
            clearTimeout(timeout);
            chrome.tabs.onUpdated.removeListener(listener);
            resolve();
          }
        };
        chrome.tabs.onUpdated.addListener(listener);
      });
      await chrome.tabs.update(command.tabId, { url: command.action.url });
      await navigation;
      after = await observe(command.tabId);
    } else {
      const file = command.action.tool === 'upload' ? files.get(command.action.fileRef) : undefined;
      if (command.action.tool === 'upload' && !file)
        throw new Error(
          'File bytes are no longer available. Cancel and reattach the file in a new task.',
        );
      let response;
      try {
        response = await chrome.tabs.sendMessage(
          command.tabId,
          { type: 'execute', command, file },
          { frameId: 0 },
        );
      } catch (transportError) {
        // A normal link or form navigation destroys the content script's response channel.
        // Reconcile by observing a genuinely new document; never repeat the click.
        if (command.action.tool !== 'click') throw transportError;
        const started = Date.now();
        while (Date.now() - started < 5000 && armed && control.version === command.controlVersion) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          try {
            const tab = await chrome.tabs.get(command.tabId);
            if (tab.status !== 'complete') continue;
            const next = await observe(command.tabId);
            if (next.documentId !== snapshot.documentId) {
              response = { ok: true, snapshot: next };
              break;
            }
          } catch {
            /* Wait for the destination document to become observable. */
          }
        }
        if (!response) throw transportError;
      }
      if (!response?.ok) throw new Error(response?.error ?? 'Website execution failed.');
      after = visionEnabled ? await observe(command.tabId) : response.snapshot;
    }
    result = {
      commandId: command.id,
      status: 'SUCCEEDED',
      detail:
        'Browser action executed; the resulting observation is available for outcome verification.',
      snapshot: after,
    };
  } catch (failure) {
    result = {
      commandId: command.id,
      status: accepted ? 'UNKNOWN' : 'REJECTED',
      detail: failure instanceof Error ? failure.message : 'Browser execution failed.',
    };
    armed = false;
    control.owner = 'NONE';
  } finally {
    busy = false;
  }
  // The durable backend has the image; avoid filling Chrome's local storage quota with pixels.
  const journalResult = structuredClone(result);
  if (journalResult.snapshot) delete journalResult.snapshot.screenshot;
  journal[command.id] = { ...journal[command.id], result: journalResult };
  const entries = Object.entries(journal).slice(-40);
  await chrome.storage.local.set({ journal: Object.fromEntries(entries) });
  try {
    acceptTask(await rpc('result', { taskId: command.taskId, ...result }));
  } catch (failure) {
    error = failure instanceof Error ? failure.message : 'Result delivery failed.';
    publish();
  }
}

async function handle(message: any) {
  switch (message.type) {
    case 'vision':
      await stop('pause');
      visionEnabled = Boolean(message.enabled);
      publish();
      break;
    case 'connect':
      await connect(String(message.token));
      break;
    case 'bind':
      if (task && !['COMPLETED', 'CANCELLED', 'FAILED'].includes(task.status))
        throw new Error('Cancel the current task before binding another tab.');
      await observe(message.tabId, false);
      boundTabId = message.tabId;
      publish();
      break;
    case 'create': {
      if (!ready || syncing) throw new Error('Connect to the backend first.');
      const intent = intentVersion;
      const snapshot = await observe();
      requireCurrentIntent(intent);
      if (!snapshot) throw new Error('No website is bound.');
      armed = true;
      control = { version: 0, owner: 'AGENT', tabId: snapshot.tabId };
      acceptTask(
        await rpc('create', {
          goal: message.goal,
          mode: message.mode,
          modality: message.modality ?? 'chat',
          snapshot,
          files: Array.from(files.values()).map(({ base64: _bytes, ...file }) => file),
        }),
      );
      break;
    }
    case 'message': {
      if (!task) throw new Error('Start a task first.');
      const intent = intentVersion;
      const snapshot = await observe();
      requireCurrentIntent(intent);
      armed = true;
      acceptTask(
        await rpc('message', {
          taskId: task.id,
          text: message.text,
          modality: message.modality ?? 'chat',
          snapshot,
        }),
      );
      break;
    }
    case 'control':
      if (message.operation === 'resume') {
        if (!task) throw new Error('No task to resume.');
        const intent = intentVersion;
        const snapshot = await observe();
        requireCurrentIntent(intent);
        armed = true;
        acceptTask(
          await rpc('control', {
            taskId: task.id,
            operation: 'resume',
            version: control.version + 1,
            snapshot,
          }),
        );
      } else await stop(message.operation);
      break;
    case 'authorize': {
      if (!task?.pending) throw new Error('There is no pending action.');
      const intent = intentVersion;
      const snapshot = await observe();
      requireCurrentIntent(intent);
      armed = Boolean(message.approved);
      acceptTask(
        await rpc('authorize', {
          taskId: task.id,
          approved: message.approved,
          fingerprint: task.pending.fingerprint,
          snapshot,
        }),
      );
      break;
    }
    case 'file': {
      if (task && !['COMPLETED', 'CANCELLED', 'FAILED'].includes(task.status))
        throw new Error(
          'Files are fixed when a task starts. Cancel the task before changing files.',
        );
      if (files.size >= 10) throw new Error('Limit: 10 files.');
      const file = message.file as AgentFile & { base64: string };
      if (file.size > 5 * 1024 * 1024 || file.base64.length > 7 * 1024 * 1024)
        throw new Error('Limit: 5 MB per file.');
      files.set(file.ref, file);
      publish();
      break;
    }
    case 'remove-file':
      if (task && !['COMPLETED', 'CANCELLED', 'FAILED'].includes(task.status))
        throw new Error('Cancel the task before changing files.');
      files.delete(message.ref);
      publish();
      break;
    case 'refresh':
      publish();
      break;
    default:
      throw new Error('Unknown panel command.');
  }
}
chrome.runtime.onConnect.addListener((port) => {
  if (
    port.name !== 'panel' ||
    port.sender?.id !== chrome.runtime.id ||
    !port.sender.url?.startsWith(chrome.runtime.getURL('sidepanel.html'))
  )
    return;
  ports.add(port);
  port.postMessage({ type: 'state', state: state() });
  port.onMessage.addListener((message) => {
    error = '';
    void handle(message).catch((failure) => {
      error = failure instanceof Error ? failure.message : 'Request failed.';
      publish();
    });
  });
  port.onDisconnect.addListener(() => {
    ports.delete(port);
    if (!ports.size) {
      visionEnabled = false;
      void stop('pause').catch(() => {});
    }
  });
});
chrome.commands.onCommand.addListener((command) => {
  if (command === 'stop-agent') void stop('pause').catch(() => {});
});
chrome.runtime.onMessage.addListener((message, sender) => {
  if (
    message.type === 'manual-input' &&
    sender.id === chrome.runtime.id &&
    sender.tab?.id === boundTabId &&
    sender.frameId === 0
  )
    void stop('takeover').catch(() => {});
});
chrome.tabs.onActivated.addListener((info) => {
  if (armed && boundTabId !== undefined && info.tabId !== boundTabId)
    void stop('pause').catch(() => {});
});
// Heartbeats support an active connection, but are not a durability mechanism.
setInterval(() => {
  if (ready && task && ports.size)
    void rpc('get', { taskId: task.id })
      .then(acceptTask)
      .catch(() => {});
}, 20000);
