import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SnapshotSchema } from '../packages/contracts.js';
import { snapshot, until } from './helpers.js';
import { workerHarness } from './worker-harness.js';

test('vision is opt-in and captures a bounded image for the actual task context', async () => {
  const worker = await workerHarness();
  try {
    assert.equal(worker.captureCalls, 0);
    worker.send({ type: 'vision', enabled: true });
    await until(() => worker.state.visionEnabled);
    await worker.create();
    const image = worker.calls.find((call) => call.method === 'create')!.payload.snapshot
      .screenshot;
    assert.equal(worker.captureCalls, 1);
    assert.match(image.dataUrl, /^data:image\/jpeg;base64,/);
    assert.equal(image.width, 1600);
    assert.equal(image.height, 900);
    assert.ok(worker.state.task.snapshot.capabilities.includes('vision'));
    worker.send({ type: 'vision', enabled: false });
    await until(() => !worker.state.visionEnabled);
    await until(() => worker.state.task.status === 'PAUSED');
    worker.send({ type: 'control', operation: 'resume' });
    await until(() =>
      worker.calls.some((c) => c.method === 'control' && c.payload.operation === 'resume'),
    );
    const resumed = worker.calls.find(
      (c) => c.method === 'control' && c.payload.operation === 'resume',
    )!;
    assert.equal(resumed.payload.snapshot.screenshot, undefined);
    assert.equal(worker.captureCalls, 1);
  } finally {
    await worker.close();
  }
});

for (const interruption of ['stop', 'switch-tab'] as const) {
  test(`vision discards captured pixels after ${interruption}`, async () => {
    const worker = await workerHarness();
    try {
      worker.send({ type: 'vision', enabled: true });
      await until(() => worker.state.visionEnabled);
      const delayed = worker.delayCapture();
      worker.send({ type: 'create', goal: 'Describe this screen', mode: 'guide' });
      await until(() => delayed.started);
      if (interruption === 'stop') worker.send({ type: 'control', operation: 'pause' });
      else worker.switchTabs();
      await worker.flush();
      delayed.release();
      await until(() => /cancelled/.test(worker.state.error));
      assert.equal(
        worker.calls.some((call) => call.method === 'create'),
        false,
      );
    } finally {
      await worker.close();
    }
  });
}

test('vision refuses a background tab before asking Chrome to capture anything', async () => {
  const worker = await workerHarness();
  try {
    worker.send({ type: 'vision', enabled: true });
    await until(() => worker.state.visionEnabled);
    worker.setTabActive(false);
    worker.send({ type: 'create', goal: 'Describe this screen', mode: 'guide' });
    await until(() => /focused window/.test(worker.state.error));
    assert.equal(worker.captureCalls, 0);
    assert.equal(
      worker.calls.some((call) => call.method === 'create'),
      false,
    );
  } finally {
    await worker.close();
  }
});

test('screenshot schema rejects remote URLs and oversized or unsupported images', () => {
  const image = {
    dataUrl: 'https://example.com/image.jpg',
    width: 800,
    height: 600,
    capturedAt: 1,
  };
  assert.equal(SnapshotSchema.safeParse(snapshot({ screenshot: image })).success, false);
  image.dataUrl = 'data:image/jpeg;base64,' + 'A'.repeat(1_000_000);
  assert.equal(SnapshotSchema.safeParse(snapshot({ screenshot: image })).success, false);
  image.dataUrl = 'data:image/svg+xml;base64,AAAA';
  assert.equal(SnapshotSchema.safeParse(snapshot({ screenshot: image })).success, false);
});
