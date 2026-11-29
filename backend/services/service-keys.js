import crypto from 'node:crypto';
import {
  CONNECTION_COLUMNS,
  getProjectConnectionRecord,
  pickProjectConnectionRecord,
} from './projects.js';

export const SERVICE_KEY_METHODS = ['GET', 'POST', 'PATCH', 'DELETE'];
const VALID_METHODS_SET = new Set(SERVICE_KEY_METHODS);

function createServiceKeyError(message, status) {
  const err = new Error(message);
  err.status = status;
  return err;
}

/**
 * Computes the SHA-256 hex digest of a raw Service Key for storage and O(1) verification.
 */
export function hashServiceKey(rawKey) {
  return crypto.createHash('sha256').update(rawKey, 'utf8').digest('hex');
}

function generateServiceKeySecret() {
  const prefixId = crypto.randomBytes(6).toString('hex');
  const keyPrefix = `ldb_sk_${prefixId}`;
  const rawKey = `${keyPrefix}_${crypto.randomBytes(24).toString('hex')}`;
  const keyHash = hashServiceKey(rawKey);
  return { keyPrefix, rawKey, keyHash };
}

/**
 * Normalizes and deduplicates table/method scopes, enforcing valid table identifiers and HTTP methods.
 */
export function normalizeServiceKeyScopes(fullAccess, rawScopes = []) {
  if (fullAccess) {
    return [];
  }

  if (!Array.isArray(rawScopes) || rawScopes.length === 0) {
    throw createServiceKeyError(
      'Scoped Service Keys must grant at least one table scope or enable fullAccess',
      400,
    );
  }

  const byTable = new Map();
  for (const entry of rawScopes) {
    const table = typeof entry?.table === 'string' ? entry.table.trim() : '';
    if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(table)) {
      throw createServiceKeyError(`Invalid table scope name "${entry?.table ?? ''}"`, 400);
    }

    const methods = Array.isArray(entry?.methods) ? entry.methods : [];
    if (methods.length === 0) {
      throw createServiceKeyError(`Scope for table "${table}" must include at least one HTTP method`, 400);
    }

    if (!byTable.has(table)) {
      byTable.set(table, new Set());
    }
    const methodSet = byTable.get(table);

    for (const rawMethod of methods) {
      const upper = typeof rawMethod === 'string' ? rawMethod.trim().toUpperCase() : '';
      if (!VALID_METHODS_SET.has(upper)) {
        throw createServiceKeyError(
          `Invalid HTTP method "${rawMethod}"; expected one of ${SERVICE_KEY_METHODS.join(', ')}`,
          400,
        );
      }
      methodSet.add(upper);
    }
  }

  const normalized = [];
  for (const [table, methodSet] of byTable.entries()) {
    const orderedMethods = SERVICE_KEY_METHODS.filter((m) => methodSet.has(m));
    normalized.push({ table, methods: orderedMethods });
  }
  return normalized;
}

function formatServiceKey(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    keyPrefix: row.key_prefix,
    fullAccess: Boolean(row.full_access),
    scopes: Array.isArray(row.scopes) ? row.scopes : [],
    active: Boolean(row.active),
    createdAt: row.created_at,
    revokedAt: row.revoked_at ?? null,
  };
}

const SERVICE_KEY_COLUMNS = `
  id, project_id, name, key_prefix, full_access, scopes, active, created_at, revoked_at
`;

async function requireOwnedProject(pool, developerId, projectId) {
  const project = await getProjectConnectionRecord(pool, developerId, projectId);
  if (!project) {
    throw createServiceKeyError('Project not found', 404);
  }
  return project;
}

async function insertServiceKeyRecord(queryable, { projectId, name, fullAccess, scopes }) {
  const { keyPrefix, rawKey, keyHash } = generateServiceKeySecret();
  const { rows } = await queryable.query(
    `INSERT INTO service_keys (project_id, name, key_prefix, key_hash, full_access, scopes, active)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, TRUE)
     RETURNING ${SERVICE_KEY_COLUMNS}`,
    [projectId, name, keyPrefix, keyHash, Boolean(fullAccess), JSON.stringify(scopes)],
  );
  return {
    serviceKey: formatServiceKey(rows[0]),
    rawKey,
  };
}

