import crypto from 'node:crypto';
import { signJwt } from '../auth/jwt.js';
import { hashPassword, verifyPassword } from '../auth/password.js';

/**
 * Formats a Project `auth.users` row into a safe End User DTO without credentials.
 */
export function formatEndUser(row) {
  return {
    id: row.id,
    email: row.email,
    role: row.role,
    metadata: row.metadata ?? {},
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Hashes a raw End User refresh token for storage in `auth.refresh_tokens`.
 */
export function hashRefreshToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function createAuthError(message, status) {
  const err = new Error(message);
  err.status = status;
  return err;
}

/**
 * Issues a signed End User access JWT and a persisted refresh token inside an open transaction.
 */
async function issueEndUserSession(client, project, userRow, config) {
  const refreshToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashRefreshToken(refreshToken);
  const expiresAt = new Date(
    Date.now() + config.endUserRefreshTtlHours * 60 * 60 * 1000,
  );

  const { rows: tokenRows } = await client.query(
    `INSERT INTO auth.refresh_tokens (user_id, token_hash, expires_at)
     VALUES ($1, $2, $3)
     RETURNING id`,
    [userRow.id, tokenHash, expiresAt],
  );

  const accessToken = signJwt(
    {
      sub: userRow.id,
      email: userRow.email,
      role: userRow.role,
      aud: project.id,
      type: 'end_user',
    },
    project.jwt_secret,
    { ttlSeconds: config.endUserJwtTtlSeconds },
  );

  return {
    refreshTokenId: tokenRows[0].id,
    payload: {
      user: formatEndUser(userRow),
      accessToken,
      refreshToken,
      tokenType: 'Bearer',
      expiresIn: Math.floor(config.endUserJwtTtlSeconds),
    },
  };
}

/**
 * Registers a new End User in the target Project Database's `auth.users` table.
 */
export async function signupEndUser({ projectDb, project, config, email, password, metadata }) {
  const passwordHash = await hashPassword(password);

  try {
    return await projectDb.withTransaction(
      project,
      async (client) => {
        const { rows } = await client.query(
          `INSERT INTO auth.users (email, password_hash, role, metadata)
           VALUES ($1, $2, 'authenticated', $3::jsonb)
           RETURNING id, email, role, metadata, created_at, updated_at`,
          [email, passwordHash, JSON.stringify(metadata ?? {})],
        );

        const { payload } = await issueEndUserSession(client, project, rows[0], config);
        return payload;
      },
      { asAdmin: true },
    );
  } catch (error) {
    if (error.pgCode === '23505') {
      throw createAuthError('An account with this email already exists', 409);
    }
    throw error;
  }
}

/**
 * Authenticates an End User by email and password against the Project Database's `auth.users`.
 */
export async function loginEndUser({ projectDb, project, config, email, password }) {
  const { rows } = await projectDb.query(
    project,
    `SELECT id, email, password_hash, role, metadata, created_at, updated_at
     FROM auth.users
     WHERE email = $1`,
    [email],
    { asAdmin: true },
  );

  if (rows.length === 0) {
    throw createAuthError('Invalid email or password', 401);
  }

  const userRow = rows[0];
  const valid = await verifyPassword(password, userRow.password_hash);
  if (!valid) {
    throw createAuthError('Invalid email or password', 401);
  }

  return projectDb.withTransaction(
    project,
    async (client) => {
      const { payload } = await issueEndUserSession(client, project, userRow, config);
      return payload;
    },
    { asAdmin: true },
  );
}

/**
 * Rotates an End User refresh token, revoking active tokens on replay and re-issuing role-bearing JWTs.
 */
export async function refreshEndUserSession({ projectDb, project, config, refreshToken }) {
  const tokenHash = hashRefreshToken(refreshToken);

  const outcome = await projectDb.withTransaction(
    project,
    async (client) => {
      const { rows: tokenRows } = await client.query(
        `SELECT id, user_id, expires_at, revoked_at, replaced_by_id
         FROM auth.refresh_tokens
         WHERE token_hash = $1
         FOR UPDATE`,
        [tokenHash],
      );

      if (tokenRows.length === 0) {
        return { rejected: 'Invalid refresh token' };
      }

      const tokenRow = tokenRows[0];
      // Check expiry before revocation so retrying an expired token does not invalidate active sessions.
      if (new Date(tokenRow.expires_at).getTime() <= Date.now()) {
        await client.query(
          `UPDATE auth.refresh_tokens
           SET revoked_at = COALESCE(revoked_at, NOW())
           WHERE id = $1`,
          [tokenRow.id],
        );
        return { rejected: 'Refresh token has expired' };
      }

      if (tokenRow.revoked_at !== null) {
        await client.query(
          `UPDATE auth.refresh_tokens
           SET revoked_at = NOW()
           WHERE user_id = $1 AND revoked_at IS NULL`,
          [tokenRow.user_id],
        );
        return { rejected: 'Refresh token has been revoked' };
      }

      const { rows: userRows } = await client.query(
        `SELECT id, email, role, metadata, created_at, updated_at
         FROM auth.users
         WHERE id = $1`,
        [tokenRow.user_id],
      );

      if (userRows.length === 0) {
        return { rejected: 'Invalid refresh token' };
      }

      const { payload, refreshTokenId } = await issueEndUserSession(
        client,
        project,
        userRows[0],
        config,
      );
      await client.query(
        `UPDATE auth.refresh_tokens
         SET revoked_at = NOW(), replaced_by_id = $2
         WHERE id = $1`,
        [tokenRow.id, refreshTokenId],
      );

      return { session: payload };
    },
    { asAdmin: true },
  );

  if (outcome.rejected) {
    throw createAuthError(outcome.rejected, 401);
  }

  return outcome.session;
}
