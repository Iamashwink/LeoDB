import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { rejectEndUserTokensOnPortal } from './middleware/require-developer.js';
import { createPortalAuthRouter } from './routes/portal-auth.js';
import { createPortalEndUserAuthRouter } from './routes/portal-end-user-auth.js';
import { createProjectAccessRulesRouter } from './routes/access-rules.js';
import { createPortalProjectsRouter } from './routes/projects.js';
import { createProjectServiceKeysRouter } from './routes/service-keys.js';
import { createEndUserAuthRouter } from './routes/end-user-auth.js';
import { createDynamicRestRouter } from './routes/rest.js';
import { createProjectSchemaRouter } from './routes/schema.js';
import { createProjectSqlRouter } from './routes/sql.js';

const DEFAULT_FRONTEND_DIST_DIR = path.resolve(
  import.meta.dirname,
  '../dist/frontend',
);

/**
 * Builds the LeoDB control-plane Express application.
 */
export function createApp({
  pool,
  config,
  provisioner = null,
  schemaService = null,
  projectDb = null,
  lifecycle = null,
}) {
  const app = express();
  app.use(express.json());

  app.get('/health', async (_req, res) => {
    try {
      await pool.query('SELECT 1');
      res.status(200).json({ status: 'ok', database: 'ok' });
    } catch {
      res.status(503).json({ status: 'error', database: 'unreachable' });
    }
  });

  app.use('/portal', rejectEndUserTokensOnPortal);
  app.use('/portal/auth', createPortalAuthRouter({ pool, config }));
  if (schemaService) {
    app.use(
      '/portal/projects/:projectId/schema',
      createProjectSchemaRouter({ pool, schemaService }),
    );
    app.use(
      '/portal/projects/:projectId/sql',
      createProjectSqlRouter({ pool, schemaService }),
    );
  }
  if (projectDb) {
    app.use(
      '/portal/projects/:projectId/auth',
      createPortalEndUserAuthRouter({ pool, projectDb, lifecycle }),
    );
  }
  if (schemaService && projectDb) {
    app.use(
      '/portal/projects/:projectId/rules',
      createProjectAccessRulesRouter({ pool, projectDb, schemaService, lifecycle }),
    );
  }
  app.use('/portal/projects/:projectId/keys', createProjectServiceKeysRouter({ pool }));
  app.use(
    '/portal/projects',
    createPortalProjectsRouter({ pool, provisioner, config, lifecycle }),
  );

  app.use('/portal', (_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  if (projectDb) {
    app.use('/auth', createEndUserAuthRouter({ pool, projectDb, config, lifecycle }));
  }

  if (projectDb && schemaService) {
    app.use(
      '/rest',
      createDynamicRestRouter({ pool, projectDb, schemaService, config, lifecycle }),
    );
  }

  const frontendDistDir = config.frontendDistDir || DEFAULT_FRONTEND_DIST_DIR;
  const frontendIndexPath = path.join(frontendDistDir, 'index.html');
  if (fs.existsSync(frontendIndexPath)) {
    app.use(express.static(frontendDistDir));
    app.get('/{*splat}', (_req, res) => {
      res.sendFile(frontendIndexPath);
    });
  } else {
    app.get('/{*splat}', (_req, res) => {
      res.status(503).send('Frontend assets are not built. Run "npm run build:frontend".');
    });
  }

  app.use((err, _req, res, _next) => {
    if (err?.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'Invalid JSON body' });
    }
    return res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}
