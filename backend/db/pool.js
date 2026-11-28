import pg from 'pg';

const { Pool } = pg;

/**
 * Creates a PostgreSQL connection pool for the Control Plane Database.
 */
export function createControlPlanePool(databaseUrl) {
  return new Pool({
    connectionString: databaseUrl,
  });
}
