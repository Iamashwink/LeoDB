import { createAuthError, formatEndUser } from './end-user-auth.js';
import { requireRunningProject } from './projects.js';

function formatEndUserRole(row) {
  return {
    name: row.name,
    description: row.description ?? null,
    createdAt: row.created_at,
  };
}

/**
 * Lists End Users in a Developer-owned Project Database's `auth.users` table.
 */
export async function listEndUsersForProject({
  pool,
  projectDb,
  lifecycle = null,
  developerId,
  projectId,
  limit = 50,
  offset = 0,
  search = '',
}) {
  const project = await requireRunningProject(pool, developerId, projectId, 'manage end users', {
    lifecycle,
  });
  const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 50, 1), 200);
  const safeOffset = Math.max(Number.parseInt(offset, 10) || 0, 0);
  const trimmedSearch = typeof search === 'string' ? search.trim() : '';

  const whereClause = trimmedSearch ? 'WHERE email ILIKE $1' : '';
  const searchParams = trimmedSearch ? [`%${trimmedSearch}%`] : [];
  const listParams = trimmedSearch
    ? [`%${trimmedSearch}%`, safeLimit, safeOffset]
    : [safeLimit, safeOffset];
  const limitPlaceholder = trimmedSearch ? '$2' : '$1';
  const offsetPlaceholder = trimmedSearch ? '$3' : '$2';

  const [usersRes, countRes] = await Promise.all([
    projectDb.query(
      project,
      `SELECT id, email, role, metadata, created_at, updated_at
       FROM auth.users
       ${whereClause}
       ORDER BY created_at DESC, id ASC
       LIMIT ${limitPlaceholder} OFFSET ${offsetPlaceholder}`,
      listParams,
      { asAdmin: true },
    ),
    projectDb.query(
      project,
      `SELECT COUNT(*)::int AS total
       FROM auth.users
       ${whereClause}`,
      searchParams,
      { asAdmin: true },
    ),
  ]);

  return {
    users: usersRes.rows.map(formatEndUser),
    totalCount: Number(countRes.rows[0]?.total ?? 0),
    limit: safeLimit,
    offset: safeOffset,
  };
}

/**
 * Lists defined End User roles in a Project Database's `auth.roles` table.
 */
export async function listEndUserRolesForProject({
  pool,
  projectDb,
  lifecycle = null,
  developerId,
  projectId,
}) {
  const project = await requireRunningProject(
    pool,
    developerId,
    projectId,
    'manage end-user roles',
    { lifecycle },
  );
  const { rows } = await projectDb.query(
    project,
    `SELECT name, description, created_at
     FROM auth.roles
     ORDER BY name ASC`,
    [],
    { asAdmin: true },
  );
  return rows.map(formatEndUserRole);
}

/**
 * Creates a custom End User role in `auth.roles` for the target Project Database.
 */
export async function createEndUserRoleForProject({
  pool,
  projectDb,
  lifecycle = null,
  developerId,
  projectId,
  name,
  description = null,
}) {
  const project = await requireRunningProject(
    pool,
    developerId,
    projectId,
    'manage end-user roles',
    { lifecycle },
  );
  try {
    const { rows } = await projectDb.query(
      project,
      `INSERT INTO auth.roles (name, description)
       VALUES ($1, $2)
       RETURNING name, description, created_at`,
      [name, description ?? null],
      { asAdmin: true },
    );
    return formatEndUserRole(rows[0]);
  } catch (error) {
    if (error.pgCode === '23505') {
      throw createAuthError(`Role "${name}" already exists`, 409);
    }
    throw error;
  }
}

/**
 * Updates an End User's assigned role in `auth.users`.
 */
export async function updateEndUserRoleForProject({
  pool,
  projectDb,
  lifecycle = null,
  developerId,
  projectId,
  userId,
  role,
}) {
  const project = await requireRunningProject(
    pool,
    developerId,
    projectId,
    'manage end-user roles',
    { lifecycle },
  );

  const { rows: roleRows } = await projectDb.query(
    project,
    'SELECT name FROM auth.roles WHERE name = $1',
    [role],
    { asAdmin: true },
  );
  if (roleRows.length === 0) {
    throw createAuthError(`Role "${role}" does not exist in auth.roles`, 400);
  }

  const { rows: userRows } = await projectDb.query(
    project,
    `UPDATE auth.users
     SET role = $2, updated_at = NOW()
     WHERE id = $1
     RETURNING id, email, role, metadata, created_at, updated_at`,
    [userId, role],
    { asAdmin: true },
  );
  if (userRows.length === 0) {
    throw createAuthError('End User not found', 404);
  }

  return formatEndUser(userRows[0]);
}
