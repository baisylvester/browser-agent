import { test } from 'node:test';
import assert from 'node:assert/strict';
import { providerErrorMessage } from '../server/src/provider-errors';
import { Session } from '../server/src/session';
import type { ServerMessage } from '../shared/protocol';
import { until } from './helpers';

test('nested network denial is distinguished from authentication rejection without leaking credentials', () => {
  const error = Object.assign(new Error('request contained secret-value'), {
    name: 'APIConnectionError', cause: { cause: { code: 'EACCES' } },
  });
  assert.match(providerErrorMessage(error), /denied outbound network access/);
  assert.doesNotMatch(providerErrorMessage(error), /secret-value/);
  assert.match(providerErrorMessage({ status: 401 }), /rejected.*credentials/);
  assert.doesNotMatch(providerErrorMessage({ status: 401 }), /network access/);
  assert.match(providerErrorMessage({ status: 400, message: '400 Your credit balance is too low to access the Anthropic API.' }), /out of credits/);
  assert.match(providerErrorMessage({ status: 400, message: 'tools: invalid' }), /model or request configuration/);
  const cyclic: { cause?: unknown; code: string } = { code: 'EPERM' }; cyclic.cause = cyclic;
  assert.match(providerErrorMessage(cyclic), /blocked/);
});

test('provider failure completes the task without dispatching page actions and allows a later retry', async () => {
  const sent: ServerMessage[] = []; let requests = 0;
  const session = new Session(message => sent.push(message), {
    async create() {
      if (++requests === 1) throw { name: 'APIConnectionError', cause: { code: 'EACCES' } };
      return { content: [{ type: 'text', text: 'Connected.' }], stop_reason: 'end_turn' } as any;
    },
  });
  try {
    session.handle({ type: 'user_message', text: 'Read this page' });
    await until(() => sent.some(message => message.type === 'status' && message.state === 'idle'));
    assert.ok(sent.some(message => message.type === 'error' && /Launch-Browser-Agent/.test(message.message)));
    assert.equal(sent.some(message => message.type === 'tool_call'), false);
    sent.length = 0;
    session.handle({ type: 'user_message', text: 'Try again' });
    await until(() => sent.some(message => message.type === 'status' && message.state === 'idle'));
    assert.ok(sent.some(message => message.type === 'assistant_text' && message.text === 'Connected.'));
  } finally { session.close(); }
});
