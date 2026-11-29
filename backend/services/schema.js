import {
  backfillMissingTableOids,
  listStaleAccessRulesForSchema,
} from './access-rules.js';
import { requireRunningProject } from './projects.js';
import {
  assertPublicSchemaTarget,
  buildAlterTableStatements,
  buildCreateTableStatements,
  buildDropTableStatements,
  createSchemaError,
  quoteIdentifier,
} from './schema-ddl.js';

const FK_ACTION_LABELS = {
  a: 'NO ACTION',
  r: 'RESTRICT',
  c: 'CASCADE',
  n: 'SET NULL',
  d: 'SET DEFAULT',
};

const TABLES_QUERY = `
  SELECT c.relname AS table_name, c.oid::text AS table_oid
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relkind IN ('r', 'p')
  ORDER BY c.relname
`;

const COLUMNS_QUERY = `
  SELECT
    c.relname AS table_name,
    a.attname AS column_name,
    pg_catalog.format_type(a.atttypid, a.atttypmod) AS formatted_type,
    t.typname AS udt_name,
    NOT a.attnotnull AS nullable,
    pg_catalog.pg_get_expr(ad.adbin, ad.adrelid) AS default_value
  FROM pg_catalog.pg_attribute a
  JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
  LEFT JOIN pg_catalog.pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
  WHERE n.nspname = 'public'
    AND c.relkind IN ('r', 'p')
    AND a.attnum > 0
    AND NOT a.attisdropped
  ORDER BY c.relname, a.attnum
`;

const CONSTRAINTS_QUERY = `
  SELECT
    c.relname AS table_name,
    con.conname AS constraint_name,
    con.contype AS constraint_type,
    con.confdeltype AS on_delete_code,
    con.confupdtype AS on_update_code,
    rn.nspname AS referenced_schema,
    rc.relname AS referenced_table,
    ARRAY(
      SELECT att.attname::text
      FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
      JOIN pg_catalog.pg_attribute att
        ON att.attrelid = con.conrelid AND att.attnum = k.attnum
      ORDER BY k.ord
    ) AS columns,
    ARRAY(
      SELECT ratt.attname::text
      FROM unnest(con.confkey) WITH ORDINALITY AS fk(attnum, ord)
      JOIN pg_catalog.pg_attribute ratt
        ON ratt.attrelid = con.confrelid AND ratt.attnum = fk.attnum
      ORDER BY fk.ord
    ) AS referenced_columns
  FROM pg_catalog.pg_constraint con
  JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  LEFT JOIN pg_catalog.pg_class rc ON rc.oid = con.confrelid
  LEFT JOIN pg_catalog.pg_namespace rn ON rn.oid = rc.relnamespace
  WHERE n.nspname = 'public'
    AND c.relkind IN ('r', 'p')
    AND con.contype IN ('p', 'u', 'f')
  ORDER BY c.relname, con.contype, con.conname
`;

function normalizeIntrospectedType(formattedType) {
  if (formattedType === 'timestamp with time zone') return 'timestamptz';
  if (formattedType === 'timestamp without time zone') return 'timestamp';
  if (formattedType.startsWith('character varying')) {
    return formattedType.replace('character varying', 'varchar');
  }
  return formattedType;
}

