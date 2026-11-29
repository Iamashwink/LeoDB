import { getProjectConnectionRecord, requireRunningProject } from './projects.js';

export const ACCESS_RULE_METHODS = ['GET', 'POST', 'PATCH', 'DELETE'];
const ALLOWED_METHODS_SET = new Set(ACCESS_RULE_METHODS);

function createRuleError(message, status) {
  const err = new Error(message);
  err.status = status;
  return err;
}

/**
 * Checks whether a column type can hold an End User UUID subject identifier.
 */
export function isCompatibleOwnershipType(colType) {
  return colType === 'uuid';
}

/**
 * Normalizes and validates an HTTP method for an access rule.
 */
export function normalizeRuleMethod(method) {
  const upper = typeof method === 'string' ? method.trim().toUpperCase() : '';
  if (!ALLOWED_METHODS_SET.has(upper)) {
    throw createRuleError(
      `Invalid HTTP method "${method}"; expected one of ${ACCESS_RULE_METHODS.join(', ')}`,
      400,
    );
  }
  return upper;
}

/**
 * Validates an ownership column against a table's introspected columns.
 * Returns `{ valid: true, column }` or `{ valid: false, reason }`.
 */
function validateOwnershipColumn(table, ownershipColumn) {
  const col = table.columns.find((c) => c.name === ownershipColumn);
  if (!col) {
    return {
      valid: false,
      reason: `Ownership column "${ownershipColumn}" does not exist on table "public.${table.name}"`,
    };
  }
  if (!isCompatibleOwnershipType(col.type)) {
    return {
      valid: false,
      reason: `Ownership column "${ownershipColumn}" on table "public.${table.name}" must be type uuid (got "${col.type}")`,
    };
  }
  return { valid: true, column: col };
}

/**
 * Evaluates whether a persisted rule is stale relative to the current introspected schema graph.
 */
export function evaluateRuleStaleness(rule, schemaGraph) {
  if (!schemaGraph) {
    return { stale: false, staleReason: null };
  }

  const table = schemaGraph.tables.find((t) => t.name === rule.tableName);
  if (!table) {
    const renamedTarget = rule.tableOid
      ? schemaGraph.tables.find((t) => t.oid && t.oid === rule.tableOid)
      : null;
    if (renamedTarget) {
      return {
        stale: true,
        staleReason: `Table "public.${rule.tableName}" was renamed to "public.${renamedTarget.name}"`,
      };
    }
    return {
      stale: true,
      staleReason: `Table "public.${rule.tableName}" no longer exists`,
    };
  }

  if (rule.tableOid && table.oid && rule.tableOid !== table.oid) {
    return {
      stale: true,
      staleReason: `Table "public.${rule.tableName}" was dropped and recreated; review and re-save this rule`,
    };
  }

  if (rule.ownershipColumn) {
    const check = validateOwnershipColumn(table, rule.ownershipColumn);
    if (!check.valid) {
      return {
        stale: true,
        staleReason: check.reason,
      };
    }
  }

  return { stale: false, staleReason: null };
}

