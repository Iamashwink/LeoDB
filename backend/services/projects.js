import crypto from 'node:crypto';
import { bootstrapProjectDatabase } from '../provisioner/bootstrap-project-db.js';

/**
 * Formats a Project database row into the public portal DTO without leaking DB secrets.
 */
export function formatProject(row) {
  return {
    id: row.id,
    developerId: row.developer_id,
    name: row.name,
    status: row.status,
    errorMessage: row.error_message ?? null,
    containerId: row.container_id ?? null,
    containerName: row.container_name,
    volumeName: row.volume_name,
    networkName: row.network_name,
    dbName: row.db_name,
    dbRoleName: row.db_role_name,
    publicKey: row.public_key ?? null,
    publicKeyPrefix: row.public_key_prefix ?? null,
    lastActivityAt: row.last_activity_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function generateSecretHex(bytes = 24) {
  return crypto.randomBytes(bytes).toString('hex');
}

function generatePublicKey() {
  const prefixId = crypto.randomBytes(6).toString('hex');
  const keyPrefix = `ldb_pk_${prefixId}`;
  const keyValue = `${keyPrefix}_${crypto.randomBytes(12).toString('hex')}`;
  return { keyPrefix, keyValue };
}

const PROJECT_SELECT = `
  SELECT
    p.id,
    p.developer_id,
    p.name,
    p.status,
    p.error_message,
    p.container_id,
    p.container_name,
    p.volume_name,
    p.network_name,
    p.db_name,
    p.db_role_name,
    p.last_activity_at,
    p.created_at,
    p.updated_at,
    pk.key_value AS public_key,
    pk.key_prefix AS public_key_prefix
  FROM projects p
  LEFT JOIN LATERAL (
    SELECT key_value, key_prefix
    FROM public_keys
    WHERE project_id = p.id AND active = TRUE
    ORDER BY created_at DESC
    LIMIT 1
  ) pk ON TRUE
`;

/**
 * Rotates a Project's Public Key, immediately revoking all previous Public Keys for that Project.
 */
export async function rotatePublicKeyForProject(pool, developerId, projectId) {
  const existing = await getProjectConnectionRecord(pool, developerId, projectId);
  if (!existing) {
    const err = new Error('Project not found');
    err.status = 404;
    throw err;
  }

  const { keyPrefix, keyValue } = generatePublicKey();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `UPDATE public_keys
       SET active = FALSE,
           revoked_at = COALESCE(revoked_at, NOW())
       WHERE project_id = $1 AND active = TRUE`,
      [projectId],
    );
    await client.query(
      `INSERT INTO public_keys (project_id, key_prefix, key_value, active)
       VALUES ($1, $2, $3, TRUE)`,
      [projectId, keyPrefix, keyValue],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }

  const project = await getProjectForDeveloper(pool, developerId, projectId);
  return {
    project,
    publicKey: keyValue,
    publicKeyPrefix: keyPrefix,
  };
}

/**
 * Lists all Projects owned by the authenticated Developer.
 */
export async function listProjectsForDeveloper(pool, developerId) {
  const { rows } = await pool.query(
    `${PROJECT_SELECT}
     WHERE p.developer_id = $1
     ORDER BY p.created_at DESC`,
    [developerId],
  );
  return rows.map(formatProject);
}

/**
 * Fetches a single Project owned by the authenticated Developer, or null if not found.
 */
export async function getProjectForDeveloper(pool, developerId, projectId) {
  const { rows } = await pool.query(
    `${PROJECT_SELECT}
     WHERE p.id = $1 AND p.developer_id = $2`,
    [projectId, developerId],
  );
  if (rows.length === 0) {
    return null;
  }
  return formatProject(rows[0]);
}

export const CONNECTION_COLUMNS = `
  p.id, p.developer_id, p.name, p.status, p.container_id, p.container_name,
  p.db_host, p.db_port, p.db_name, p.db_admin_user, p.db_admin_password,
  p.db_role_name, p.db_role_password, p.jwt_secret
`;

export function pickProjectConnectionRecord(row) {
  return {
    id: row.id,
    developer_id: row.developer_id,
    name: row.name,
    status: row.status,
    container_id: row.container_id,
    container_name: row.container_name,
    db_host: row.db_host,
    db_port: row.db_port,
    db_name: row.db_name,
    db_admin_user: row.db_admin_user,
    db_admin_password: row.db_admin_password,
    db_role_name: row.db_role_name,
    db_role_password: row.db_role_password,
    jwt_secret: row.jwt_secret,
  };
}

/**
 * Fetches internal connection metadata for a Developer-owned Project.
 */
export async function getProjectConnectionRecord(pool, developerId, projectId) {
  const { rows } = await pool.query(
    `SELECT ${CONNECTION_COLUMNS}
     FROM projects p
     WHERE p.id = $1 AND p.developer_id = $2`,
    [projectId, developerId],
  );
  return rows[0] || null;
}

/**
 * Verifies Developer ownership and RUNNING status for a Project before portal operations,
 * waking PAUSED Projects on demand and refreshing activity timestamps.
 */
export async function requireRunningProject(
  pool,
  developerId,
  projectId,
  actionLabel = 'manage project resources',
  { lifecycle = null } = {},
) {
  const project = await getProjectConnectionRecord(pool, developerId, projectId);
  if (!project) {
    const err = new Error('Project not found');
    err.status = 404;
    throw err;
  }
  if (project.status === 'STOPPED') {
    const err = new Error(`Project is stopped; start it before ${actionLabel}`);
    err.status = 503;
    throw err;
  }
  if (project.status === 'PAUSED' && lifecycle) {
    return lifecycle.wakeProject(project.id);
  }
  if (project.status !== 'RUNNING') {
    const err = new Error(
      `Project must be RUNNING to ${actionLabel} (current status: ${project.status})`,
    );
    err.status = 409;
    throw err;
  }
  if (lifecycle) {
    await lifecycle.touchActivity(project.id);
  }
  return project;
}

/**
 * Resolves an active Public Key record and its Project connection metadata by key prefix.
 */
export async function getProjectByPublicKeyPrefix(pool, keyPrefix) {
  const { rows } = await pool.query(
    `SELECT
       pk.id AS public_key_id,
       pk.key_value,
       ${CONNECTION_COLUMNS}
     FROM public_keys pk
     JOIN projects p ON p.id = pk.project_id
     WHERE pk.key_prefix = $1
       AND pk.active = TRUE
       AND pk.revoked_at IS NULL
     LIMIT 1`,
    [keyPrefix],
  );
  if (rows.length === 0) {
    return null;
  }
  return {
    publicKeyId: rows[0].public_key_id,
    keyValue: rows[0].key_value,
    project: pickProjectConnectionRecord(rows[0]),
  };
}

/**
 * Creates a Project record, provisions its 1:1 Project Database, and issues an initial Public Key.
 */
export async function createProject({
  pool,
  provisioner,
  config,
  developerId,
  name,
}) {
  const projectId = crypto.randomUUID();
  const shortId = projectId.replace(/-/g, '').slice(0, 12);
  const containerName = `leodb-proj-${shortId}`;
  const volumeName = `leodb-proj-vol-${shortId}`;
  const networkName = config.dockerNetworkName;
  const dbName = 'leodb_app';
  const dbAdminUser = 'postgres';
  const dbAdminPassword = generateSecretHex(16);
  const dbRoleName = `leodb_role_${shortId}`;
  const dbRolePassword = generateSecretHex(16);
  const jwtSecret = generateSecretHex(32);

  await pool.query(
    `INSERT INTO projects (
       id, developer_id, name, status, container_name, volume_name, network_name,
       db_host, db_port, db_name, db_admin_user, db_admin_password, db_role_name, db_role_password,
       jwt_secret
     )
     VALUES ($1, $2, $3, 'PROVISIONING', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
    [
      projectId,
      developerId,
      name,
      containerName,
      volumeName,
      networkName,
      containerName,
      5432,
      dbName,
      dbAdminUser,
      dbAdminPassword,
      dbRoleName,
      dbRolePassword,
      jwtSecret,
    ],
  );

  let provisioned = null;
  try {
    if (!provisioner) {
      throw new Error('Container provisioner is not configured');
    }

    provisioned = await provisioner.run({
      projectId,
      containerName,
      volumeName,
      networkName,
      dbName,
      dbAdminUser,
      dbAdminPassword,
    });

    await bootstrapProjectDatabase({
      containerId: provisioned.containerId,
      dbHost: provisioned.dbHost,
      dbPort: provisioned.dbPort,
      dbName: provisioned.dbName,
      dbAdminUser: provisioned.dbAdminUser,
      dbAdminPassword: provisioned.dbAdminPassword,
      dbRoleName,
      dbRolePassword,
      provisioner,
    });

    const { keyPrefix, keyValue } = generatePublicKey();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE projects
         SET status = 'RUNNING',
             error_message = NULL,
             container_id = $2,
             db_host = $3,
             db_port = $4,
             db_name = $5,
             db_admin_user = $6,
             db_admin_password = $7,
             updated_at = NOW(),
             last_activity_at = NOW()
         WHERE id = $1`,
        [
          projectId,
          provisioned.containerId,
          provisioned.dbHost,
          provisioned.dbPort,
          provisioned.dbName,
          provisioned.dbAdminUser,
          provisioned.dbAdminPassword,
        ],
      );
      await client.query(
        `INSERT INTO public_keys (project_id, key_prefix, key_value, active)
         VALUES ($1, $2, $3, TRUE)`,
        [projectId, keyPrefix, keyValue],
      );
      await client.query('COMMIT');
    } catch (txError) {
      await client.query('ROLLBACK');
      throw txError;
    } finally {
      client.release();
    }

    return await getProjectForDeveloper(pool, developerId, projectId);
  } catch (error) {
    if (provisioned?.containerId && provisioner?.remove) {
      try {
        await provisioner.remove(provisioned.containerId, {
          removeVolume: true,
          volumeName,
          dbName: provisioned.dbName,
        });
      } catch {
        // Best-effort cleanup; preserve original provisioning error.
      }
    }

    await pool.query(
      `UPDATE projects
       SET status = 'ERROR',
           error_message = $2,
           updated_at = NOW()
       WHERE id = $1`,
      [projectId, error.message],
    );

    const failedProject = await getProjectForDeveloper(pool, developerId, projectId);
    const wrapped = new Error(error.message);
    wrapped.project = failedProject;
    wrapped.cause = error;
    throw wrapped;
  }
}
