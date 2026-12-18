import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CommandSchema,
  SchemaVersion,
  SnapshotSchema,
  type Command,
} from '../packages/contracts.js';
import { checkCommand, type ControlState } from '../packages/controller.js';
import { SqliteTaskStore } from '../packages/store/index.js';
import { Runtime } from '../packages/runtime/runtime.js';
import { snapshot, until } from './helpers.js';

const control: ControlState = { version: 0, owner: 'AGENT', taskId: 'task-1', tabId: 12 };
function command(overrides: Partial<Command> = {}): Command {
  return {
    id: 'c1',
    taskId: 'task-1',
    browserSessionId: 'browser-session-1',
    tabId: 12,
    snapshotId: 'snapshot-1',
    documentId: 'document-1',
    controlVersion: 0,
    expiresAt: Date.now() + 10000,
    action: { tool: 'fill', ref: 'name', value: 'Alex' },
    ...overrides,
  };
}

test('MVP-shaped snapshots and commands still validate and pass the browser check', () => {
  const mvp = snapshot();
  assert.deepEqual(SnapshotSchema.parse(mvp), mvp);
  const parsed = CommandSchema.parse(command());
  assert.equal(parsed.schemaVersion, undefined);
  assert.equal(checkCommand(parsed, control, mvp), undefined);
});

test('version 2 observation fields validate and are bounded', () => {
  const rich = snapshot({
    frameId: 0,
    viewport: { w: 1280, h: 720, dpr: 2 },
    capabilities: ['dom'],
    elements: [
      {
        ref: 'name',
        tag: 'input',
        type: 'text',
        label: 'Full name',
        role: '',
        effect: 'write',
        frameId: 0,
        boundingBox: { x: 10, y: 20, w: 200, h: 30 },
      },
    ],
  });
  assert.deepEqual(SnapshotSchema.parse(rich), rich);
  assert.throws(() => SnapshotSchema.parse(snapshot({ frameId: -1 })));
  assert.throws(() => SnapshotSchema.parse({ ...snapshot(), capabilities: ['telepathy'] }));
  assert.throws(() => SnapshotSchema.parse(snapshot({ viewport: { w: 100, h: 100, dpr: 0 } })));
});

test('the browser refuses commands for another frame or a newer protocol', () => {
  const page = snapshot({ frameId: 0 });
  assert.equal(
    checkCommand(command({ schemaVersion: SchemaVersion, frameId: 0 }), control, page),
    undefined,
  );
  assert.match(checkCommand(command({ frameId: 3 }), control, page) ?? '', /frame is unavailable/);
  assert.match(
    checkCommand(command({ frameId: 0 }), control, snapshot({ frameId: 2 })) ?? '',
    /frame is unavailable/,
  );
  assert.match(
    checkCommand(command({ schemaVersion: SchemaVersion + 1 }), control, page) ?? '',
    /newer protocol version/,
  );
});

test('dispatched commands carry the schema version and the observed frame', async () => {
  const store = new SqliteTaskStore(':memory:');
  const sent: { type: string; command?: Command }[] = [];
  const runtime = new Runtime(
    store,
    {
      async decide() {
        return {
          kind: 'action',
          message: 'Fill name',
          action: { tool: 'fill', ref: 'name', value: 'Alex' },
        };
      },
    },
    (_device, message) => {
      sent.push(message as { type: string; command?: Command });
      return true;
    },
  );
  try {
    await runtime.rpc('d1', 'create', { goal: 'Fill', mode: 'assist', snapshot: snapshot() });
    await until(() => sent.some((m) => m.type === 'command'));
    const dispatched = sent.find((m) => m.type === 'command')!.command!;
    assert.equal(dispatched.schemaVersion, SchemaVersion);
    assert.equal(dispatched.frameId, 0);
    assert.doesNotThrow(() => CommandSchema.parse(dispatched));
  } finally {
    runtime.shutdown();
    await store.close();
  }
});

test('a takeover racing a command result is never lost', async () => {
  for (let round = 0; round < 20; round++) {
    const store = new SqliteTaskStore(':memory:');
    const sent: { type: string; command?: Command }[] = [];
    let decisions = 0;
    const runtime = new Runtime(
      store,
      {
        async decide() {
          decisions++;
          return {
            kind: 'action',
            message: 'Fill name',
            action: { tool: 'fill', ref: 'name', value: 'Alex' },
          };
        },
      },
      (_device, message) => {
        sent.push(message as { type: string; command?: Command });
        return true;
      },
    );
    try {
      const created = await runtime.rpc('d1', 'create', {
        goal: 'Fill',
        mode: 'assist',
        snapshot: snapshot(),
      });
      await until(async () => Boolean((await store.get(created.id, 'd1')).command));
      const { command: outstanding, version } = await store.get(created.id, 'd1');
      // Alternate which request starts first; both must apply without overwriting each other.
      const takeover = () =>
        runtime.rpc('d1', 'control', { taskId: created.id, operation: 'takeover', version });
      const result = () =>
        runtime.rpc('d1', 'result', {
          taskId: created.id,
          commandId: outstanding!.id,
          status: 'SUCCEEDED',
          detail: 'Filled.',
          snapshot: snapshot(),
        });
      await Promise.allSettled(round % 2 ? [takeover(), result()] : [result(), takeover()]);
      await new Promise((done) => setTimeout(done, 20));
      const final = await store.get(created.id, 'd1');
      assert.equal(final.status, 'PAUSED', `round ${round}`);
      assert.equal(final.reason, 'USER_TAKEOVER', `round ${round}`);
      assert.ok(final.version > version, `round ${round}`);
      assert.equal(final.command, undefined, `round ${round}`);
      const types = (await store.events(created.id, 'd1')).map((e) => e.type);
      assert.ok(types.includes('control.changed'), `round ${round}`);
      assert.ok(decisions >= 1);
    } finally {
      runtime.shutdown();
      await store.close();
    }
  }
});

test('approval fingerprints ignore key order but change with any value', async () => {
  const { canonicalJson, fingerprint } = await import('../packages/policy.js');
  const { task } = await import('./helpers.js');
  const page = snapshot();
  const reordered = JSON.parse(
    JSON.stringify(page, Object.keys(page).sort().reverse()),
  ) as typeof page;
  reordered.elements = page.elements.map(
    (element) =>
      Object.fromEntries(Object.entries(element).reverse()) as (typeof page.elements)[number],
  );
  const action = { tool: 'click', ref: 'submit' } as const;
  const base = await fingerprint(task(), page, action);
  assert.equal(await fingerprint(task(), reordered, { ref: 'submit', tool: 'click' }), base);
  assert.notEqual(await fingerprint(task(), snapshot({ id: 'other' }), action), base);
  assert.notEqual(await fingerprint(task(), page, { tool: 'click', ref: 'name' }), base);
  assert.equal(
    canonicalJson({ b: 1, a: undefined, c: [undefined, { z: 1, y: 2 }] }),
    '{"b":1,"c":[null,{"y":2,"z":1}]}',
  );
  assert.equal(canonicalJson({ b: 1, c: [undefined] }), JSON.stringify({ b: 1, c: [undefined] }));
});
