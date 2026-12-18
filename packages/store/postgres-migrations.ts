import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Pool, PoolClient } from 'pg';

/** db/migrations/postgres, relative to this file. */
export const MIGRATIONS_DIR = fileURLToPath(
  new URL('../../db/migrations/postgres/', import.meta.url),
);
// Any constant works; it only has to be the same for every process sharing a database.
const MIGRATION_LOCK = 'browser-agent:schema-migrations';

export type Migration = { version: number; name: string; up: string; down: string };

/** Reads NNNN_name.up.sql / NNNN_name.down.sql pairs. Versions must be 1, 2, 3, ... */
export function loadMigrations(dir = MIGRATIONS_DIR): Migration[] {
  const files = readdirSync(dir);
  const migrations = files
    .map((file) => /^(\d{4})_([a-z0-9_]+)\.up\.sql$/.exec(file))
    .filter((match): match is RegExpExecArray => Boolean(match))
    .map(([file, digits, name]) => {
      const downFile = `${digits}_${name}.down.sql`;
      if (!files.includes(downFile)) throw new Error(`Migration ${file} has no ${downFile}.`);
      return {
        version: Number(digits),
        name,
        up: readFileSync(`${dir}/${file}`, 'utf8'),
        down: readFileSync(`${dir}/${downFile}`, 'utf8'),
      };
    })
    .sort((a, b) => a.version - b.version);
  migrations.forEach((m, i) => {
    if (m.version !== i + 1)
      throw new Error(`Migration versions must be contiguous; found ${m.version}.`);
  });
  return migrations;
}

async function locked<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [MIGRATION_LOCK]);
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version integer PRIMARY KEY, name text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function appliedVersion(client: PoolClient): Promise<number> {
  const { rows } = await client.query<{ version: number | null }>(
    'SELECT max(version) AS version FROM schema_migrations',
  );
  return rows[0].version ?? 0;
}

/**
 * Applies pending migrations in one transaction under an advisory lock, so concurrent starts
 * cannot both migrate. Refuses a database migrated by a newer version. Returns the versions applied.
 */
export async function migrate(pool: Pool, migrations = loadMigrations()): Promise<number[]> {
  return locked(pool, async (client) => {
    const current = await appliedVersion(client);
    if (current > migrations.length)
      throw new Error(
        `Database schema ${current} is newer than this backend supports (${migrations.length}).`,
      );
    const applied: number[] = [];
    for (const migration of migrations.slice(current)) {
      await client.query(migration.up);
      await client.query('INSERT INTO schema_migrations(version, name) VALUES($1, $2)', [
        migration.version,
        migration.name,
      ]);
      applied.push(migration.version);
    }
    return applied;
  });
}

/** Reverts the latest applied migration. Returns its version, or 0 when none was applied. */
export async function rollback(pool: Pool, migrations = loadMigrations()): Promise<number> {
  return locked(pool, async (client) => {
    const current = await appliedVersion(client);
    if (current === 0) return 0;
    const migration = migrations[current - 1];
    if (!migration) throw new Error(`No rollback script for schema ${current}.`);
    await client.query(migration.down);
    await client.query('DELETE FROM schema_migrations WHERE version = $1', [current]);
    return current;
  });
}

export async function schemaVersion(pool: Pool): Promise<number> {
  return locked(pool, appliedVersion);
}
