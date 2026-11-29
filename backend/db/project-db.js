import pg from 'pg';

const { Pool } = pg;

function isUnreachableNetworkError(error) {
  return ['ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'ECONNREFUSED', 'EHOSTUNREACH'].includes(
    error?.code,
  );
}

function attachPgDiagnostics(mapped, source) {
  if (source?.code) mapped.pgCode = source.code;
  if (source?.detail) mapped.pgDetail = source.detail;
  if (source?.hint) mapped.pgHint = source.hint;
  if (source?.position) mapped.pgPosition = source.position;
  return mapped;
}

/**
 * Translates PostgreSQL error codes into HTTP-friendly status codes and messages.
 */
export function mapPostgresError(error) {
  const code = error?.code;
  if (isUnreachableNetworkError(error)) {
    const err = new Error('Project database is unreachable');
    err.status = 503;
    return err;
  }
  if (code === '42501') {
    const err = new Error(error.message || 'Permission denied on Project Database');
    err.status = 403;
    return attachPgDiagnostics(err, error);
  }
  if (code === '42P01' || code === '42703' || code === '42704') {
    const err = new Error(error.message || 'Referenced table, column, or constraint does not exist');
    err.status = 404;
    return attachPgDiagnostics(err, error);
  }
  if (code === '42P07' || code === '42701' || code === '42710' || code === '23505') {
    const err = new Error(error.message || 'Resource or schema constraint conflict');
    err.status = 409;
    return attachPgDiagnostics(err, error);
  }
  if (
    code &&
    (code.startsWith('42') ||
      code.startsWith('22') ||
      code.startsWith('23') ||
      code.startsWith('0A') ||
      code === '2BP01')
  ) {
    const err = new Error(error.message || 'Invalid schema operation');
    err.status = 400;
    return attachPgDiagnostics(err, error);
  }
  if (code && (code.startsWith('08') || code === '57P01' || code === '57P02' || code === '57P03')) {
    const err = new Error(error.message || 'Project database connection interrupted');
    err.status = 503;
    return attachPgDiagnostics(err, error);
  }
  if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
    const err = new Error(error.message || 'PostgreSQL query error');
    err.status = 400;
    return attachPgDiagnostics(err, error);
  }
  return error;
}

/**
 * Manages lazy, bounded PostgreSQL connection pools per Project Database.
 */
