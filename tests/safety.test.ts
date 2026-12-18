import { test } from 'node:test';
import assert from 'node:assert/strict';
import { actionPolicy, actionDestination, fingerprint } from '../packages/policy.js';
import { assertPublicWebUrl, type Command } from '../packages/contracts.js';
import { checkCommand } from '../packages/controller.js';
import { snapshot, task } from './helpers.js';

test('local controller rejects takeover, old pages, wrong tabs, expired commands, and old epochs', () => {
  const page = snapshot();
  const command: Command = {
    id: 'command-1',
    taskId: 'task-1',
    browserSessionId: page.browserSessionId,
    tabId: 12,
    snapshotId: page.id,
    documentId: page.documentId,
    controlVersion: 3,
    expiresAt: 2000,
    action: { tool: 'fill', ref: 'name', value: 'Alex' },
  };
  const control = { version: 3, owner: 'AGENT' as const, taskId: 'task-1', tabId: 12 };
  assert.equal(checkCommand(command, control, page, 1000), undefined);
  assert.match(checkCommand(command, { ...control, owner: 'USER' }, page, 1000)!, /paused/);
  assert.match(checkCommand(command, { ...control, version: 4 }, page, 1000)!, /stale/);
  assert.match(
    checkCommand(command, control, { ...page, browserSessionId: 'new-session' }, 1000)!,
    /session/,
  );
  assert.match(
    checkCommand(command, control, { ...page, documentId: 'new-document' }, 1000)!,
    /stale/,
  );
  assert.match(checkCommand(command, control, { ...page, id: 'new-snapshot' }, 1000)!, /stale/);
  assert.match(checkCommand(command, control, { ...page, tabId: 13 }, 1000)!, /binding/);
  assert.match(checkCommand(command, control, page, 2001)!, /expired/);
});
test('guide cannot fill; uploads and button clicks require concrete authorization', () => {
  const page = snapshot();
  assert.equal(actionPolicy('guide', page, { tool: 'fill', ref: 'name', value: 'Alex' }), 'deny');
  assert.equal(actionPolicy('guide', page, { tool: 'highlight', ref: 'name' }), 'allow');
  assert.equal(
    actionPolicy('delegate', page, { tool: 'upload', ref: 'file', fileRef: 'f1' }),
    'confirm',
  );
  assert.equal(actionPolicy('delegate', page, { tool: 'click', ref: 'submit' }), 'confirm');
  assert.equal(actionPolicy('assist', page, { tool: 'fill', ref: 'name', value: 'Alex' }), 'allow');
});
test('authorization binds to field values, file identity, document, and destination', async () => {
  const t = task({
    files: [
      { ref: 'f1', name: 'resume.pdf', size: 1, type: 'application/pdf', hash: 'a'.repeat(64) },
    ],
  });
  const action = { tool: 'upload' as const, ref: 'file', fileRef: 'f1' };
  const original = await fingerprint(t, t.snapshot, action);
  assert.equal(original, await fingerprint(t, t.snapshot, action));
  assert.notEqual(
    original,
    await fingerprint(t, { ...t.snapshot, url: 'https://other.example/apply' }, action),
  );
  assert.notEqual(
    original,
    await fingerprint(t, { ...t.snapshot, documentId: 'new-document' }, action),
  );
  assert.notEqual(
    original,
    await fingerprint(
      t,
      { ...t.snapshot, elements: t.snapshot.elements.map((e) => ({ ...e, value: 'changed' })) },
      action,
    ),
  );
  assert.notEqual(
    original,
    await fingerprint(
      { ...t, files: [{ ...t.files[0], hash: 'b'.repeat(64) }] },
      t.snapshot,
      action,
    ),
  );
  await assert.rejects(
    () => fingerprint({ ...t, files: [] }, t.snapshot, action),
    /not registered/,
  );
});
test('model navigation cannot target privileged URLs or local network addresses', () => {
  for (const url of [
    'file:///secret',
    'javascript:alert(1)',
    'chrome://settings',
    'http://127.0.0.1',
    'http://localhost',
    'http://192.168.1.1',
    'http://[::1]',
    'https://user:password@example.com',
  ])
    assert.throws(() => assertPublicWebUrl(url));
  assert.equal(assertPublicWebUrl('https://example.com').origin, 'https://example.com');
});
test('link destination changes invalidate authorization and protected schemes cannot be clicked', async () => {
  const page = snapshot({
    elements: [
      {
        ref: 'link',
        tag: 'a',
        type: '',
        role: '',
        label: 'Continue',
        effect: 'external',
        href: 'https://example.com/next',
      },
    ],
  });
  const action = { tool: 'click' as const, ref: 'link' };
  assert.equal(actionDestination(page, action), 'https://example.com');
  const changed = {
    ...page,
    elements: [{ ...page.elements[0], href: 'https://elsewhere.example/next' }],
  };
  assert.notEqual(
    await fingerprint(task(), page, action),
    await fingerprint(task(), changed, action),
  );
  assert.throws(
    () =>
      actionPolicy(
        'assist',
        { ...page, elements: [{ ...page.elements[0], href: 'javascript:alert(1)' }] },
        action,
      ),
    /scheme/,
  );
});
