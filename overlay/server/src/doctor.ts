import Anthropic from '@anthropic-ai/sdk';
import { MODEL } from './model-config.ts';
import { providerErrorMessage } from './provider-errors.ts';

console.log(`Checking Anthropic authentication and access to ${MODEL}...`);
try {
  const client = new Anthropic({ timeout: 15_000, maxRetries: 0 });
  await client.models.retrieve(MODEL);
  console.log('PASS: Anthropic is reachable; authentication and model lookup succeeded.');
  console.log('This check does not run browser tools or verify speech-to-text.');
} catch (error) {
  console.error(`FAIL: ${providerErrorMessage(error)}`);
  process.exitCode = 1;
}
