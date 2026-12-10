import pg from 'pg';

/** Fresh schema for every test run. */
export default async function setup() {
  const url = process.env.TEST_DATABASE_URL ?? 'postgres://holool:holool@localhost:5432/holool_test';
  process.env.DATABASE_URL = url;
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  await c.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await c.end();
  const { migrate } = await import('../src/db/migrate.js');
  const { seed } = await import('../src/db/seed.js');
  const { withPlatform } = await import('../src/db/tx.js');
  const { pool } = await import('../src/db/pool.js');
  await migrate(() => {});
  await withPlatform((db) => seed(db, { adminEmail: 'admin@test.local', adminPassword: 'admin-pass-123' }));
  await pool.end();
}
