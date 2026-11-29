import express from 'express';
import { z } from 'zod';
import { createRequireApiKey } from '../middleware/require-api-key.js';
import {
  loginEndUser,
  refreshEndUserSession,
  signupEndUser,
} from '../services/end-user-auth.js';

const signupSchema = z.object({
  email: z.string().trim().toLowerCase().email('Valid email is required'),
  password: z.string().min(8, 'Password must be at least 8 characters').max(200),
  metadata: z.record(z.unknown()).optional(),
});

const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email('Valid email is required'),
  password: z.string().min(1, 'Password is required').max(200),
});

const refreshSchema = z.object({
  refreshToken: z.string().trim().min(1, 'Refresh token is required').max(512),
});

/**
 * Mounts per-Project End User authentication endpoints (`/auth/*`), routed by `x-api-key`.
 */
export function createEndUserAuthRouter({
  pool,
  projectDb,
  config,
  lifecycle = null,
}) {
  const router = express.Router();
  const requireApiKey = createRequireApiKey({ pool, lifecycle });

  router.use(requireApiKey);
  router.use((req, res, next) => {
    if (req.apiKey?.type === 'service' && !req.apiKey.fullAccess) {
      return res.status(403).json({
        error: 'Scoped service keys cannot access End User authentication endpoints',
      });
    }
    return next();
  });

  function handleRouteError(error, res, next) {
    if (error?.status) {
      return res.status(error.status).json({ error: error.message });
    }
    return next(error);
  }

  router.post('/signup', async (req, res, next) => {
    const parsed = signupSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Invalid signup input',
        details: parsed.error.flatten().fieldErrors,
      });
    }

    try {
      const result = await signupEndUser({
        projectDb,
        project: req.project,
        config,
        email: parsed.data.email,
        password: parsed.data.password,
        metadata: parsed.data.metadata,
      });
      return res.status(201).json(result);
    } catch (error) {
      return handleRouteError(error, res, next);
    }
  });

  router.post('/login', async (req, res, next) => {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Invalid login input',
        details: parsed.error.flatten().fieldErrors,
      });
    }

    try {
      const result = await loginEndUser({
        projectDb,
        project: req.project,
        config,
        email: parsed.data.email,
        password: parsed.data.password,
      });
      return res.status(200).json(result);
    } catch (error) {
      return handleRouteError(error, res, next);
    }
  });

  router.post('/refresh', async (req, res, next) => {
    const parsed = refreshSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Invalid refresh input',
        details: parsed.error.flatten().fieldErrors,
      });
    }

    try {
      const result = await refreshEndUserSession({
        projectDb,
        project: req.project,
        config,
        refreshToken: parsed.data.refreshToken,
      });
      return res.status(200).json(result);
    } catch (error) {
      return handleRouteError(error, res, next);
    }
  });

  router.use((_req, res) => {
    res.status(404).json({ error: 'Auth endpoint not found' });
  });

  return router;
}
