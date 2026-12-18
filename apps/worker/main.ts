import 'dotenv/config';
import { modelFromEnv, positiveIntFromEnv } from '../config.js';
import { Runtime } from '../../packages/runtime/runtime.js';
import { Worker } from '../../packages/runtime/worker.js';
import { PostgresTaskStore } from '../../packages/store/index.js';

// Runtime worker for AGENT_RUNTIME=queued: runs task steps from the PostgreSQL queue (R2).
// Start as many as needed; they coordinate through leases. Workers never touch browsers.
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('The worker needs DATABASE_URL (PostgreSQL).');
const { provider, model } = modelFromEnv();
// The API applies migrations; a worker refuses to run against an older or newer schema.
const store = await PostgresTaskStore.connect({ connectionString: databaseUrl });
const runtime = new Runtime(store, model, () => false, { role: 'worker' });
const worker = new Worker(runtime, store, {
  concurrency: positiveIntFromEnv('WORKER_CONCURRENCY', 4),
  leaseMs: positiveIntFromEnv('WORKER_LEASE_MS', 30000),
});
await worker.start();
console.log(`Browser Agent worker ${worker.id} (${provider}) running.`);
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, () => {
    void worker
      .stop()
      .then(() => store.close())
      .finally(() => process.exit(0));
  });