function buildSchemaGraph(projectId, tableRows, columnRows, constraintRows) {
  const tablesByName = new Map();

  for (const row of tableRows) {
    tablesByName.set(row.table_name, {
      oid: row.table_oid ?? null,
      schema: 'public',
      name: row.table_name,
      primaryKey: [],
      primaryKeyName: null,
      columns: [],
      uniqueConstraints: [],
      foreignKeys: [],
    });
  }

  const pkColumnsByTable = new Map();
  const singleColUniqueByTable = new Map();

  for (const con of constraintRows) {
    const table = tablesByName.get(con.table_name);
    if (!table) continue;

    const cols = Array.isArray(con.columns) ? con.columns : [];

    if (con.constraint_type === 'p') {
      table.primaryKey = cols;
      table.primaryKeyName = con.constraint_name;
      pkColumnsByTable.set(con.table_name, new Set(cols));
    } else if (con.constraint_type === 'u') {
      table.uniqueConstraints.push({
        name: con.constraint_name,
        columns: cols,
      });
      if (cols.length === 1) {
        if (!singleColUniqueByTable.has(con.table_name)) {
          singleColUniqueByTable.set(con.table_name, new Set());
        }
        singleColUniqueByTable.get(con.table_name).add(cols[0]);
      }
    } else if (con.constraint_type === 'f') {
      table.foreignKeys.push({
        name: con.constraint_name,
        columns: cols,
        referencedSchema: con.referenced_schema,
        referencedTable: con.referenced_table,
        referencedColumns: Array.isArray(con.referenced_columns)
          ? con.referenced_columns
          : [],
        onDelete: FK_ACTION_LABELS[con.on_delete_code] || 'NO ACTION',
        onUpdate: FK_ACTION_LABELS[con.on_update_code] || 'NO ACTION',
      });
    }
  }

  for (const col of columnRows) {
    const table = tablesByName.get(col.table_name);
    if (!table) continue;

    const pkSet = pkColumnsByTable.get(col.table_name);
    const uniqueSet = singleColUniqueByTable.get(col.table_name);
    const isPrimaryKey = pkSet ? pkSet.has(col.column_name) : false;
    const isUnique = isPrimaryKey || (uniqueSet ? uniqueSet.has(col.column_name) : false);

    table.columns.push({
      name: col.column_name,
      type: normalizeIntrospectedType(col.formatted_type),
      rawType: col.formatted_type,
      nullable: Boolean(col.nullable),
      defaultValue: col.default_value ?? null,
      isPrimaryKey,
      isUnique,
    });
  }

  return {
    projectId,
    introspectedAt: new Date().toISOString(),
    tables: Array.from(tablesByName.values()),
  };
}

/**
 * Manages Project Database schema introspection caching and Visual Schema Builder DDL.
 */
