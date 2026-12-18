// Disposable PostgreSQL cluster for the store tests. It uses the PostgreSQL binaries on PATH
// (initdb, pg_ctl), keeps its data under ../../work/pg-test, listens on 127.0.0.1 only and
// trusts local connections. Never point it at, or reuse it for, real data.
//
//   node scripts/test-postgres.mjs start   initialise if needed, start, print TEST_DATABASE_URL
//   node scripts/test-postgres.mjs stop    stop the cluster (data is kept)
//   node scripts/test-postgres.mjs url     print the connection URL
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { resolve, join } from 'node:path';

const dir = resolve(process.env.PGTEST_DIR ?? '../../work/pg-test');
const port = Number(process.env.PGTEST_PORT ?? 54329);
const url = `postgres://postgres@127.0.0.1:${port}/postgres`;
const command = process.argv[2];

// stdio 'ignore' for `pg_ctl start`: on Windows the server inherits pg_ctl's handles, and an
// inherited pipe would keep a caller that reads this script's output waiting forever.
function run(bin, args, stdio = 'inherit') {
  const result = spawnSync(bin, args, { stdio });
  if (result.error)
    throw new Error(
      `${bin} could not be started (${result.error.message}). Is PostgreSQL on PATH?`,
    );
  return result.status ?? 1;
}

if (command === 'start') {
  if (!existsSync(join(dir, 'PG_VERSION'))) {
    mkdirSync(dir, { recursive: true });
    const status = run('initdb', [
      '-D',
      dir,
      '-U',
      'postgres',
      '--auth=trust',
      '--encoding=UTF8',
      '--no-locale',
    ]);
    if (status !== 0) process.exit(status);
  }
  const status = run(
    'pg_ctl',
    [
      '-D',
      dir,
      '-l',
      join(dir, 'server.log'),
      '-w',
      '-o',
      `-p ${port} -c listen_addresses=127.0.0.1`,
      'start',
    ],
    'ignore',
  );
  if (status !== 0) {
    console.error(`pg_ctl start failed; see ${join(dir, 'server.log')}`);
    process.exit(status);
  }
  console.log(`\nTEST_DATABASE_URL=${url}`);
} else if (command === 'stop') {
  process.exit(run('pg_ctl', ['-D', dir, '-w', '-m', 'fast', 'stop']));
} else if (command === 'url') {
  console.log(url);
} else {
  console.error('Usage: node scripts/test-postgres.mjs start|stop|url');
  process.exit(2);
}
