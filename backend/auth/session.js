import crypto from 'node:crypto';

export const SESSION_COOKIE_NAME = 'leodb_session';

/**
 * Formats a Developer database row into the public portal DTO.
 */
export function formatDeveloper(row) {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    createdAt: row.created_at,
  };
}

/**
 * Hashes a raw session token for storage in the Control Plane Database.
 */
export function hashSessionToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/**
 * Parses an HTTP Cookie header string into a key/value map.
 */
export function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader) {
    return cookies;
  }
  for (const part of cookieHeader.split(';')) {
    const eqIndex = part.indexOf('=');
    if (eqIndex === -1) continue;
    const name = part.slice(0, eqIndex).trim();
    const value = part.slice(eqIndex + 1).trim();
    if (!name) continue;
    try {
      cookies[name] = decodeURIComponent(value);
    } catch {
      // Ignore malformed percent-encoding so invalid cookies fail auth cleanly with 401.
    }
  }
  return cookies;
}

/**
 * Creates a persisted session for a Developer and returns the raw cookie token.
 */
export async function createDeveloperSession(pool, developerId, ttlHours) {
  const token = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashSessionToken(token);
  const expiresAt = new Date(Date.now() + ttlHours * 60 * 60 * 1000);

  await pool.query(
    `INSERT INTO developer_sessions (developer_id, token_hash, expires_at)
     VALUES ($1, $2, $3)`,
    [developerId, tokenHash, expiresAt],
  );

  return { token, expiresAt };
}

/**
 * Looks up an active, non-expired Developer session by its raw cookie token.
 */
export async function findDeveloperBySessionToken(pool, token) {
  if (!token) {
    return null;
  }
  const tokenHash = hashSessionToken(token);
  const { rows } = await pool.query(
    `SELECT d.id, d.email, d.name, d.created_at
     FROM developer_sessions s
     JOIN developers d ON d.id = s.developer_id
     WHERE s.token_hash = $1 AND s.expires_at > NOW()`,
    [tokenHash],
  );

  if (rows.length === 0) {
    return null;
  }

  return formatDeveloper(rows[0]);
}

/**
 * Deletes a persisted Developer session by its raw cookie token.
 */
export async function revokeDeveloperSession(pool, token) {
  if (!token) {
    return;
  }
  const tokenHash = hashSessionToken(token);
  await pool.query('DELETE FROM developer_sessions WHERE token_hash = $1', [tokenHash]);
}

/**
 * Attaches the HttpOnly session cookie to an HTTP response.
 */
export function setSessionCookie(res, token, { ttlHours, secure }) {
  res.cookie(SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure,
    path: '/',
    maxAge: ttlHours * 60 * 60 * 1000,
  });
}

/**
 * Clears the session cookie on an HTTP response.
 */
export function clearSessionCookie(res, { secure }) {
  res.clearCookie(SESSION_COOKIE_NAME, {
    httpOnly: true,
    sameSite: 'lax',
    secure,
    path: '/',
  });
}
