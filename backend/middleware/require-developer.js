import { decodeJwtPayloadUnsafe } from '../auth/jwt.js';
import {
  SESSION_COOKIE_NAME,
  findDeveloperBySessionToken,
  parseCookies,
} from '../auth/session.js';

/**
 * Rejects requests carrying End User JWTs or Bearer Authorization headers on management portal endpoints.
 */
export function rejectEndUserTokensOnPortal(req, res, next) {
  const authHeader = req.get('authorization');
  if (typeof authHeader === 'string' && authHeader.trim().length > 0) {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (match) {
      const claims = decodeJwtPayloadUnsafe(match[1].trim());
      if (claims?.type === 'end_user') {
        return res.status(403).json({
          error: 'End User tokens cannot access the management portal',
        });
      }
    }
    return res.status(401).json({
      error: 'Management portal requires a Developer session cookie',
    });
  }
  return next();
}

/**
 * Rejects unauthenticated requests to protected portal endpoints with 401.
 */
export function createRequireDeveloper({ pool }) {
  return async function requireDeveloper(req, res, next) {
    const authHeader = req.get('authorization');
    if (typeof authHeader === 'string' && authHeader.trim().length > 0) {
      return rejectEndUserTokensOnPortal(req, res, next);
    }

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
