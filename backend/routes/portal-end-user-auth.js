import express from 'express';
import { z } from 'zod';
import { createRequireDeveloper } from '../middleware/require-developer.js';
import {
  createEndUserRoleForProject,
  listEndUserRolesForProject,
  listEndUsersForProject,
  updateEndUserRoleForProject,
} from '../services/portal-end-user-auth.js';

const uuidSchema = z.string().uuid();

const roleNameSchema = z
  .string()
  .trim()
  .regex(
    /^[a-z][a-z0-9_-]{1,49}$/,
    'Role name must be 2-50 lowercase alphanumeric characters, underscores, or hyphens starting with a letter',
  );

const createRoleSchema = z.object({
  name: roleNameSchema,
  description: z.string().trim().max(240).optional(),
});

const updateUserRoleSchema = z.object({
  role: roleNameSchema,
});

/**
 * Mounts Developer portal End User & role management routes (`/portal/projects/:projectId/auth/*`).
 */
export function createPortalEndUserAuthRouter({
  pool,
  projectDb,
  lifecycle = null,
}) {
  const router = express.Router({ mergeParams: true });
  const requireDeveloper = createRequireDeveloper({ pool });

  router.use(requireDeveloper);

  function parseUuidParam(value, label, res) {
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

  router.get('/users', async (req, res, next) => {
    const projectId = parseUuidParam(req.params.projectId, 'project ID', res);
    if (!projectId) return;

    try {
      const result = await listEndUsersForProject({
        pool,
        projectDb,
        lifecycle,
        developerId: req.developer.id,
        projectId,
        limit: req.query.limit,
        offset: req.query.offset,
        search: req.query.search,
      });
      return res.status(200).json(result);
    } catch (error) {
      return handleRouteError(error, res, next);
    }
  });

  router.get('/roles', async (req, res, next) => {
    const projectId = parseUuidParam(req.params.projectId, 'project ID', res);
    if (!projectId) return;

    try {
      const roles = await listEndUserRolesForProject({
        pool,
        projectDb,
        lifecycle,
        developerId: req.developer.id,
        projectId,
      });
      return res.status(200).json({ roles });
    } catch (error) {
      return handleRouteError(error, res, next);
    }
  });

  router.post('/roles', async (req, res, next) => {
    const projectId = parseUuidParam(req.params.projectId, 'project ID', res);
    if (!projectId) return;

    const parsed = createRoleSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Invalid role definition',
        details: parsed.error.flatten().fieldErrors,
      });
    }

    try {
      const role = await createEndUserRoleForProject({
        pool,
        projectDb,
        lifecycle,
        developerId: req.developer.id,
        projectId,
        name: parsed.data.name,
        description: parsed.data.description,
      });
      return res.status(201).json({ role });
    } catch (error) {
      return handleRouteError(error, res, next);
    }
  });

  router.patch('/users/:userId/role', async (req, res, next) => {
    const projectId = parseUuidParam(req.params.projectId, 'project ID', res);
    if (!projectId) return;
    const userId = parseUuidParam(req.params.userId, 'user ID', res);
    if (!userId) return;

    const parsed = updateUserRoleSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Invalid role input',
        details: parsed.error.flatten().fieldErrors,
      });
    }

    try {
      const user = await updateEndUserRoleForProject({
        pool,
        projectDb,
        lifecycle,
        developerId: req.developer.id,
        projectId,
        userId,
        role: parsed.data.role,
      });
      return res.status(200).json({ user });
    } catch (error) {
      return handleRouteError(error, res, next);
    }
  });

  return router;
}
