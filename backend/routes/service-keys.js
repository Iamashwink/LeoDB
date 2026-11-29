import express from 'express';
import { z } from 'zod';
import { createRequireDeveloper } from '../middleware/require-developer.js';
import {
  createServiceKey,
  listServiceKeysForProject,
  revokeServiceKey,
  rotateServiceKey,
} from '../services/service-keys.js';

const uuidSchema = z.string().uuid();

const scopeEntrySchema = z.object({
  table: z.string().trim().min(1),
  methods: z.array(z.string().trim().min(1)).min(1),
});

const createServiceKeySchema = z.object({
  name: z.string().trim().min(1, 'Service key name is required').max(120),
  fullAccess: z.boolean().optional().default(false),
  scopes: z.array(scopeEntrySchema).optional().default([]),
});

/**
 * Mounts Developer portal Service Key management routes (`/portal/projects/:projectId/keys/*`).
 */
export function createProjectServiceKeysRouter({ pool }) {
  const router = express.Router({ mergeParams: true });
  const requireDeveloper = createRequireDeveloper({ pool });

  router.use(requireDeveloper);

  function parseUuid(value, label, res) {
    const parsed = uuidSchema.safeParse(value);
    if (!parsed.success) {
      res.status(400).json({ error: `Invalid ${label}` });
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
    const projectId = parseUuid(req.params.projectId, 'project ID', res);
    if (!projectId) return;

    try {
      const serviceKeys = await listServiceKeysForProject({
        pool,
        developerId: req.developer.id,
        projectId,
      });
      return res.status(200).json({ serviceKeys });
    } catch (error) {
      return handleRouteError(error, res, next);
    }
  });

  router.post('/', async (req, res, next) => {
    const projectId = parseUuid(req.params.projectId, 'project ID', res);
    if (!projectId) return;

    const parsed = createServiceKeySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Invalid service key configuration',
        details: parsed.error.flatten().fieldErrors,
      });
    }

    try {
      const result = await createServiceKey({
        pool,
        developerId: req.developer.id,
        projectId,
        name: parsed.data.name,
        fullAccess: parsed.data.fullAccess,
        scopes: parsed.data.scopes,
      });
      return res.status(201).json(result);
    } catch (error) {
      return handleRouteError(error, res, next);
    }
  });

  router.post('/:keyId/rotate', async (req, res, next) => {
    const projectId = parseUuid(req.params.projectId, 'project ID', res);
    if (!projectId) return;
    const keyId = parseUuid(req.params.keyId, 'service key ID', res);
    if (!keyId) return;

    try {
      const result = await rotateServiceKey({
        pool,
        developerId: req.developer.id,
        projectId,
        keyId,
      });
      return res.status(200).json(result);
    } catch (error) {
      return handleRouteError(error, res, next);
    }
  });

  router.post('/:keyId/revoke', async (req, res, next) => {
    const projectId = parseUuid(req.params.projectId, 'project ID', res);
    if (!projectId) return;
    const keyId = parseUuid(req.params.keyId, 'service key ID', res);
    if (!keyId) return;

    try {
      const serviceKey = await revokeServiceKey({
        pool,
        developerId: req.developer.id,
        projectId,
        keyId,
      });
      return res.status(200).json({ serviceKey });
    } catch (error) {
      return handleRouteError(error, res, next);
    }
  });

  return router;
}
