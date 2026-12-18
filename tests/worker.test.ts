import { test } from 'node:test';
import assert from 'node:assert/strict';
import { workerHarness } from './worker-harness.js';
import { until } from './helpers.js';

test('Stop invalidates task creation waiting for its page observation', async () => {
  const worker = await workerHarness();
  try {
    const delayed = worker.delayObservation();
    worker.send({ type: 'create', goal: 'Fill this form', mode: 'assist' });
    await until(() => delayed.started);
    worker.send({ type: 'control', operation: 'pause' });
    await worker.flush();
    delayed.release();
    await worker.flush();
    assert.equal(
      worker.calls.some((call) => call.method === 'create'),
      false,
      'A stopped request must not create a task after observation completes.',
    );
  } finally {
    await worker.close();
  }
});
test('a second Stop invalidates a Resume waiting for a fresh observation', async () => {
  const worker = await workerHarness();
  try {
    await worker.create();
    worker.send({ type: 'control', operation: 'pause' });
    await until(() => worker.state.task.status === 'PAUSED');
    const delayed = worker.delayObservation();
    worker.send({ type: 'control', operation: 'resume' });
    await until(() => delayed.started);
    worker.send({ type: 'control', operation: 'pause' });
    await worker.flush();
    delayed.release();
    await worker.flush();
    assert.equal(
      worker.calls.some((call) => call.method === 'control' && call.payload.operation === 'resume'),
      false,
    );
    assert.equal(worker.state.task.status, 'PAUSED');
  } finally {
    await worker.close();
  }
});
test('cancelling while offline survives reconnect instead of resurrecting the task', async () => {
  const worker = await workerHarness();
  try {
    await worker.create();
    worker.socket.close();
    await until(() => !worker.state.connected);
    worker.send({ type: 'control', operation: 'cancel' });
    await until(() => worker.state.task.status === 'CANCELLED');
    await worker.connect();
    assert.equal(worker.state.task.status, 'CANCELLED');
    assert.equal((await worker.store.list())[0].status, 'CANCELLED');
  } finally {
    await worker.close();
  }
});