function formatAccessRule(row, schemaGraph = null) {
  const base = {
    id: row.id,
    projectId: row.project_id,
    tableName: row.table_name,
    method: row.method,
    mode: row.mode,
    allowedRoles: Array.isArray(row.allowed_roles) ? row.allowed_roles : [],
    ownershipColumn: row.ownership_column ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  const { stale, staleReason } = evaluateRuleStaleness(
    { ...base, tableOid: row.table_oid ?? null },
    schemaGraph,
  );
  return {
    ...base,
    stale,
    staleReason,
  };
}

async function fetchProjectAccessRuleRows(pool, projectId) {
  const { rows } = await pool.query(
    `SELECT id, project_id, table_name, table_oid, method, mode, allowed_roles, ownership_column, created_at, updated_at
     FROM access_rules
     WHERE project_id = $1
     ORDER BY table_name ASC, method ASC`,
    [projectId],
  );
  return rows;
}

/**
 * Backfills `table_oid` for any pre-migration access rules whose table exists in the schema graph.
 */
export async function backfillMissingTableOids(pool, projectId, schemaGraph) {
  if (!schemaGraph?.tables?.length) return;
  const oidByName = new Map();
  for (const tbl of schemaGraph.tables) {
    if (tbl.oid) {
      oidByName.set(tbl.name, tbl.oid);
    }
  }
  if (oidByName.size === 0) return;

  const { rows } = await pool.query(
    `SELECT id, table_name
     FROM access_rules
     WHERE project_id = $1 AND table_oid IS NULL`,
    [projectId],
  );
  for (const row of rows) {
    const oid = oidByName.get(row.table_name);
    if (oid) {
      await pool.query(
        'UPDATE access_rules SET table_oid = $2 WHERE id = $1 AND table_oid IS NULL',
        [row.id, oid],
      );
    }
  }
}

/**
 * Evaluates persisted access rules against a freshly introspected schema graph and returns any stale rules.
 */
export async function listStaleAccessRulesForSchema(pool, projectId, schemaGraph) {
  const rows = await fetchProjectAccessRuleRows(pool, projectId);
  return rows
    .map((row) => formatAccessRule(row, schemaGraph))
    .filter((rule) => rule.stale);
}

/**
 * Lists all configured access rules for a Developer-owned Project, flagging stale rules if RUNNING.
 */
export async function listAccessRulesForProject({
  pool,
  schemaService,
  developerId,
  projectId,
}) {
  const project = await getProjectConnectionRecord(pool, developerId, projectId);
  if (!project) {
    throw createRuleError('Project not found', 404);
  }

  let schemaGraph = null;
  if (project.status === 'RUNNING' && schemaService) {
    schemaGraph = await schemaService.getSchemaForProject(project);
    await backfillMissingTableOids(pool, projectId, schemaGraph);
  }

  const rows = await fetchProjectAccessRuleRows(pool, projectId);
  return rows.map((row) => formatAccessRule(row, schemaGraph));
}

/**
 * Creates or updates a per-table, per-method access rule for a RUNNING Project.
 */
export async function upsertAccessRule({
  pool,
  projectDb,
  schemaService,
  lifecycle = null,
  developerId,
  projectId,
  tableName,
  method,
  mode,
  allowedRoles = [],
  ownershipColumn = null,
}) {
  const normalizedMethod = normalizeRuleMethod(method);
  const project = await requireRunningProject(
    pool,
    developerId,
    projectId,
    'configure access rules',
    { lifecycle },
  );

  const schemaGraph = await schemaService.getSchemaForProject(project);
  const table = schemaGraph.tables.find((t) => t.name === tableName);
  if (!table) {
    throw createRuleError(`Table "public.${tableName}" does not exist`, 404);
  }

  const normalizedOwnerCol =
    typeof ownershipColumn === 'string' && ownershipColumn.trim().length > 0
      ? ownershipColumn.trim()
      : null;

  const dedupedRoles = [];
  const seenRoles = new Set();
  for (const role of allowedRoles) {
    if (typeof role !== 'string') continue;
    const trimmed = role.trim();
    if (!trimmed || seenRoles.has(trimmed)) continue;
    seenRoles.add(trimmed);
    dedupedRoles.push(trimmed);
  }

  if (mode === 'public') {
    if (normalizedOwnerCol !== null) {
      throw createRuleError(
        'Row-ownership column can only be configured when mode is "protected"',
        400,
      );
    }
    if (dedupedRoles.length > 0) {
      throw createRuleError(
        'Allowed roles can only be configured when mode is "protected"',
        400,
      );
    }
  } else {
    if (dedupedRoles.length > 0) {
      const { rows: roleRows } = await projectDb.query(
        project,
        'SELECT name FROM auth.roles WHERE name = ANY($1::text[])',
        [dedupedRoles],
        { asAdmin: true },
      );
      const validRoles = new Set(roleRows.map((r) => r.name));
      const unknownRoles = dedupedRoles.filter((r) => !validRoles.has(r));
      if (unknownRoles.length > 0) {
        throw createRuleError(
          `Unknown End User role(s): ${unknownRoles.join(', ')}`,
          400,
        );
      }
    }

    if (normalizedOwnerCol !== null) {
      const check = validateOwnershipColumn(table, normalizedOwnerCol);
      if (!check.valid) {
        throw createRuleError(check.reason, 400);
      }
    }
  }

  const { rows } = await pool.query(
    `INSERT INTO access_rules (project_id, table_name, table_oid, method, mode, allowed_roles, ownership_column)
     VALUES ($1, $2, $3, $4, $5, $6::text[], $7)
     ON CONFLICT (project_id, table_name, method)
     DO UPDATE SET
       table_oid = EXCLUDED.table_oid,
       mode = EXCLUDED.mode,
       allowed_roles = EXCLUDED.allowed_roles,
       ownership_column = EXCLUDED.ownership_column,
       updated_at = NOW()
     RETURNING id, project_id, table_name, table_oid, method, mode, allowed_roles, ownership_column, created_at, updated_at`,
    [
      projectId,
      tableName,
      table.oid ?? null,
      normalizedMethod,
      mode,
      mode === 'public' ? [] : dedupedRoles,
      mode === 'public' ? null : normalizedOwnerCol,
    ],
  );

  return formatAccessRule(rows[0], schemaGraph);
}

/**
 * Deletes a persisted access rule, restoring default public access for that table and method.
 */
export async function deleteAccessRule({
  pool,
  developerId,
  projectId,
  tableName,
  method,
}) {
  const normalizedMethod = normalizeRuleMethod(method);
  const project = await getProjectConnectionRecord(pool, developerId, projectId);
  if (!project) {
    throw createRuleError('Project not found', 404);
  }

  await pool.query(
    `DELETE FROM access_rules
     WHERE project_id = $1 AND table_name = $2 AND method = $3`,
    [projectId, tableName, normalizedMethod],
  );
  return { deleted: true };
}

/**
 * Loads all configured access rules for a Project into a Map keyed by `tableName:METHOD`.
 */
export async function getAccessRulesMapForProject(pool, projectId) {
  const { rows } = await pool.query(
    `SELECT table_name, table_oid, method, mode, allowed_roles, ownership_column
     FROM access_rules
     WHERE project_id = $1`,
    [projectId],
  );

  const map = new Map();
  for (const row of rows) {
    map.set(`${row.table_name}:${row.method}`, {
      tableName: row.table_name,
      tableOid: row.table_oid ?? null,
      method: row.method,
      mode: row.mode,
      allowedRoles: Array.isArray(row.allowed_roles) ? row.allowed_roles : [],
      ownershipColumn: row.ownership_column ?? null,
    });
  }
  return map;
}

/**
 * Checks whether a Service Key grants access to a given table and HTTP method.
 */
export function isServiceKeyAuthorized(apiKey, tableName, method) {
  if (!apiKey || apiKey.type !== 'service') {
    return false;
  }
  if (apiKey.fullAccess) {
    return true;
  }
  const upperMethod = method.toUpperCase();
  return (apiKey.scopes || []).some(
    (scope) =>
      scope.table === tableName &&
      Array.isArray(scope.methods) &&
      scope.methods.includes(upperMethod),
  );
}

/**
 * Throws a 403 error if a Service Key does not grant access to the requested table and HTTP method.
 */
export function assertServiceKeyAuthorized(apiKey, tableName, method) {
  const normalizedMethod = method.toUpperCase();
  if (!isServiceKeyAuthorized(apiKey, tableName, normalizedMethod)) {
    throw createRuleError(
      `Service key is not authorized for ${normalizedMethod} on "${tableName}"`,
      403,
    );
  }
}

/**
 * Evaluates route, role, Service Key scope, and ownership policy for a table + HTTP method before SQL compilation.
 */
export function authorizeTablePolicy({
  table = null,
  tableName = table?.name,
  schemaGraph = null,
  method,
  rulesMap,
  apiKey = null,
  endUser,
  endUserAuthError = null,
}) {
  const normalizedMethod = method.toUpperCase();
  const targetName = table?.name || tableName;

  if (apiKey?.type === 'service') {
    assertServiceKeyAuthorized(apiKey, targetName, normalizedMethod);
    if (!table) {
      throw createRuleError(`Table "public.${targetName}" does not exist`, 404);
    }
    return {
      mode: 'service',
      ownershipColumn: null,
      ownerSub: null,
    };
  }

  const effectiveGraph = schemaGraph || (table ? { tables: [table] } : { tables: [] });

  let rule = rulesMap?.get(`${targetName}:${normalizedMethod}`) || null;
  if (table?.oid && rulesMap) {
    for (const candidate of rulesMap.values()) {
      if (
        candidate.method === normalizedMethod &&
        candidate.tableOid === table.oid &&
        candidate.tableName !== table.name &&
        candidate.mode === 'protected'
      ) {
        rule = candidate;
        break;
      }
    }
  }

  if (rule?.mode === 'protected') {
    const staleness = evaluateRuleStaleness(rule, effectiveGraph);
    if (staleness.stale) {
      throw createRuleError(
        `Access rule for "${rule.tableName}" (${normalizedMethod}) is stale: ${staleness.staleReason}`,
        403,
      );
    }
  }

  if (!table) {
    throw createRuleError(`Table "public.${targetName}" does not exist`, 404);
  }

  if (!rule || rule.mode !== 'protected') {
    return {
      mode: 'public',
      ownershipColumn: null,
      ownerSub: null,
    };
  }

  if (!endUser) {
    throw createRuleError(
      endUserAuthError || `Authentication required for ${normalizedMethod} on "${table.name}"`,
      401,
    );
  }

  if (rule.allowedRoles.length > 0 && !rule.allowedRoles.includes(endUser.role)) {
    throw createRuleError(
      `Role "${endUser.role}" is not permitted for ${normalizedMethod} on "${table.name}"`,
      403,
    );
  }

  return {
    mode: 'protected',
    ownershipColumn: rule.ownershipColumn,
    ownerSub: rule.ownershipColumn ? endUser.sub : null,
  };
}
