import http from 'node:http';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { applyControlPlaneMigrations } from './db/migrations.js';
import { createControlPlanePool } from './db/pool.js';
import { createProjectDbManager } from './db/project-db.js';
import { createDockerProvisioner } from './provisioner/docker.js';
import { createSchemaService } from './services/schema.js';

/**
 * Initializes the Control Plane Database pool, applies metadata migrations,
 * and starts the LeoDB HTTP server.
 */
export async function bootstrap(overrides = {}) {
  const config = loadConfig(overrides);
  const pool = createControlPlanePool(config.databaseUrl);

  try {
    await applyControlPlaneMigrations(pool);
  } catch (error) {
    await pool.end();
    throw error;
  }

  const provisioner =
    overrides.provisioner ??
    createDockerProvisioner({
      socketPath: config.dockerSocketPath,
      networkName: config.dockerNetworkName,
      postgresImage: config.postgresImage,
    });
  const projectDb = createProjectDbManager({ provisioner });
  const schemaService = createSchemaService({ pool, projectDb });
  const app = createApp({ pool, config, provisioner, schemaService, projectDb });
  const server = http.createServer(app);

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, config.host, resolve);
    });
  } catch (error) {
    await projectDb.closeAll();
    await pool.end();
    throw error;
  }

  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : config.port;
  const connectHost =
    config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host;
  const baseUrl = `http://${connectHost}:${port}`;

  return {
    app,
    pool,
    projectDb,
    schemaService,
    server,
    config,
    baseUrl,
    async close() {
      await new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
      await projectDb.closeAll();
      await pool.end();
    },
  };
}
