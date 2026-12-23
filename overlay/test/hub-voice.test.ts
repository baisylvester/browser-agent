import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AgentHub } from '../extension/lib/hub';
import { VoiceController } from '../extension/lib/voice/controller';
import { Event, page, selectedFile, until } from './helpers';

class Socket {
  static OPEN = 1; static instances: Socket[] = [];
  readyState = 0; sent: any[] = [];
  onopen?: () => void; onclose?: () => void; onmessage?: (event: { data: string }) => void;
  constructor(_url: string) { Socket.instances.push(this); }
  open() { this.readyState = 1; this.onopen?.(); }
  send(data: string) { this.sent.push(JSON.parse(data)); }
  receive(message: unknown) { this.onmessage?.({ data: JSON.stringify(message) }); }
  close() { if (this.readyState === 3) return; this.readyState = 3; this.onclose?.(); }
}
function chromeApi() {
  const store: Record<string, unknown> = {}; const pageCalls: any[] = []; const runtimeCalls: any[] = []; const speech: any[] = [];
  const local = { async get(keys: string | string[]) { return Object.fromEntries([keys].flat().map(key => [key, store[key]])); }, async set(values: Record<string, unknown>) { Object.assign(store, values); } };
  const chrome = {
    runtime: { id: 'extension', getURL: (path: string) => `chrome-extension://extension/${path}`, onMessage: new Event(), ContextType: { OFFSCREEN_DOCUMENT: 'OFFSCREEN_DOCUMENT' },
      async getContexts(_query: unknown): Promise<unknown[]> { return [{}]; },
      async sendMessage(msg: any) { runtimeCalls.push(msg); },
    },
    storage: { local, session: local },
    tabs: { onUpdated: new Event(), async sendMessage(_id: number, msg: any) { pageCalls.push(msg); return { ok: true, result: msg.op === 'snapshot' ? page : 'ok' }; }, async query() { return [{ id: 12 }]; }, async get() { return { status: 'complete' }; }, async create() {} },
    offscreen: { Reason: { USER_MEDIA: 'USER_MEDIA' }, async createDocument() {} },
    tts: { speak(_text: string, options: any) { speech.push(options); }, stop() {} },
    scripting: { async executeScript() {} },
  };
  (globalThis as any).chrome = chrome; (globalThis as any).WebSocket = Socket; Socket.instances = [];
  return { chrome, store, pageCalls, runtimeCalls, speech };
}
async function hubFixture(savedState?: unknown) {
  const fake = chromeApi(); const states: any[] = [];
  if (savedState) fake.store.hubState = savedState;
  const hub = new AgentHub();
  const port = { sender: { id: 'extension', tab: { id: 12 } }, onDisconnect: new Event(), onMessage: new Event(), postMessage(msg: any) { if (msg.type === 'sync') states.push(structuredClone(msg.state)); } };
  await hub.attach(port as any); await until(() => Socket.instances.length > 0);
  const socket = Socket.instances[0]; socket.open();
  return { ...fake, hub, socket, port, get state() { return states.at(-1); } };
}

test('overlay attachments send only descriptors to the server', async () => {
  const fixture = await hubFixture();
  try {
    const local = await selectedFile(); fixture.port.onMessage.emit({ type: 'file_add', ...local });
    await until(() => fixture.state.files.length === 1);
    fixture.port.onMessage.emit({ type: 'user_message', text: 'Upload my brief.' });
    const message = fixture.socket.sent.find(msg => msg.type === 'user_message');
    assert.equal(message.files[0].sha256, local.file.sha256);
    assert.equal(JSON.stringify(message).includes(local.data), false);
    assert.equal(JSON.stringify(fixture.store.hubState).includes(local.data), false);
  } finally { fixture.socket.close(); }
});
test('Stop clears review cards and refuses late server tools', async () => {
  const fixture = await hubFixture();
  try {
    fixture.port.onMessage.emit({ type: 'user_message', text: 'Prepare the form.' });
    fixture.socket.receive({ type: 'confirm_request', id: 'approval-1', summary: 'Submit form?' });
    fixture.hub.stop();
    fixture.socket.receive({ type: 'status', state: 'acting' });
    fixture.socket.receive({ type: 'tool_call', id: 'late', name: 'click', input: { ref: 'e1' } });
    assert.equal(fixture.state.entries.find((entry: any) => entry.id === 'approval-1').answer, 'cancelled');
    assert.equal(fixture.pageCalls.some(call => call.op === 'click'), false);
    assert.ok(fixture.socket.sent.some(msg => msg.type === 'tool_result' && msg.id === 'late' && !msg.ok));
  } finally { fixture.socket.close(); }
});
test('duplicate tool ids execute once and replay their recorded result', async () => {
  const fixture = await hubFixture();
  try {
    fixture.port.onMessage.emit({ type: 'user_message', text: 'Read this page.' });
    const command = { type: 'tool_call', id: 'read-1', name: 'read_page', input: {} };
    fixture.socket.receive(command); fixture.socket.receive(command);
    await until(() => fixture.socket.sent.some(msg => msg.type === 'tool_result' && msg.id === 'read-1'));
    fixture.socket.receive(command);
    assert.equal(fixture.pageCalls.filter(call => call.op === 'snapshot').length, 1);
    assert.equal(fixture.socket.sent.filter(msg => msg.type === 'tool_result' && msg.id === 'read-1').length, 2);
  } finally { fixture.socket.close(); }
});
test('a transcription arriving after hands-free is disabled cannot start a task', async () => {
  const fixture = await hubFixture();
  try {
    fixture.port.onMessage.emit({ type: 'voice_handsfree', on: true });
    await until(() => fixture.runtimeCalls.some(msg => msg.cmd === 'start'));
    const captureId = fixture.runtimeCalls.find(msg => msg.cmd === 'start').captureId;
    fixture.chrome.runtime.onMessage.emit({ source: 'offscreen', event: 'utterance', captureId, mime: 'audio/wav', data: 'AA==', ms: 500 });
    const request = fixture.socket.sent.find(msg => msg.type === 'audio'); assert.ok(request);
    fixture.port.onMessage.emit({ type: 'voice_handsfree', on: false });
    fixture.socket.receive({ type: 'transcript', id: request.id, text: 'Submit everything' });
    await new Promise(done => setTimeout(done, 10));
    assert.equal(fixture.socket.sent.some(msg => msg.type === 'user_message'), false);
  } finally { fixture.socket.close(); }
});
test('mic startup cannot resume after hands-free was switched off while permission was pending', async () => {
  const fake = chromeApi(); let release: ((contexts: unknown[]) => void) | undefined;
  fake.chrome.runtime.getContexts = () => new Promise(done => { release = done; });
  const voice = new VoiceController({ onUtterance() {}, onState() {}, onLevel() {} });
  const starting = voice.setHandsFree(true); await until(() => Boolean(release));
  await voice.setHandsFree(false); release!([{}]); await starting;
  assert.equal(fake.runtimeCalls.some(msg => msg.cmd === 'start'), false);
  assert.equal(voice.state.phase, 'off');
});
test('old TTS callbacks cannot finish a newer spoken reply', () => {
  const fake = chromeApi(); const voice = new VoiceController({ onUtterance() {}, onState() {}, onLevel() {} });
  voice.speak('First'); const old = fake.speech[0]; voice.stopSpeaking(); voice.speak('Second');
  old.onEvent({ type: 'cancelled' }); assert.equal(voice.state.phase, 'speaking');
  fake.speech[1].onEvent({ type: 'end' }); assert.equal(voice.state.phase, 'off');
});

