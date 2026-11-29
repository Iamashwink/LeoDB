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
  const createdRoles = [];
  const containers = new Map();
  const volumes = new Set();
  const counters = {
    startCalls: new Map(),
    stopCalls: new Map(),
  };
  let failNextError = null;
  let startDelayMs = 0;

  return {
    failNextProvision(message = 'Simulated container provisioning error') {
      failNextError = new Error(message);
    },

    setStartDelay(ms) {
      startDelayMs = ms;
    },

    getStartCount(containerId) {
      return counters.startCalls.get(containerId) || 0;
    },

    getStopCount(containerId) {
      return counters.stopCalls.get(containerId) || 0;
    },

    hasVolume(volumeName) {
      return volumes.has(volumeName);
    },

    simulateContainerExit(containerId, { exitCode = 0 } = {}) {
      const entry = containers.get(containerId);
      if (!entry) return;
      entry.running = false;
      entry.status = 'exited';
      entry.exitCode = exitCode;
    },

    simulateContainerRemove(containerId) {
      containers.delete(containerId);
    },

    simulateContainerStart(containerId) {
      const entry = containers.get(containerId);
      if (!entry) return;
      entry.running = true;
      entry.status = 'running';
      entry.exitCode = 0;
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

      const containerId = `test-container-${projectId.replace(/-/g, '').slice(0, 12)}`;
      createdDatabases.push(safeDbName);
      createdRoles.push(`leodb_role_${projectId.replace(/-/g, '').slice(0, 12)}`);
      volumes.add(volumeName);
      containers.set(containerId, {
        containerId,
        projectId,
        containerName,
        volumeName,
        dbName: safeDbName,
        running: true,
        status: 'running',
        exitCode: 0,
      });

      return {
        containerId,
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

    async start(containerId) {
      counters.startCalls.set(containerId, (counters.startCalls.get(containerId) || 0) + 1);
      if (startDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, startDelayMs));
      }
      const entry = containers.get(containerId);
      if (!entry) {
        throw new Error(`No such container: ${containerId}`);
      }
      entry.running = true;
      entry.status = 'running';
      entry.exitCode = 0;
    },

    async waitForReady(containerId) {
      const entry = containers.get(containerId);
      if (!entry || !entry.running) {
        throw new Error(`Project Database container exited unexpectedly (exitCode=${entry?.exitCode ?? 'unknown'})`);
      }
    },

    async stop(containerId) {
      counters.stopCalls.set(containerId, (counters.stopCalls.get(containerId) || 0) + 1);
      const entry = containers.get(containerId);
      if (!entry) return;
      entry.running = false;
      entry.status = 'exited';
      entry.exitCode = 0;
    },

    async inspect(containerId) {
      const entry = containers.get(containerId);
      if (!entry) return null;
      return {
        Id: entry.containerId,
        Name: `/${entry.containerName}`,
        Config: {
          Labels: {
            'leodb.managed': 'true',
            'leodb.project_id': entry.projectId,
          },
        },
        State: {
          Running: entry.running,
          Status: entry.status,
          ExitCode: entry.exitCode,
        },
      };
    },

    async health(containerId) {
      const entry = containers.get(containerId);
      if (!entry) {
        return { running: false, status: 'missing', healthStatus: null };
      }
      return {
        running: entry.running,
        status: entry.status,
        healthStatus: entry.running ? 'healthy' : null,
      };
    },

    async listContainers() {
      return Array.from(containers.values()).map((entry) => ({
        id: entry.containerId,
        names: [`/${entry.containerName}`],
        state: entry.status,
        status: entry.running ? 'Up' : `Exited (${entry.exitCode})`,
        labels: {
          'leodb.managed': 'true',
          'leodb.project_id': entry.projectId,
        },
      }));
    },

    async remove(containerId, { removeVolume = false, volumeName, dbName } = {}) {
      const entry = containerId ? containers.get(containerId) : null;
      if (containerId) {
        containers.delete(containerId);
      }
      const targetVolume = volumeName || entry?.volumeName;
      const targetDb = dbName || entry?.dbName;
      if (removeVolume) {
        if (targetVolume) {
          volumes.delete(targetVolume);
        }
        if (targetDb) {
          const adminClient = new pg.Client({ connectionString: adminDatabaseUrl });
          await adminClient.connect();
          try {
            await dropDatabase(adminClient, targetDb);
          } finally {
            await adminClient.end();
          }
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
        for (const rolname of createdRoles) {
          await adminClient.query(`DROP ROLE IF EXISTS "${rolname}"`);
        }
      } finally {
        await adminClient.end();
      }
    },
  };
}