async function markServiceKeyRevoked(queryable, keyId, projectId) {
  const { rows } = await queryable.query(
    `UPDATE service_keys
     SET active = FALSE,
         revoked_at = COALESCE(revoked_at, NOW())
     WHERE id = $1 AND project_id = $2
     RETURNING ${SERVICE_KEY_COLUMNS}`,
    [keyId, projectId],
  );
  return rows[0] || null;
}

/**
 * Lists Service Key metadata for a Developer-owned Project without exposing secrets or hashes.
 */
export async function listServiceKeysForProject({ pool, developerId, projectId }) {
  await requireOwnedProject(pool, developerId, projectId);

  const { rows } = await pool.query(
    `SELECT ${SERVICE_KEY_COLUMNS}
     FROM service_keys
     WHERE project_id = $1
     ORDER BY created_at DESC`,
    [projectId],
  );
  return rows.map(formatServiceKey);
}

/**
 * Creates a named Service Key, stores only its SHA-256 hash, and returns the raw secret once.
 */
export async function createServiceKey({
  pool,
  developerId,
  projectId,
  name,
  fullAccess = false,
  scopes = [],
}) {
  await requireOwnedProject(pool, developerId, projectId);
  const normalizedScopes = normalizeServiceKeyScopes(Boolean(fullAccess), scopes);
  return insertServiceKeyRecord(pool, {
    projectId,
    name: name.trim(),
    fullAccess,
    scopes: normalizedScopes,
  });
}

/**
 * Rotates an active Service Key by issuing a replacement with identical scopes and revoking the old key.
 */
export async function rotateServiceKey({ pool, developerId, projectId, keyId }) {
  await requireOwnedProject(pool, developerId, projectId);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: existingRows } = await client.query(
      `SELECT ${SERVICE_KEY_COLUMNS}
       FROM service_keys
       WHERE id = $1 AND project_id = $2
       FOR UPDATE`,
      [keyId, projectId],
    );

    if (existingRows.length === 0) {
      throw createServiceKeyError('Service key not found', 404);
    }

    const oldKey = existingRows[0];
    if (!oldKey.active || oldKey.revoked_at !== null) {
      throw createServiceKeyError('Cannot rotate a revoked service key', 409);
    }

    await markServiceKeyRevoked(client, keyId, projectId);

    const created = await insertServiceKeyRecord(client, {
      projectId,
      name: oldKey.name,
      fullAccess: Boolean(oldKey.full_access),
      scopes: Array.isArray(oldKey.scopes) ? oldKey.scopes : [],
    });

    await client.query('COMMIT');
    return {
      ...created,
      revokedKeyId: keyId,
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Revokes an existing Service Key so subsequent data-plane requests are rejected with 403.
 */
export async function revokeServiceKey({ pool, developerId, projectId, keyId }) {
  await requireOwnedProject(pool, developerId, projectId);

  const updated = await markServiceKeyRevoked(pool, keyId, projectId);
  if (!updated) {
    throw createServiceKeyError('Service key not found', 404);
  }

  return formatServiceKey(updated);
}

/**
 * Resolves a Service Key record (active or revoked) and its Project connection metadata by key_prefix.
 */
export async function getProjectByServiceKeyPrefix(pool, keyPrefix) {
  const { rows } = await pool.query(
    `SELECT
       sk.id AS service_key_id,
       sk.name AS service_key_name,
       sk.key_hash,
       sk.full_access,
       sk.scopes,
       sk.active,
       sk.revoked_at,
       ${CONNECTION_COLUMNS}
     FROM service_keys sk
     JOIN projects p ON p.id = sk.project_id
     WHERE sk.key_prefix = $1
     LIMIT 1`,
    [keyPrefix],
  );

  if (rows.length === 0) {
    return null;
  }

  const row = rows[0];
  return {
    serviceKeyId: row.service_key_id,
    name: row.service_key_name,
    keyHash: row.key_hash,
    fullAccess: Boolean(row.full_access),
    scopes: Array.isArray(row.scopes) ? row.scopes : [],
    active: Boolean(row.active),
    revokedAt: row.revoked_at ?? null,
    project: pickProjectConnectionRecord(row),
  };
}
