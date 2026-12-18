import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { resolve } from 'node:path';

// Starts the test backend as a single direct child process instead of using
// Playwright's webServer. On Windows, webServer stops its command with
// `taskkill /T`, which sandboxed runs (such as Codex's workspace sandbox) are
// denied, leaving the server running and the test run hanging. A direct child
// can always be stopped with child.kill().
const port = '4318';
const healthUrl = `http://127.0.0.1:${port}/health`;
const env = {
  ...process.env,
  AGENT_TOKEN: 'browser-agent-automated-test-token-4317',
  MODEL_PROVIDER: 'demo',
  AGENT_DATA_DIR: resolve('../../work/e2e-data'),
  PORT: port,
  AGENT_EXTENSION_PORT: port,
  AGENT_EXTENSION_OUTDIR: resolve('../../work/e2e-extension'),
};

async function isHealthy(): Promise<boolean> {
  try {
    return (await fetch(healthUrl)).ok;
  } catch {
    return false;
  }
}

async function stop(server: ChildProcess): Promise<void> {
  if (server.exitCode !== null || server.signalCode !== null) return;
  const exited = once(server, 'exit');
  server.kill();
  await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
}

export default async function globalSetup(): Promise<() => Promise<void>> {
  if (await isHealthy())
    throw new Error(
      `Port ${port} is already serving a backend; stop it before running browser tests.`,
    );

  const built = spawnSync(process.execPath, ['scripts/build.mjs'], { env, stdio: 'inherit' });
  if (built.status !== 0) throw new Error('Building the test extension failed.');

  const server = spawn(process.execPath, ['--import', 'tsx', 'apps/api/main.ts'], {
    env,
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  const deadline = Date.now() + 30000;
  while (!(await isHealthy())) {
    if (server.exitCode !== null)
      throw new Error(`Test backend exited early with code ${server.exitCode}.`);
    if (Date.now() > deadline) {
      await stop(server);
      throw new Error(`Test backend did not become healthy at ${healthUrl} within 30s.`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  // AGENT_RUNTIME=queued (with DATABASE_URL): steps run in separate worker processes (R2),
  // E2E_WORKERS of them (default 2).
  // The API has applied migrations by the time it is healthy, so workers start after it.
  const workers =
    process.env.AGENT_RUNTIME === 'queued'
      ? Array.from({ length: Number(process.env.E2E_WORKERS ?? 2) }, () =>
          spawn(process.execPath, ['--import', 'tsx', 'apps/worker/main.ts'], {
            env,
            stdio: ['ignore', 'ignore', 'inherit'],
          }),
        )
      : [];
  return async () => {
    await Promise.all(workers.map(stop));
    await stop(server);
  };
}
