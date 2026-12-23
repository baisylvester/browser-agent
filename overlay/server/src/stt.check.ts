// Checks the speech-to-text request against a mock OpenAI-compatible server: `npm run check -w server`.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

const seen: { auth?: string; path?: string; body?: string } = {};
const server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    seen.auth = req.headers.authorization;
    seen.path = req.url;
    seen.body = Buffer.concat(chunks).toString('latin1');
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ text: ' Open the pricing page. ' }));
  });
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const { port } = server.address() as AddressInfo;

process.env.STT_BASE_URL = `http://127.0.0.1:${port}/v1/`;
process.env.STT_API_KEY = 'test-key';
process.env.STT_MODEL = 'whisper-large-v3-turbo';
process.env.STT_LANGUAGE = 'en';
const { transcribe } = await import('./stt.ts');

const text = await transcribe(Buffer.from('RIFF....WAVEfake'), 'audio/wav');
assert.equal(text, 'Open the pricing page.');
assert.equal(seen.path, '/v1/audio/transcriptions');
assert.equal(seen.auth, 'Bearer test-key');
assert.match(seen.body!, /name="file"; filename="speech\.wav"/);
assert.match(seen.body!, /Content-Type: audio\/wav/i);
assert.match(seen.body!, /name="model"\r\n\r\nwhisper-large-v3-turbo/);
assert.match(seen.body!, /name="language"\r\n\r\nen/);
assert.match(seen.body!, /RIFF\.\.\.\.WAVEfake/);

// A blank line copied from .env.example means "use the default".
process.env.STT_MODEL = '';
await transcribe(Buffer.from('RIFF....WAVEfake'), 'audio/wav');
assert.match(seen.body!, /name="model"\r\n\r\nwhisper-1/);

server.close();
console.log('speech-to-text request: ok');
