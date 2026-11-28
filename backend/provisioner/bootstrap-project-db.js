import pg from 'pg';

const IDENTIFIER_PATTERN = /^[a-z_][a-z0-9_]*$/;

function assertIdentifier(value, label) {
  if (typeof value !== 'string' || !IDENTIFIER_PATTERN.test(value)) {
    throw new Error(`Invalid PostgreSQL identifier for ${label}`);
  }
  return value;
}

function escapeSqlLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * Builds idempotent SQL that initializes the reserved `auth` schema and scoped non-superuser role.
 */
export function buildProjectBootstrapSql({ dbName, dbRoleName, dbRolePassword }) {
  const safeDb = assertIdentifier(dbName, 'dbName');
  const safeRole = assertIdentifier(dbRoleName, 'dbRoleName');
  const literalRole = escapeSqlLiteral(safeRole);
  const literalPass = escapeSqlLiteral(dbRolePassword);

  return `
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${literalRole}) THEN
        EXECUTE format('CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT', ${literalRole}, ${literalPass});
      ELSE
        EXECUTE format('ALTER ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT', ${literalRole}, ${literalPass});
      END IF;
    END
    $$;

    GRANT CONNECT ON DATABASE "${safeDb}" TO "${safeRole}";
    ALTER SCHEMA public OWNER TO "${safeRole}";
    GRANT ALL ON SCHEMA public TO "${safeRole}";

    CREATE SCHEMA IF NOT EXISTS auth;

    CREATE TABLE IF NOT EXISTS auth.roles (
      name TEXT PRIMARY KEY,
      description TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    INSERT INTO auth.roles (name, description)
    VALUES
      ('authenticated', 'Default role for signed-in End Users'),
      ('admin', 'Elevated End User role')
    ON CONFLICT (name) DO NOTHING;

    CREATE TABLE IF NOT EXISTS auth.users (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'authenticated' REFERENCES auth.roles(name) ON UPDATE CASCADE,
      metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS auth.refresh_tokens (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TIMESTAMPTZ NOT NULL,
      revoked_at TIMESTAMPTZ,
      replaced_by_id UUID REFERENCES auth.refresh_tokens(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_auth_refresh_tokens_user_id
      ON auth.refresh_tokens (user_id);
    CREATE INDEX IF NOT EXISTS idx_auth_refresh_tokens_expires_at
      ON auth.refresh_tokens (expires_at);

    REVOKE ALL ON SCHEMA auth FROM PUBLIC;
    REVOKE ALL ON ALL TABLES IN SCHEMA auth FROM PUBLIC;
    GRANT USAGE ON SCHEMA auth TO "${safeRole}";
    GRANT REFERENCES (id) ON auth.users TO "${safeRole}";
  `;
}

function isUnreachableNetworkError(error) {
  return ['ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'ECONNREFUSED', 'EHOSTUNREACH'].includes(
    error?.code,
  );
}

/**
 * Bootstraps the reserved `auth` schema and scoped SQL role on a newly provisioned Project Database.
 */
export async function bootstrapProjectDatabase({
  containerId,
  dbHost,
  dbPort,
  dbName,
  dbAdminUser,
  dbAdminPassword,
  dbRoleName,
  dbRolePassword,
  provisioner,
}) {
  const sql = buildProjectBootstrapSql({
    dbName,
    dbRoleName,
    dbRolePassword,
  });

  const client = new pg.Client({
    host: dbHost,
    port: dbPort,
    database: dbName,
    user: dbAdminUser,
    password: dbAdminPassword,
    connectionTimeoutMillis: 3000,
  });

  try {
    await client.connect();
    await client.query(sql);
    return;
  } catch (error) {
    if (!provisioner?.exec || !containerId || !isUnreachableNetworkError(error)) {
      throw error;
    }
  } finally {
    await client.end().catch(() => {});
  }

  const execResult = await provisioner.exec(containerId, [
    'psql',
    '-v',
    'ON_ERROR_STOP=1',
    '-U',
    dbAdminUser,
    '-d',
    dbName,
    '-c',
    sql,
  ]);
  if (execResult.exitCode !== 0) {
    throw new Error(
      `Project database bootstrap failed: ${execResult.stderr || execResult.stdout || `exit ${execResult.exitCode}`}`,
    );
  }
}
