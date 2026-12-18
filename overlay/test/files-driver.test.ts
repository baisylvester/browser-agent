import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FileVault } from '../extension/lib/files';
import { TabDriver } from '../extension/lib/tools';
import { Event, page, selectedFile, until } from './helpers';
import type { UploadGrant } from '../shared/protocol';

function browser() {
  const calls: any[] = []; let injections = 0;
  const tabs = { onUpdated: new Event(),
    async sendMessage(_id: number, msg: any) { calls.push(msg); return { ok: true, result: msg.op === 'snapshot' ? page : 'done' }; },
    async get() { return { status: 'complete' }; }, async update() { return {}; },
  };
  const api = { tabs, scripting: { async executeScript() { injections++; } } };
  (globalThis as any).chrome = api;
  return { api, calls, get injections() { return injections; } };
}
test('file registry rejects changed bytes, oversized metadata and duplicate identifiers', async () => {
  const vault = new FileVault(); const local = await selectedFile();
  await vault.add(local); assert.equal(vault.list().length, 1);
  assert.equal(JSON.stringify(vault.list()).includes(local.data), false);
  await assert.rejects(() => vault.add(local), /already registered/);
  await assert.rejects(() => vault.add({ file: { ...local.file, id: 'bad', sha256: '0'.repeat(64) }, data: local.data }), /identity/);
  await assert.rejects(() => vault.add({ file: { ...local.file, id: 'huge', size: 6 * 1024 * 1024 }, data: local.data }), /5 MB/);
});
test('a lost click response is reported as unknown and never retried', async () => {
  const fake = browser(); const driver = new TabDriver(12); await driver.run('read_page', {});
  fake.api.tabs.sendMessage = async (_id, msg) => { fake.calls.push(msg); if (msg.op === 'click') throw new Error('Port closed during navigation'); return { ok: true, result: true }; };
  await assert.rejects(() => driver.run('click', { ref: 'e1' }), /Outcome unknown/);
  assert.equal(fake.calls.filter(call => call.op === 'click').length, 1);
  assert.equal(fake.injections, 0);
});
test('Stop during content injection prevents the queued mutation', async () => {
  const fake = browser(); const driver = new TabDriver(12); await driver.run('read_page', {});
  let release: (() => void) | undefined;
  fake.api.tabs.sendMessage = async (_id, msg) => { fake.calls.push(msg); if (msg.op === 'ping') throw new Error('Missing receiver'); return { ok: true, result: true }; };
  fake.api.scripting.executeScript = () => new Promise<void>(done => { release = done; });
  const action = driver.run('type_text', { ref: 'e1', text: 'Should not happen' });
  const rejected = assert.rejects(action, /stopped/);
  await until(() => Boolean(release)); driver.stop(); release!(); await rejected;
  assert.equal(fake.calls.filter(call => call.op === 'type_text').length, 0);
});
test('uploads require a current scoped grant and consume it before dispatch', async () => {
  const fake = browser(); const vault = new FileVault(); const local = await selectedFile(); await vault.add(local);
  const driver = new TabDriver(12, id => vault.get(id)); await driver.run('read_page', {});
  const input = { ref: 'e2', file_id: local.file.id };
  await assert.rejects(() => driver.run('upload_file', input), /approval/);
  const grant: UploadGrant = { fileId: local.file.id, sha256: local.file.sha256, origin: 'https://example.com', documentId: page.documentId, snapshotId: page.snapshotId, expiresAt: Date.now() + 1000 };
  await assert.rejects(() => driver.run('upload_file', input, { ...grant, origin: 'https://evil.example' }), /approval/);
  await driver.run('upload_file', input, grant);
  await assert.rejects(() => driver.run('upload_file', input, grant), /consumed/);
  const transfers = fake.calls.filter(call => call.op === 'upload_file');
  assert.equal(transfers.length, 1); assert.equal(transfers[0].args.localFile.data, local.data);
  assert.equal(transfers[0].args.documentId, page.documentId);
});
test('Stop interrupts waits and unsafe navigation never reaches the browser', async () => {
  const fake = browser(); let navigations = 0; fake.api.tabs.update = async () => { navigations++; return {}; };
  const driver = new TabDriver(12);
  await assert.rejects(() => driver.run('navigate', { url: 'javascript:alert(1)' }), /HTTP/);
  assert.equal(navigations, 0);
  const pending = driver.run('wait', { seconds: 10 }); const rejected = assert.rejects(pending, /stopped/);
  driver.stop(); await rejected;
});
test('navigation timeout is reported as a timeout rather than user cancellation', async context => {
  const fake = browser(); fake.api.tabs.get = async () => ({ status: 'loading' });
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const driver = new TabDriver(12);
  try {
    const pending = driver.run('navigate', { url: 'https://example.com/slow' });
    const rejected = assert.rejects(pending, /timed out/i);
    for (let attempts = 0; attempts < 10 && !fake.api.tabs.onUpdated.listeners.length; attempts++) await Promise.resolve();
    assert.equal(fake.api.tabs.onUpdated.listeners.length, 1);
    context.mock.timers.tick(20000); await rejected;
  } finally { driver.stop(); context.mock.timers.reset(); }
});