export function createSchemaService({ pool, projectDb, lifecycle = null }) {
  const schemaCache = new Map();

  async function requireActiveProject(developerId, projectId) {
    return requireRunningProject(pool, developerId, projectId, 'manage schema', {
      lifecycle,
    });
  }

  async function introspectProject(project) {
    const [tablesRes, columnsRes, constraintsRes] = await Promise.all([
      projectDb.query(project, TABLES_QUERY),
      projectDb.query(project, COLUMNS_QUERY),
      projectDb.query(project, CONSTRAINTS_QUERY),
    ]);

    const graph = buildSchemaGraph(
      project.id,
      tablesRes.rows,
      columnsRes.rows,
      constraintsRes.rows,
    );
    schemaCache.set(project.id, graph);
    return graph;
  }

  async function getSchemaForProject(project, { refresh = false } = {}) {
    if (!refresh && schemaCache.has(project.id)) {
      return schemaCache.get(project.id);
    }
    return introspectProject(project);
  }

  async function getSchema({ developerId, projectId, refresh = false }) {
    const project = await requireActiveProject(developerId, projectId);
    return getSchemaForProject(project, { refresh });
  }

  async function executeDdlAndIntrospect({ developerId, projectId, targetSchema, statements }) {
    const project = await requireActiveProject(developerId, projectId);
    assertPublicSchemaTarget(targetSchema);
    await projectDb.runTransaction(project, statements);
    return introspectProject(project);
  }

  async function createTable({ developerId, projectId, input }) {
    const schema = await executeDdlAndIntrospect({
      developerId,
      projectId,
      targetSchema: input.schema,
      statements: buildCreateTableStatements(input),
    });
    const table = schema.tables.find((t) => t.name === input.name) || null;
    return { table, schema };
  }

  async function alterTable({ developerId, projectId, tableName, patch }) {
    const schema = await executeDdlAndIntrospect({
      developerId,
      projectId,
      targetSchema: patch.schema,
      statements: buildAlterTableStatements(tableName, patch),
    });
    const effectiveName = patch.newName || tableName;
    const table = schema.tables.find((t) => t.name === effectiveName) || null;
    return { table, schema };
  }

  async function dropTable({ developerId, projectId, tableName, schema: targetSchema, cascade = false }) {
    const schema = await executeDdlAndIntrospect({
      developerId,
      projectId,
      targetSchema,
      statements: buildDropTableStatements(tableName, { schema: targetSchema, cascade }),
    });
    return { schema };
  }

  async function getTableRows({
    developerId,
    projectId,
    tableName,
    schema: targetSchema,
    limit = 50,
    offset = 0,
  }) {
    assertPublicSchemaTarget(targetSchema);
    const quotedTable = quoteIdentifier(tableName, 'table name');
    const safeLimit = Math.min(Math.max(Number.parseInt(limit, 10) || 50, 1), 200);
    const safeOffset = Math.max(Number.parseInt(offset, 10) || 0, 0);

    const project = await requireActiveProject(developerId, projectId);
    let schemaGraph = schemaCache.get(project.id);
    if (!schemaGraph) {
      schemaGraph = await introspectProject(project);
    }

    let table = schemaGraph.tables.find((t) => t.name === tableName);
    if (!table) {
      schemaGraph = await introspectProject(project);
      table = schemaGraph.tables.find((t) => t.name === tableName);
    }
    if (!table) {
      throw createSchemaError(`Table "public.${tableName}" does not exist`, 404);
    }

    const orderBy =
      table.primaryKey.length > 0
        ? table.primaryKey.map((col) => `${quoteIdentifier(col, 'column')} ASC`).join(', ')
        : 'ctid ASC';

    const [rowsRes, countRes] = await Promise.all([
      projectDb.query(
        project,
        `SELECT * FROM "public".${quotedTable} ORDER BY ${orderBy} LIMIT ${safeLimit} OFFSET ${safeOffset}`,
      ),
      projectDb.query(
        project,
        `SELECT COUNT(*)::int AS total FROM "public".${quotedTable}`,
      ),
    ]);

    return {
      table,
      rows: rowsRes.rows,
      totalCount: Number(countRes.rows[0]?.total ?? 0),
      limit: safeLimit,
      offset: safeOffset,
    };
  }

  function normalizeStatementResult(res) {
    const columns = Array.isArray(res?.fields)
      ? res.fields.map((field) => field.name)
      : [];
    const rows = Array.isArray(res?.rows) ? res.rows : [];
    const rowCount =
      typeof res?.rowCount === 'number' ? res.rowCount : rows.length;
    return {
      command: res?.command || null,
      rowCount,
      columns,
      rows,
    };
  }

  async function executeSql({ developerId, projectId, sql }) {
    const project = await requireRunningProject(
      pool,
      developerId,
      projectId,
      'execute SQL',
      { lifecycle },
    );
    const currentSchema = await getSchemaForProject(project);
    await backfillMissingTableOids(pool, project.id, currentSchema);

    const startedAt = Date.now();
    let rawResult;
    try {
      rawResult = await projectDb.executeRawSql(project, sql, { asAdmin: false });
    } catch (error) {
      if (error?.status !== 503) {
        invalidateSchema(project.id);
      }
      throw error;
    }
    const durationMs = Date.now() - startedAt;
    const rawList = Array.isArray(rawResult) ? rawResult : [rawResult];
    const results = rawList.filter(Boolean).map(normalizeStatementResult);
    const finalResult =
      results.length > 0
        ? results[results.length - 1]
        : { command: null, rowCount: 0, columns: [], rows: [] };

    const schema = await introspectProject(project);
    const staleRules = await listStaleAccessRulesForSchema(pool, project.id, schema);

    return {
      command: finalResult.command,
      rowCount: finalResult.rowCount,
      columns: finalResult.columns,
      rows: finalResult.rows,
      results,
      durationMs,
      schema,
      staleRules,
    };
  }

  function getCachedSchema(projectId) {
    return schemaCache.get(projectId) || null;
  }

  function invalidateSchema(projectId) {
    schemaCache.delete(projectId);
  }

  return {
    getSchema,
    getSchemaForProject,
    createTable,
    alterTable,
    dropTable,
    getTableRows,
    executeSql,
    getCachedSchema,
    invalidateSchema,
  };
}