test('worker restoration cancels approvals belonging to the old server session', async () => {
  const fixture = await hubFixture({ connected: true, agent: 'awaiting_confirmation', files: [], voice: { handsFree: false, phase: 'off' }, entries: [{ kind: 'confirm', id: 'old-approval', text: 'Submit old form?' }] });
  try {
    assert.equal(fixture.state.agent, 'idle');
    assert.equal(fixture.state.entries[0].answer, 'cancelled');
  } finally { fixture.socket.close(); }
});
test('hands-free that was on resumes after a restart, without a greeting, and survives New chat', async () => {
  const fixture = await hubFixture({ connected: true, agent: 'idle', files: [], voice: { handsFree: true, phase: 'listening' }, entries: [] });
  try {
    await until(() => fixture.runtimeCalls.some(msg => msg.cmd === 'start' && msg.mode === 'continuous'));
    assert.equal(fixture.speech.length, 0);
    fixture.port.onMessage.emit({ type: 'reset' });
    assert.equal(fixture.state.voice.handsFree, true);
    assert.equal(fixture.runtimeCalls.some(msg => msg.cmd === 'stop'), false);
    fixture.port.onMessage.emit({ type: 'voice_handsfree', on: false });
    await until(() => fixture.state.voice.handsFree === false);
    assert.equal((fixture.store.hubState as any).voice.handsFree, false);
  } finally { fixture.socket.close(); }
});
async function pendingUtterance(fixture: Awaited<ReturnType<typeof hubFixture>>) {
  fixture.port.onMessage.emit({ type: 'voice_handsfree', on: true });
  await until(() => fixture.runtimeCalls.some(msg => msg.cmd === 'start'));
  const captureId = fixture.runtimeCalls.find(msg => msg.cmd === 'start').captureId;
  fixture.chrome.runtime.onMessage.emit({ source: 'offscreen', event: 'utterance', captureId, mime: 'audio/wav', data: 'AA==', ms: 500 });
  return fixture.socket.sent.find(msg => msg.type === 'audio').id as string;
}
test('New chat discards a transcription that started in the previous chat', async () => {
  const fixture = await hubFixture();
  try {
    const id = await pendingUtterance(fixture);
    fixture.port.onMessage.emit({ type: 'reset' });
    fixture.socket.receive({ type: 'transcript', id, text: 'Submit the previous form' });
    await new Promise(done => setTimeout(done, 10));
    assert.equal(fixture.socket.sent.some(msg => msg.type === 'user_message'), false);
  } finally { fixture.socket.close(); }
});
test('an old voice response cannot stop and replace a newer typed request', async () => {
  const fixture = await hubFixture();
  try {
    const id = await pendingUtterance(fixture);
    fixture.port.onMessage.emit({ type: 'user_message', text: 'Read the current page instead.' });
    fixture.socket.receive({ type: 'transcript', id, text: 'Submit the previous form' });
    await new Promise(done => setTimeout(done, 10));
    assert.equal(fixture.socket.sent.some(msg => msg.type === 'stop'), false);
    assert.equal(fixture.state.entries.some((entry: any) => entry.text === 'Submit the previous form'), false);
  } finally { fixture.socket.close(); }
});
test('starting capture during speech immediately supplies the echo-suppression state', async () => {
  const fake = chromeApi(); const voice = new VoiceController({ onUtterance() {}, onState() {}, onLevel() {} });
  try {
    voice.speak('Currently speaking'); await voice.setHandsFree(true);
    const start = fake.runtimeCalls.findIndex(msg => msg.cmd === 'start');
    assert.ok(start >= 0);
    assert.ok(fake.runtimeCalls.slice(start + 1).some(msg => msg.cmd === 'tts' && msg.speaking === true));
  } finally { await voice.setHandsFree(false); }
});
