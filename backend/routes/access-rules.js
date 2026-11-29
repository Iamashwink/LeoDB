import express from 'express';
import { z } from 'zod';
import { createRequireDeveloper } from '../middleware/require-developer.js';
import {
  deleteAccessRule,
  listAccessRulesForProject,
  upsertAccessRule,
} from '../services/access-rules.js';

const uuidSchema = z.string().uuid();

const upsertRuleSchema = z.object({
  mode: z.enum(['public', 'protected']),
  allowedRoles: z.array(z.string().trim().min(1)).optional(),
  ownershipColumn: z.string().trim().nullable().optional(),
});

/**
 * Mounts Developer portal Access Rules routes (`/portal/projects/:projectId/rules/*`).
 */
export function createProjectAccessRulesRouter({
  pool,
  projectDb,
  schemaService,
  lifecycle = null,
}) {
  const router = express.Router({ mergeParams: true });
  const requireDeveloper = createRequireDeveloper({ pool });

  router.use(requireDeveloper);

  function parseProjectId(req, res) {
    const parsed = uuidSchema.safeParse(req.params.projectId);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid project ID' });
      return null;
    }
    return parsed.data;
  }

  function handleRouteError(error, res, next) {
    if (error?.status) {
      return res.status(error.status).json({ error: error.message });
    }
    return next(error);
  }

  router.get('/', async (req, res, next) => {
    const projectId = parseProjectId(req, res);
    if (!projectId) return;

    try {
      const rules = await listAccessRulesForProject({
        pool,
        schemaService,
        developerId: req.developer.id,
        projectId,
      });
      return res.status(200).json({ rules });
    } catch (error) {
      return handleRouteError(error, res, next);
    }
  });

  router.put('/:tableName/:method', async (req, res, next) => {
    const projectId = parseProjectId(req, res);
    if (!projectId) return;

    const parsed = upsertRuleSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Invalid access rule configuration',
        details: parsed.error.flatten().fieldErrors,
      });
    }

    try {
      const rule = await upsertAccessRule({
        pool,
        projectDb,
        schemaService,
        lifecycle,
        developerId: req.developer.id,
        projectId,
        tableName: req.params.tableName,
        method: req.params.method,
        mode: parsed.data.mode,
        allowedRoles: parsed.data.allowedRoles,
        ownershipColumn: parsed.data.ownershipColumn,
      });
      return res.status(200).json({ rule });
    } catch (error) {
      return handleRouteError(error, res, next);
    }
  });

  router.delete('/:tableName/:method', async (req, res, next) => {
    const projectId = parseProjectId(req, res);
    if (!projectId) return;

    try {
      const result = await deleteAccessRule({
        pool,
        developerId: req.developer.id,
        projectId,
        tableName: req.params.tableName,
        method: req.params.method,
      });
      return res.status(200).json(result);
    } catch (error) {
      return handleRouteError(error, res, next);
    }
  });

  return router;
}
