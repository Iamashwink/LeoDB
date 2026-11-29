import express from 'express';
import { z } from 'zod';
import { createRequireDeveloper } from '../middleware/require-developer.js';
import {
  createProject,
  getProjectForDeveloper,
  listProjectsForDeveloper,
  rotatePublicKeyForProject,
} from '../services/projects.js';

const createProjectSchema = z.object({
  name: z.string().trim().min(1, 'Project name is required').max(120),
});

const uuidSchema = z.string().uuid();

/**
 * Mounts Developer portal Project management routes (`/portal/projects/*`).
 */
export function createPortalProjectsRouter({ pool, provisioner, config }) {
  const router = express.Router();
  const requireDeveloper = createRequireDeveloper({ pool });

  router.use(requireDeveloper);

  router.get('/', async (req, res, next) => {
    try {
      const projects = await listProjectsForDeveloper(pool, req.developer.id);
      return res.status(200).json({ projects });
    } catch (error) {
      return next(error);
    }
  });

  router.post('/', async (req, res, next) => {
    const parsed = createProjectSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Invalid project input',
        details: parsed.error.flatten().fieldErrors,
      });
    }

    try {
      const project = await createProject({
        pool,
        provisioner,
        config,
        developerId: req.developer.id,
        name: parsed.data.name,
      });
      return res.status(201).json({ project });
    } catch (error) {
      if (error.project) {
        return res.status(502).json({
          error: `Project database provisioning failed: ${error.message}`,
          project: error.project,
        });
      }
      return next(error);
    }
  });

  router.get('/:projectId', async (req, res, next) => {
    const parsedId = uuidSchema.safeParse(req.params.projectId);
    if (!parsedId.success) {
      return res.status(400).json({ error: 'Invalid project ID' });
    }

    try {
      const project = await getProjectForDeveloper(
        pool,
        req.developer.id,
        parsedId.data,
      );
      if (!project) {
        return res.status(404).json({ error: 'Project not found' });
      }
      return res.status(200).json({ project });
    } catch (error) {
      return next(error);
    }
  });

  router.post('/:projectId/public-key/rotate', async (req, res, next) => {
    const parsedId = uuidSchema.safeParse(req.params.projectId);
    if (!parsedId.success) {
      return res.status(400).json({ error: 'Invalid project ID' });
    }

    try {
      const result = await rotatePublicKeyForProject(
        pool,
        req.developer.id,
        parsedId.data,
      );
      return res.status(200).json(result);
    } catch (error) {
      if (error?.status) {
        return res.status(error.status).json({ error: error.message });
      }
      return next(error);
    }
  });

  return router;
}
