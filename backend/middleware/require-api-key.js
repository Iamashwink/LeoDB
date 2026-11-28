import crypto from 'node:crypto';
import { getProjectByPublicKeyPrefix } from '../services/projects.js';

function parsePublicKeyPrefix(apiKey) {
  if (typeof apiKey !== 'string') return null;
  const trimmed = apiKey.trim();
  if (!trimmed.startsWith('ldb_pk_')) return null;
  const parts = trimmed.split('_');
  if (parts.length !== 4 || !parts[2] || !parts[3]) {
    return null;
  }
  return `${parts[0]}_${parts[1]}_${parts[2]}`;
}

function timingSafeMatch(expected, actual) {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

/**
 * Middleware that resolves the target Project from the `x-api-key` header in O(1) via key_prefix.
 */
export function createRequireApiKey({ pool }) {
  return async function requireApiKey(req, res, next) {
    const rawHeader = req.get('x-api-key');
    const apiKey = typeof rawHeader === 'string' ? rawHeader.trim() : '';
    const keyPrefix = parsePublicKeyPrefix(apiKey);
    if (!keyPrefix) {
      return res.status(401).json({ error: 'Missing or invalid x-api-key header' });
    }

    try {
      const record = await getProjectByPublicKeyPrefix(pool, keyPrefix);
      if (!record || !timingSafeMatch(record.keyValue, apiKey)) {
        return res.status(401).json({ error: 'Invalid API key' });
      }

      const { project } = record;
      if (project.status === 'STOPPED') {
        return res.status(503).json({ error: 'Project is stopped' });
      }
      if (project.status !== 'RUNNING') {
        return res.status(503).json({
          error: `Project is unavailable (status: ${project.status})`,
        });
      }

      req.apiKey = {
        type: 'public',
        id: record.publicKeyId,
        prefix: keyPrefix,
      };
      req.project = project;

      return next();
    } catch (error) {
      return next(error);
    }
  };
}
