const MIGRATIONS = [
  {
    version: '001_initial_control_plane',
    sql: `
      CREATE TABLE IF NOT EXISTS developers (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        email TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS developer_sessions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        developer_id UUID NOT NULL REFERENCES developers(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_developer_sessions_developer_id
        ON developer_sessions (developer_id);
      CREATE INDEX IF NOT EXISTS idx_developer_sessions_expires_at
        ON developer_sessions (expires_at);
    `,
  },
  {
    version: '002_projects_and_public_keys',
    sql: `
      CREATE TABLE IF NOT EXISTS projects (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        developer_id UUID NOT NULL REFERENCES developers(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('PROVISIONING', 'RUNNING', 'PAUSED', 'STOPPED', 'ERROR')),
        error_message TEXT,
        container_id TEXT,
        container_name TEXT NOT NULL UNIQUE,
        volume_name TEXT NOT NULL UNIQUE,
        network_name TEXT NOT NULL,
        db_host TEXT NOT NULL DEFAULT '127.0.0.1',
        db_port INTEGER NOT NULL DEFAULT 5432,
        db_name TEXT NOT NULL,
        db_admin_user TEXT NOT NULL,
        db_admin_password TEXT NOT NULL,
        db_role_name TEXT NOT NULL,
        db_role_password TEXT NOT NULL,
        last_activity_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_projects_developer_id
        ON projects (developer_id);
      CREATE INDEX IF NOT EXISTS idx_projects_status
        ON projects (status);

      CREATE TABLE IF NOT EXISTS public_keys (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        key_prefix TEXT NOT NULL UNIQUE,
        key_value TEXT NOT NULL UNIQUE,
        active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        revoked_at TIMESTAMPTZ
      );

      CREATE INDEX IF NOT EXISTS idx_public_keys_project_id
        ON public_keys (project_id);
    `,
  },
  {
    version: '003_project_jwt_secret',
    sql: `
      ALTER TABLE projects
        ADD COLUMN IF NOT EXISTS jwt_secret TEXT;

      UPDATE projects
      SET jwt_secret = replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '')
      WHERE jwt_secret IS NULL;

      ALTER TABLE projects
        ALTER COLUMN jwt_secret SET NOT NULL;
    `,
  },
  {
    version: '004_access_rules',
    sql: `
      CREATE TABLE IF NOT EXISTS access_rules (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        table_name TEXT NOT NULL,
        method TEXT NOT NULL CHECK (method IN ('GET', 'POST', 'PATCH', 'DELETE')),
        mode TEXT NOT NULL DEFAULT 'public' CHECK (mode IN ('public', 'protected')),
        allowed_roles TEXT[] NOT NULL DEFAULT '{}'::text[],
        ownership_column TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (project_id, table_name, method)
      );

      CREATE INDEX IF NOT EXISTS idx_access_rules_project_id
        ON access_rules (project_id);
    `,
  },
  {
    version: '005_service_keys',
    sql: `
      CREATE TABLE IF NOT EXISTS service_keys (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        key_prefix TEXT NOT NULL UNIQUE,
        key_hash TEXT NOT NULL,
        full_access BOOLEAN NOT NULL DEFAULT FALSE,
        scopes JSONB NOT NULL DEFAULT '[]'::jsonb,
        active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        revoked_at TIMESTAMPTZ
      );

      CREATE INDEX IF NOT EXISTS idx_service_keys_project_id
        ON service_keys (project_id);
    `,
  },
  {
    version: '006_access_rule_table_oid',
    sql: `
      ALTER TABLE access_rules
        ADD COLUMN IF NOT EXISTS table_oid TEXT;
    `,
  },
];

/**
 * Applies pending Control Plane Database migrations idempotently.
 */
export async function applyControlPlaneMigrations(pool) {
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    const { rows } = await client.query('SELECT version FROM schema_migrations');
    const applied = new Set(rows.map((row) => row.version));

    for (const migration of MIGRATIONS) {
      if (applied.has(migration.version)) {
        continue;
      }

      await client.query('BEGIN');
      try {
        await client.query(migration.sql);
        await client.query(
          'INSERT INTO schema_migrations (version) VALUES ($1)',
          [migration.version],
        );
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }
  } finally {
    client.release();
  }
}
