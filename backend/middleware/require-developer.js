import {
  SESSION_COOKIE_NAME,
  findDeveloperBySessionToken,
  parseCookies,
} from '../auth/session.js';

/**
 * Rejects unauthenticated requests to protected portal endpoints with 401.
 */
export function createRequireDeveloper({ pool }) {
  return async function requireDeveloper(req, res, next) {
    try {
      const cookies = parseCookies(req.headers.cookie);
      const token = cookies[SESSION_COOKIE_NAME];
      const developer = await findDeveloperBySessionToken(pool, token);
      if (!developer) {
        return res.status(401).json({ error: 'Authentication required' });
      }
      req.developer = developer;
      req.sessionToken = token;
      return next();
    } catch (error) {
      return next(error);
    }
  };
}
