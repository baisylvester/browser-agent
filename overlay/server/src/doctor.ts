import Anthropic from '@anthropic-ai/sdk';
import { MODEL } from './model-config.ts';
import { providerErrorMessage } from './provider-errors.ts';
import { agentRequest } from './session.ts';

console.log(`Checking Anthropic authentication and access to ${MODEL}...`);
try {
  const client = new Anthropic({ timeout: 15_000, maxRetries: 0 });
  await client.models.retrieve(MODEL);
  console.log('PASS: Anthropic is reachable; authentication and model lookup succeeded.');
  // One tiny request in the agent's exact shape (tools, thinking, fallbacks), so request errors show here.
  await client.beta.messages.create({ ...agentRequest([{ role: 'user', content: 'Reply with the word OK.' }]), max_tokens: 2000 } as any);
  console.log('PASS: a request in the agent\'s format succeeded.');
  console.log('This check does not run browser tools or verify speech-to-text.');
} catch (error) {
  console.error(`FAIL: ${providerErrorMessage(error)}`);
  // The API's own explanation (never contains credentials) says which setting it rejected.
  if (error instanceof Anthropic.APIError && error.status) console.error(`API said (${error.status}): ${error.message}`);
  process.exitCode = 1;
}
