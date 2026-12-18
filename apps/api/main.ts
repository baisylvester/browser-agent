import 'dotenv/config';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { apiRoleFromEnv, modelFromEnv } from '../config.js';
import { createStore } from '../../packages/store/index.js';
import { createServer } from './server.js';

const dataDir = resolve(process.env.AGENT_DATA_DIR ?? './data');
mkdirSync(dataDir, { recursive: true });
const tokenPath = resolve(dataDir, 'local-token.txt');
if (!process.env.AGENT_TOKEN && !existsSync(tokenPath))
  writeFileSync(tokenPath, randomBytes(32).toString('hex'), { mode: 0o600 });
const token = process.env.AGENT_TOKEN ?? readFileSync(tokenPath, 'utf8').trim();
if (token.length < 24 || token.startsWith('replace-with'))
  throw new Error(
    'Set a random AGENT_TOKEN of at least 24 characters or remove it to use a generated local token.',
  );
const port = Number(process.env.PORT ?? 4317);
const { provider, model } = modelFromEnv();
const role = apiRoleFromEnv();
const store = await createStore({
  databaseUrl: process.env.DATABASE_URL,
  sqlitePath: resolve(dataDir, 'agent.sqlite'),
});
const recovered = await store.recover();
if (recovered) console.log(`Paused ${recovered} task(s) interrupted by the previous shutdown.`);
const { app, runtime } = await createServer({
  token,
  port,
  model,
  store,
  role,
  extensionIds: process.env.EXTENSION_IDS?.split(',')
    .map((s) => s.trim())
    .filter(Boolean),
});
await app.listen({ port, host: '127.0.0.1' });
console.log(
  `Browser Agent (${provider}, ${role === 'api' ? 'queued runtime' : 'in-process runtime'}) listening at http://127.0.0.1:${port}`,
);
console.log(`Demo website: http://127.0.0.1:${port}/demo`);
console.log(
  process.env.AGENT_TOKEN
    ? 'Use the AGENT_TOKEN configured in .env in the extension.'
    : `Copy the token from ${tokenPath} into the extension settings. The token is not printed here.`,
);
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, () => {
    void app
      .close()
      .then(() => runtime.shutdown())
      .then(() => store.close())
      .finally(() => process.exit(0));
  });
