// PostgreSQL schema management for DATABASE_URL.
//   npm run db:migrate    apply pending migrations
//   npm run db:rollback   revert the latest migration (deletes the data it created)
//   npm run db:status     print the applied schema version
import 'dotenv/config';
import pg from 'pg';
import {
  loadMigrations,
  migrate,
  rollback,
  schemaVersion,
} from '../packages/store/postgres-migrations.js';

const command = process.argv[2];
const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error('Set DATABASE_URL to the PostgreSQL database to manage.');
  process.exit(2);
}
const pool = new pg.Pool({ connectionString });
try {
  if (command === 'migrate') {
    const applied = await migrate(pool);
    console.log(
      applied.length ? `Applied migrations: ${applied.join(', ')}` : 'Schema is up to date.',
    );
  } else if (command === 'rollback') {
    const reverted = await rollback(pool);
    console.log(reverted ? `Rolled back migration ${reverted}.` : 'No migration to roll back.');
  } else if (command === 'status') {
    console.log(`Schema version ${await schemaVersion(pool)} of ${loadMigrations().length}.`);
  } else {
    console.error('Usage: tsx scripts/db.ts migrate|rollback|status');
    process.exitCode = 2;
  }
} finally {
  await pool.end();
}
