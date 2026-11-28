import crypto from 'node:crypto';
import pg from 'pg';

async function dropDatabase(adminClient, dbName) {
  await adminClient.query(
    `SELECT pg_terminate_backend(pid)
     FROM pg_stat_activity
     WHERE datname = $1 AND pid <> pg_backend_pid()`,
    [dbName],
  );
  await adminClient.query(`DROP DATABASE IF EXISTS "${dbName}"`);
}

/**
 * Lightweight PostgreSQL-backed provisioner double at the Docker Engine boundary.
 * Creates real isolated databases on the test PostgreSQL instance without spawning containers.
 */
export function createTestProvisioner({ adminDatabaseUrl }) {
  const createdDatabases = [];
  let failNextError = null;

  return {
    failNextProvision(message = 'Simulated container provisioning error') {
      failNextError = new Error(message);
    },

    async run({
      projectId,
      containerName,
      volumeName,
      networkName,
      dbName,
      dbAdminUser,
      dbAdminPassword,
    }) {
      if (failNextError) {
        const err = failNextError;
        failNextError = null;
        throw err;
      }

      const adminUrl = new URL(adminDatabaseUrl);
      const safeDbName = `${dbName}_${crypto.randomBytes(4).toString('hex')}`;
      const adminClient = new pg.Client({ connectionString: adminUrl.toString() });
      await adminClient.connect();
      try {
        await adminClient.query(`CREATE DATABASE "${safeDbName}"`);
      } finally {
        await adminClient.end();
      }

      createdDatabases.push(safeDbName);

      return {
        containerId: `test-container-${projectId.replace(/-/g, '').slice(0, 12)}`,
        containerName,
        volumeName,
        networkName,
        dbHost: adminUrl.hostname,
        dbPort: Number(adminUrl.port || 5432),
        dbName: safeDbName,
        dbAdminUser: adminUrl.username || dbAdminUser,
        dbAdminPassword: adminUrl.password || dbAdminPassword,
        status: 'running',
      };
    },

    async remove(containerId, { dbName } = {}) {
      if (dbName) {
        const adminClient = new pg.Client({ connectionString: adminDatabaseUrl });
        await adminClient.connect();
        try {
          await dropDatabase(adminClient, dbName);
        } finally {
          await adminClient.end();
        }
      }
      return { removed: true, containerId };
    },

    async cleanup() {
      const adminClient = new pg.Client({ connectionString: adminDatabaseUrl });
      await adminClient.connect();
      try {
        for (const dbName of createdDatabases) {
          await dropDatabase(adminClient, dbName);
        }
        const { rows: roles } = await adminClient.query(
          `SELECT rolname FROM pg_roles WHERE rolname LIKE 'leodb_role_%'`,
        );
        for (const { rolname } of roles) {
          await adminClient.query(`DROP ROLE IF EXISTS "${rolname}"`);
        }
      } finally {
        await adminClient.end();
      }
    },
  };
}
