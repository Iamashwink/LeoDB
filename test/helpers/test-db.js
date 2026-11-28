import crypto from 'node:crypto';
import pg from 'pg';

const DEFAULT_ADMIN_URL =
  process.env.TEST_DATABASE_URL ||
  'postgres://leodb:leodb@127.0.0.1:55432/leodb_control_plane';

export async function createIsolatedTestDatabase() {
  const adminUrl = new URL(DEFAULT_ADMIN_URL);
  const dbName = `leodb_test_${crypto.randomBytes(6).toString('hex')}`;
  const adminClient = new pg.Client({ connectionString: adminUrl.toString() });

  await adminClient.connect();
  try {
    await adminClient.query(`CREATE DATABASE "${dbName}"`);
  } finally {
    await adminClient.end();
  }

  const testUrl = new URL(adminUrl.toString());
  testUrl.pathname = `/${dbName}`;

  return {
    adminDatabaseUrl: adminUrl.toString(),
    databaseUrl: testUrl.toString(),
    async drop() {
      const cleanupClient = new pg.Client({ connectionString: adminUrl.toString() });
      await cleanupClient.connect();
      try {
        await cleanupClient.query(
          `SELECT pg_terminate_backend(pid)
           FROM pg_stat_activity
           WHERE datname = $1 AND pid <> pg_backend_pid()`,
          [dbName],
        );
        await cleanupClient.query(`DROP DATABASE IF EXISTS "${dbName}"`);
      } finally {
        await cleanupClient.end();
      }
    },
  };
}
