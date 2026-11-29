import express from 'express';
import { z } from 'zod';
import { createRequireDeveloper } from '../middleware/require-developer.js';

const uuidSchema = z.string().uuid();

const executeSqlSchema = z.object({
  sql: z.string().refine((val) => val.trim().length > 0, {
    message: 'SQL query is required',
  }),
});

/**
 * Mounts Guarded Portal SQL Editor routes under `/portal/projects/:projectId/sql`.
 */
export function createProjectSqlRouter({ pool, schemaService }) {
  const router = express.Router({ mergeParams: true });
  const requireDeveloper = createRequireDeveloper({ pool });

  router.use(requireDeveloper);

  router.post('/', async (req, res, next) => {
    const projectParsed = uuidSchema.safeParse(req.params.projectId);
    if (!projectParsed.success) {
      return res.status(400).json({ error: 'Invalid project ID' });
    }

    const bodyParsed = executeSqlSchema.safeParse(req.body);
    if (!bodyParsed.success) {
      return res.status(400).json({
        error: 'Invalid SQL execution request',
        details: bodyParsed.error.flatten().fieldErrors,
      });
    }

    try {
      const result = await schemaService.executeSql({
        developerId: req.developer.id,
        projectId: projectParsed.data,
        sql: bodyParsed.data.sql,
      });
      return res.status(200).json(result);
    } catch (error) {
      if (error?.status) {
        const payload = { error: error.message };
        if (error.pgCode) payload.pgCode = error.pgCode;
        if (error.pgDetail) payload.detail = error.pgDetail;
        if (error.pgHint) payload.hint = error.pgHint;
        if (error.pgPosition) payload.position = error.pgPosition;
        return res.status(error.status).json(payload);
      }
      return next(error);
    }
  });

  return router;
}
