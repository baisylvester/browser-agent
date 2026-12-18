import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { PostgresTaskStore } from '../packages/store/index.js';

/**
 * PostgreSQL tests run only when TEST_DATABASE_URL names a disposable database
 * (`npm run db:test:start` prints one). Each store gets its own schema, dropped on close.
 */
export const testDatabaseUrl = process.env.TEST_DATABASE_URL;
export const skipPostgres = testDatabaseUrl
  ? false
  : 'set TEST_DATABASE_URL to run PostgreSQL tests (npm run db:test:start)';

export async function withSchema<T>(fn: (schema: string) => Promise<T>): Promise<T> {
  const schema = `test_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: testDatabaseUrl });
  await admin.connect();
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    return await fn(schema);
  } finally {
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
}

export function postgresPool(schema: string) {
  return new pg.Pool({ connectionString: testDatabaseUrl, options: `-c search_path=${schema}` });
}

export function openPostgres(schema: string, options: { migrate?: boolean } = {}) {
  return PostgresTaskStore.connect({ connectionString: testDatabaseUrl!, schema, ...options });
}