export function createProjectDbManager({ provisioner = null, maxPoolSize = 10 } = {}) {
  const pools = new Map();
  const tunnelProjects = new Set();

  function getPool(project, { asAdmin = false } = {}) {
    const user = asAdmin ? project.db_admin_user : project.db_role_name;
    const password = asAdmin ? project.db_admin_password : project.db_role_password;
    const viaTunnel = Boolean(
      tunnelProjects.has(project.id) &&
        provisioner?.openTcpStream &&
        project.container_id,
    );
    const cacheKey = `${project.id}:${asAdmin ? 'admin' : 'role'}`;
    const connSignature = `${viaTunnel ? 'tunnel' : 'direct'}:${project.db_host}:${project.db_port}/${project.db_name}:${user}`;

    const existing = pools.get(cacheKey);
    if (existing && existing.connSignature === connSignature) {
      return existing.pool;
    }
    if (existing) {
      existing.pool.end().catch(() => {});
    }

    const poolConfig = {
      host: viaTunnel ? '127.0.0.1' : project.db_host,
      port: viaTunnel ? 5432 : project.db_port,
      database: project.db_name,
      user,
      password,
      max: maxPoolSize,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 3000,
    };
    if (viaTunnel) {
      poolConfig.stream = () =>
        provisioner.openTcpStream(project.container_id, '127.0.0.1', 5432);
    }

    const pool = new Pool(poolConfig);
    pool.on('error', () => {
      // Idle container connections can drop on pause/stop/restart; prevent process crash.
    });

    pools.set(cacheKey, { pool, connSignature });
    return pool;
  }

  async function runPsqlExec(project, psqlArgs, { asAdmin = false } = {}) {
    const user = asAdmin ? project.db_admin_user : project.db_role_name;
    const password = asAdmin ? project.db_admin_password : project.db_role_password;

    let res;
    try {
      res = await provisioner.exec(project.container_id, [
        'env',
        `PGPASSWORD=${password}`,
        'psql',
        '-h',
        '127.0.0.1',
        '-v',
        'ON_ERROR_STOP=1',
        '-U',
        user,
        '-d',
        project.db_name,
        ...psqlArgs,
      ]);
    } catch (error) {
      throw buildExecSqlError(error.message);
    }

    if (res.exitCode !== 0) {
      throw buildExecSqlError(res.stderr || res.stdout);
    }
    return res;
  }

  async function execPsqlSelect(project, sql, options = {}) {
    const cleanSql = sql.trim().replace(/;+\s*$/, '');
    const wrapped = `SELECT COALESCE(json_agg(row_to_json(_r)), '[]'::json) FROM (${cleanSql}) _r`;
    const res = await runPsqlExec(project, ['-tAc', wrapped], options);
    const rawJson = (res.stdout || '').trim() || '[]';
    return { rows: JSON.parse(rawJson) };
  }

  async function execPsqlStatements(project, statements, options = {}) {
    const combinedSql = [
      'BEGIN;',
      ...statements.map((s) => `${s.trim().replace(/;+\s*$/, '')};`),
      'COMMIT;',
    ].join('\n');
    await runPsqlExec(project, ['-c', combinedSql], options);
  }

  function buildExecSqlError(message) {
    const text = (message || 'Database command failed').trim();
    const err = new Error(text);
    if (/not running|is not running|cannot exec/i.test(text)) {
      err.status = 503;
    } else if (/permission denied|must be owner/i.test(text)) {
      err.status = 403;
    } else if (/does not exist/i.test(text)) {
      err.status = 404;
    } else if (/already exists/i.test(text)) {
      err.status = 409;
    } else {
      err.status = 400;
    }
    return err;
  }

  function canEnableTunnel(project, error) {
    return Boolean(
      !tunnelProjects.has(project.id) &&
        provisioner?.openTcpStream &&
        project.container_id &&
        isUnreachableNetworkError(error),
    );
  }

  async function runPoolWithTunnelFallback(project, options, runFn) {
    const pool = getPool(project, options);
    try {
      return await runFn(pool);
    } catch (error) {
      if (canEnableTunnel(project, error)) {
        tunnelProjects.add(project.id);
        const tunnelPool = getPool(project, options);
        try {
          return await runFn(tunnelPool);
        } catch (tunnelError) {
          throw mapPostgresError(tunnelError);
        }
      }
      throw error;
    }
  }

  async function query(project, sql, params = [], options = {}) {
    try {
      return await runPoolWithTunnelFallback(project, options, (pool) =>
        pool.query(sql, params),
      );
    } catch (error) {
      if (error?.status) {
        throw error;
      }
      if (
        params.length === 0 &&
        provisioner?.exec &&
        project.container_id &&
        isUnreachableNetworkError(error)
      ) {
        return execPsqlSelect(project, sql, options);
      }
      throw mapPostgresError(error);
    }
  }

  /**
   * Executes raw SQL (single or multi-statement) using the PostgreSQL simple query protocol.
   */
  async function executeRawSql(project, sql, options = {}) {
    try {
      return await runPoolWithTunnelFallback(project, options, (pool) =>
        pool.query(sql),
      );
    } catch (error) {
      if (error?.status) {
        throw error;
      }
      throw mapPostgresError(error);
    }
  }

  async function runTransaction(project, statements, options = {}) {
    let client;
    try {
      client = await getPool(project, options).connect();
    } catch (error) {
      if (canEnableTunnel(project, error)) {
        tunnelProjects.add(project.id);
        try {
          client = await getPool(project, options).connect();
        } catch (tunnelError) {
          throw mapPostgresError(tunnelError);
        }
      } else if (
        provisioner?.exec &&
        project.container_id &&
        isUnreachableNetworkError(error)
      ) {
        await execPsqlStatements(project, statements, options);
        return;
      } else {
        throw mapPostgresError(error);
      }
    }

    await runClientTransaction(client, async () => {
      for (const stmt of statements) {
        await client.query(stmt);
      }
    });
  }

  async function runClientTransaction(client, fn) {
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      if (error?.status) {
        throw error;
      }
      throw mapPostgresError(error);
    } finally {
      client.release();
    }
  }

  async function withTransaction(project, fn, options = {}) {
    let client;
    try {
      client = await getPool(project, options).connect();
    } catch (error) {
      if (canEnableTunnel(project, error)) {
        tunnelProjects.add(project.id);
        try {
          client = await getPool(project, options).connect();
        } catch (tunnelError) {
          throw mapPostgresError(tunnelError);
        }
      } else {
        throw mapPostgresError(error);
      }
    }

    return runClientTransaction(client, fn);
  }

  async function evict(projectId) {
    tunnelProjects.delete(projectId);
    for (const suffix of ['admin', 'role']) {
      const key = `${projectId}:${suffix}`;
      const entry = pools.get(key);
      if (entry) {
        pools.delete(key);
        await entry.pool.end().catch(() => {});
      }
    }
  }

  async function closeAll() {
    const closing = [];
    for (const entry of pools.values()) {
      closing.push(entry.pool.end().catch(() => {}));
    }
    pools.clear();
    await Promise.all(closing);
  }

  return {
    query,
    executeRawSql,
    runTransaction,
    withTransaction,
    evict,
    closeAll,
  };
}
