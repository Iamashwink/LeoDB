import express from 'express';
import { z } from 'zod';
import { hashPassword, verifyPassword } from '../auth/password.js';
import {
  SESSION_COOKIE_NAME,
  clearSessionCookie,
  createDeveloperSession,
  formatDeveloper,
  parseCookies,
  revokeDeveloperSession,
  setSessionCookie,
} from '../auth/session.js';
import { createRequireDeveloper } from '../middleware/require-developer.js';

const registerSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(120),
  email: z.string().trim().toLowerCase().email('Valid email is required'),
  password: z.string().min(8, 'Password must be at least 8 characters').max(200),
});

const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email('Valid email is required'),
  password: z.string().min(1, 'Password is required').max(200),
});

/**
 * Mounts Developer portal authentication routes (`/portal/auth/*`).
 */
export function createPortalAuthRouter({ pool, config }) {
  const router = express.Router();
  const requireDeveloper = createRequireDeveloper({ pool });

  async function issueSession(res, developerId) {
    const { token } = await createDeveloperSession(
      pool,
      developerId,
      config.sessionTtlHours,
    );
    setSessionCookie(res, token, {
      ttlHours: config.sessionTtlHours,
      secure: config.cookieSecure,
    });
  }

  router.post('/register', async (req, res, next) => {
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Invalid registration input',
        details: parsed.error.flatten().fieldErrors,
      });
    }

    const { name, email, password } = parsed.data;
    try {
      const passwordHash = await hashPassword(password);
      const { rows } = await pool.query(
        `INSERT INTO developers (name, email, password_hash)
         VALUES ($1, $2, $3)
         RETURNING id, email, name, created_at`,
        [name, email, passwordHash],
      );

      const developer = formatDeveloper(rows[0]);
      await issueSession(res, developer.id);

      return res.status(201).json({ developer });
    } catch (error) {
      if (error.code === '23505') {
        return res.status(409).json({ error: 'A developer with this email already exists' });
      }
      return next(error);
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

    const { email, password } = parsed.data;
    try {
      const { rows } = await pool.query(
        `SELECT id, email, name, password_hash, created_at
         FROM developers
         WHERE email = $1`,
        [email],
      );

      if (rows.length === 0) {
        return res.status(401).json({ error: 'Invalid email or password' });
      }

      const row = rows[0];
      const valid = await verifyPassword(password, row.password_hash);
      if (!valid) {
        return res.status(401).json({ error: 'Invalid email or password' });
      }

      const developer = formatDeveloper(row);
      await issueSession(res, developer.id);

      return res.status(200).json({ developer });
    } catch (error) {
      return next(error);
    }
  });

  router.post('/logout', async (req, res, next) => {
    try {
      const cookies = parseCookies(req.headers.cookie);
      const token = cookies[SESSION_COOKIE_NAME];
      await revokeDeveloperSession(pool, token);
      clearSessionCookie(res, { secure: config.cookieSecure });
      return res.status(204).end();
    } catch (error) {
      return next(error);
    }
  });

  router.get('/me', requireDeveloper, (req, res) => {
    res.status(200).json({ developer: req.developer });
  });

  return router;
}
