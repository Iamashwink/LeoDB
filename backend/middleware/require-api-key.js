import crypto from 'node:crypto';
import { getProjectByPublicKeyPrefix } from '../services/projects.js';
import {
  getProjectByServiceKeyPrefix,
  hashServiceKey,
} from '../services/service-keys.js';

function parsePrefixedApiKey(apiKey) {
  if (typeof apiKey !== 'string') return null;
  const trimmed = apiKey.trim();
  const parts = trimmed.split('_');
  if (parts.length !== 4 || parts[0] !== 'ldb' || !parts[2] || !parts[3]) {
    return null;
  }
  if (parts[1] !== 'pk' && parts[1] !== 'sk') {
    return null;
  }
  return {
    kind: parts[1] === 'pk' ? 'public' : 'service',
    keyPrefix: `${parts[0]}_${parts[1]}_${parts[2]}`,
    rawKey: trimmed,
  };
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
 * Validates the key before waking PAUSED Projects and blocks STOPPED Projects with 503.
 */
export function createRequireApiKey({ pool, lifecycle = null }) {
  return async function requireApiKey(req, res, next) {
    const rawHeader = req.get('x-api-key');
    const parsed = parsePrefixedApiKey(rawHeader);
    if (!parsed) {
      return res.status(401).json({ error: 'Missing or invalid x-api-key header' });
    }

    try {
      let project = null;
      if (parsed.kind === 'public') {
        const record = await getProjectByPublicKeyPrefix(pool, parsed.keyPrefix);
        if (!record || !timingSafeMatch(record.keyValue, parsed.rawKey)) {
          return res.status(401).json({ error: 'Invalid API key' });
        }
        project = record.project;
        req.apiKey = {
          type: 'public',
          id: record.publicKeyId,
          prefix: parsed.keyPrefix,
        };
      } else {
        const record = await getProjectByServiceKeyPrefix(pool, parsed.keyPrefix);
        const incomingHash = hashServiceKey(parsed.rawKey);
        if (!record || !timingSafeMatch(record.keyHash, incomingHash)) {
          return res.status(401).json({ error: 'Invalid API key' });
        }
        if (!record.active || record.revokedAt !== null) {
          return res.status(403).json({ error: 'Service key has been revoked' });
        }
        project = record.project;
        req.apiKey = {
          type: 'service',
          id: record.serviceKeyId,
          name: record.name,
          prefix: parsed.keyPrefix,
          fullAccess: record.fullAccess,
          scopes: record.scopes,
        };
      }

      if (project.status === 'STOPPED') {
        return res.status(503).json({ error: 'Project is stopped' });
      }
      if (project.status === 'PAUSED') {
        if (!lifecycle) {
          return res.status(503).json({ error: 'Project is paused' });
        }
        try {
          project = await lifecycle.wakeProject(project.id);
        } catch (wakeError) {
          return res
            .status(wakeError?.status || 503)
            .json({ error: wakeError?.message || 'Project is unavailable' });
        }
      } else if (project.status === 'RUNNING') {
        if (lifecycle) {
          await lifecycle.touchActivity(project.id);
        }
      } else {
        return res.status(503).json({
          error: `Project is unavailable (status: ${project.status})`,
        });
      }

      req.project = project;

      return next();
    } catch (error) {
      return next(error);
    }
  };
}
