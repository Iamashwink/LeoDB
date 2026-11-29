const IDENTIFIER_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

const TYPE_ALIASES = new Map([
  ['uuid', 'uuid'],
  ['text', 'text'],
  ['integer', 'integer'],
  ['int', 'integer'],
  ['int4', 'integer'],
  ['bigint', 'bigint'],
  ['int8', 'bigint'],
  ['smallint', 'smallint'],
  ['int2', 'smallint'],
  ['numeric', 'numeric'],
  ['decimal', 'numeric'],
  ['real', 'real'],
  ['float4', 'real'],
  ['double precision', 'double precision'],
  ['float8', 'double precision'],
  ['boolean', 'boolean'],
  ['bool', 'boolean'],
  ['date', 'date'],
  ['timestamp', 'timestamp'],
  ['timestamp without time zone', 'timestamp'],
  ['timestamptz', 'timestamptz'],
  ['timestamp with time zone', 'timestamptz'],
  ['json', 'json'],
  ['jsonb', 'jsonb'],
  ['bytea', 'bytea'],
  ['serial', 'serial'],
  ['bigserial', 'bigserial'],
  ['varchar', 'varchar'],
  ['character varying', 'varchar'],
]);

const SAFE_DEFAULT_EXPRESSIONS = new Map([
  ['gen_random_uuid()', 'gen_random_uuid()'],
  ['now()', 'now()'],
  ['current_timestamp', 'CURRENT_TIMESTAMP'],
  ['current_date', 'CURRENT_DATE'],
  ['true', 'true'],
  ['false', 'false'],
  ["'{}'::jsonb", "'{}'::jsonb"],
  ["'[]'::jsonb", "'[]'::jsonb"],
  ["'{}'::json", "'{}'::json"],
  ["'[]'::json", "'[]'::json"],
]);

const FK_ACTIONS = new Set([
  'NO ACTION',
  'RESTRICT',
  'CASCADE',
  'SET NULL',
  'SET DEFAULT',
]);

const NUMERIC_TYPES = new Set([
  'integer',
  'bigint',
  'smallint',
  'numeric',
  'real',
  'double precision',
  'serial',
  'bigserial',
]);

export function createSchemaError(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  return err;
}

/**
 * Validates a PostgreSQL identifier and returns its safely double-quoted form.
 */
export function quoteIdentifier(name, label = 'identifier') {
  if (typeof name !== 'string' || name.length === 0 || name.length > 63) {
    throw createSchemaError(`Invalid ${label}: must be 1 to 63 characters`, 400);
  }
  if (!IDENTIFIER_PATTERN.test(name)) {
    throw createSchemaError(
      `Invalid ${label} "${name}": use letters, digits, and underscores starting with a letter or underscore`,
      400,
    );
  }
  if (name.toLowerCase().startsWith('pg_')) {
    throw createSchemaError(`Reserved system ${label} "${name}" is not allowed`, 403);
  }
  return `"${name}"`;
}

/**
 * Ensures any target schema in the Visual Schema Builder is `public`.
 */
export function assertPublicSchemaTarget(schemaName) {
  if (schemaName === undefined || schemaName === null || schemaName === '') {
    return 'public';
  }
  if (schemaName !== 'public') {
    throw createSchemaError(
      `Schema "${schemaName}" is protected; only the "public" schema can be modified`,
      403,
    );
  }
  return 'public';
}

/**
 * Normalizes and validates a PostgreSQL column data type against a safe allowlist.
 */
export function normalizeColumnType(rawType) {
  if (typeof rawType !== 'string' || !rawType.trim()) {
    throw createSchemaError('Column type is required', 400);
  }
  const normalized = rawType.trim().toLowerCase().replace(/\s+/g, ' ');
  if (TYPE_ALIASES.has(normalized)) {
    return TYPE_ALIASES.get(normalized);
  }

  const varcharMatch = normalized.match(/^(?:varchar|character varying)\((\d+)\)$/);
  if (varcharMatch) {
    const length = Number(varcharMatch[1]);
    if (length >= 1 && length <= 10485760) {
      return `varchar(${length})`;
    }
  }

  const numericMatch = normalized.match(/^(?:numeric|decimal)\((\d+)(?:\s*,\s*(\d+))?\)$/);
  if (numericMatch) {
    const precision = Number(numericMatch[1]);
    const scale = numericMatch[2] === undefined ? null : Number(numericMatch[2]);
    if (precision >= 1 && precision <= 1000 && (scale === null || (scale >= 0 && scale <= precision))) {
      return scale === null ? `numeric(${precision})` : `numeric(${precision},${scale})`;
    }
  }

  throw createSchemaError(`Unsupported column type "${rawType}"`, 400);
}

/**
 * Validates and formats a SQL DEFAULT expression safely without allowing arbitrary SQL injection.
 */
export function formatDefaultExpression(rawDefault, normalizedType) {
  if (rawDefault === undefined || rawDefault === null) {
    return null;
  }
  const trimmed = String(rawDefault).trim();
  if (trimmed === '') {
    return null;
  }

  if (/[;]|--|\/\*|\*\//.test(trimmed)) {
    throw createSchemaError('Invalid characters in default value', 400);
  }

  const lower = trimmed.toLowerCase();
  if (SAFE_DEFAULT_EXPRESSIONS.has(lower)) {
    return SAFE_DEFAULT_EXPRESSIONS.get(lower);
  }

  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    if (!normalizedType || NUMERIC_TYPES.has(normalizedType) || normalizedType.startsWith('numeric(')) {
      return normalizedType ? trimmed : `'${trimmed}'`;
    }
    return `'${trimmed}'`;
  }

  // Reject arbitrary SQL function calls like pg_sleep(5)
  if (/^[a-z_][a-z0-9_]*\s*\(/i.test(trimmed)) {
    throw createSchemaError(`Unsupported default expression "${trimmed}"`, 400);
  }

  // Strip one outer pair of matching single quotes if already quoted, then escape strictly
  let literalBody = trimmed;
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    literalBody = trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return `'${literalBody.replace(/'/g, "''")}'`;
}

function validateFkAction(action, label) {
  if (!action) return 'NO ACTION';
  const upper = String(action).trim().toUpperCase();
  if (!FK_ACTIONS.has(upper)) {
    throw createSchemaError(`Invalid foreign key ${label} action "${action}"`, 400);
  }
  return upper;
}

/**
 * Formats a foreign-key constraint clause while protecting the reserved `auth` schema.
 */
export function formatForeignKeyClause({
  name,
  columns,
  referencedSchema = 'public',
  referencedTable,
  referencedColumns,
  onDelete,
  onUpdate,
}) {
  if (!Array.isArray(columns) || columns.length === 0) {
    throw createSchemaError('Foreign key must specify at least one local column', 400);
  }
  if (!Array.isArray(referencedColumns) || referencedColumns.length !== columns.length) {
    throw createSchemaError('Foreign key referenced columns must match local column count', 400);
  }

  if (referencedSchema !== 'public' && referencedSchema !== 'auth') {
    throw createSchemaError(
      `Foreign keys cannot reference schema "${referencedSchema}"`,
      403,
    );
  }
  if (referencedSchema === 'auth') {
    if (
      referencedTable !== 'users' ||
      referencedColumns.length !== 1 ||
      referencedColumns[0] !== 'id'
    ) {
      throw createSchemaError(
        'Foreign keys targeting the reserved "auth" schema may only reference auth.users(id)',
        403,
      );
    }
  }

  const localColsSql = columns.map((c) => quoteIdentifier(c, 'column name')).join(', ');
  const targetColsSql = referencedColumns
    .map((c) => quoteIdentifier(c, 'referenced column'))
    .join(', ');
  const targetSchemaSql = quoteIdentifier(referencedSchema, 'referenced schema');
  const targetTableSql = quoteIdentifier(referencedTable, 'referenced table');
  const delAction = validateFkAction(onDelete, 'ON DELETE');
  const updAction = validateFkAction(onUpdate, 'ON UPDATE');

  const prefix = name ? `CONSTRAINT ${quoteIdentifier(name, 'constraint name')} ` : '';
  return `${prefix}FOREIGN KEY (${localColsSql}) REFERENCES ${targetSchemaSql}.${targetTableSql} (${targetColsSql}) ON DELETE ${delAction} ON UPDATE ${updAction}`;
}

function inlineReferenceToForeignKey(col) {
  return {
    columns: [col.name],
    referencedSchema: col.references.schema || 'public',
    referencedTable: col.references.table,
    referencedColumns: [col.references.column],
    onDelete: col.references.onDelete,
    onUpdate: col.references.onUpdate,
  };
}

function formatUniqueConstraintClause(uc) {
  if (!Array.isArray(uc.columns) || uc.columns.length === 0) {
    throw createSchemaError('Unique constraint must include at least one column', 400);
  }
  const colsSql = uc.columns.map((c) => quoteIdentifier(c, 'unique column')).join(', ');
  const prefix = uc.name ? `CONSTRAINT ${quoteIdentifier(uc.name, 'constraint name')} ` : '';
  return `${prefix}UNIQUE (${colsSql})`;
}

/**
 * Formats a column definition clause.
 */
export function formatColumnDefinition(col, { includePrimaryKey = false } = {}) {
  const colSql = quoteIdentifier(col.name, 'column name');
  const typeSql = normalizeColumnType(col.type);
  const parts = [colSql, typeSql];

  const isNotNull = col.primaryKey ? true : col.nullable === false;
  if (isNotNull) {
    parts.push('NOT NULL');
  }

  const defaultExpr = formatDefaultExpression(col.defaultValue, typeSql);
  if (defaultExpr !== null) {
    parts.push(`DEFAULT ${defaultExpr}`);
  }

  if (includePrimaryKey && col.primaryKey) {
    parts.push('PRIMARY KEY');
  } else if (col.unique && !col.primaryKey) {
    parts.push('UNIQUE');
  }

  return parts.join(' ');
}

/**
 * Builds DDL statements to create a table in `public`.
 */
export function buildCreateTableStatements(input) {
  assertPublicSchemaTarget(input.schema);
  const tableSql = quoteIdentifier(input.name, 'table name');

  if (!Array.isArray(input.columns) || input.columns.length === 0) {
    throw createSchemaError('Table must have at least one column', 400);
  }

  const seenCols = new Set();
  const definitions = [];
  const primaryKeyCols = new Set(input.primaryKey || []);
  const foreignKeys = [...(input.foreignKeys || [])];

  for (const col of input.columns) {
    if (seenCols.has(col.name)) {
      throw createSchemaError(`Duplicate column name "${col.name}"`, 400);
    }
    seenCols.add(col.name);

    definitions.push(formatColumnDefinition(col));
    if (col.primaryKey) {
      primaryKeyCols.add(col.name);
    }
    if (col.references) {
      foreignKeys.push(inlineReferenceToForeignKey(col));
    }
  }

  if (primaryKeyCols.size > 0) {
    const pkColsSql = Array.from(primaryKeyCols)
      .map((c) => quoteIdentifier(c, 'primary key column'))
      .join(', ');
    definitions.push(`PRIMARY KEY (${pkColsSql})`);
  }

  for (const uc of input.uniqueConstraints || []) {
    definitions.push(formatUniqueConstraintClause(uc));
  }

  for (const fk of foreignKeys) {
    definitions.push(formatForeignKeyClause(fk));
  }

  return [`CREATE TABLE "public".${tableSql} (\n  ${definitions.join(',\n  ')}\n)`];
}

/**
 * Builds atomic DDL statements to alter a table in `public`.
 */
export function buildAlterTableStatements(tableName, patch) {
  assertPublicSchemaTarget(patch.schema);
  const tableSql = quoteIdentifier(tableName, 'table name');
  const statements = [];

  for (const constraintName of patch.dropForeignKeys || []) {
    statements.push(
      `ALTER TABLE "public".${tableSql} DROP CONSTRAINT ${quoteIdentifier(constraintName, 'constraint name')}`,
    );
  }

  for (const constraintName of patch.dropUniqueConstraints || []) {
    statements.push(
      `ALTER TABLE "public".${tableSql} DROP CONSTRAINT ${quoteIdentifier(constraintName, 'constraint name')}`,
    );
  }

  if (patch.dropPrimaryKey) {
    statements.push(
      `ALTER TABLE "public".${tableSql} DROP CONSTRAINT ${quoteIdentifier(patch.dropPrimaryKey, 'primary key constraint')}`,
    );
  }

  for (const colName of patch.dropColumns || []) {
    statements.push(
      `ALTER TABLE "public".${tableSql} DROP COLUMN ${quoteIdentifier(colName, 'column name')}`,
    );
  }

  for (const col of patch.addColumns || []) {
    statements.push(
      `ALTER TABLE "public".${tableSql} ADD COLUMN ${formatColumnDefinition(col, { includePrimaryKey: true })}`,
    );
    if (col.references) {
      statements.push(
        `ALTER TABLE "public".${tableSql} ADD ${formatForeignKeyClause(inlineReferenceToForeignKey(col))}`,
      );
    }
  }

  for (const col of patch.alterColumns || []) {
    let activeColSql = quoteIdentifier(col.name, 'column name');

    if (col.newName && col.newName !== col.name) {
      const newColSql = quoteIdentifier(col.newName, 'new column name');
      statements.push(
        `ALTER TABLE "public".${tableSql} RENAME COLUMN ${activeColSql} TO ${newColSql}`,
      );
      activeColSql = newColSql;
    }

    const hasDefaultChange = col.defaultValue !== undefined;
    const isClearingDefault =
      hasDefaultChange &&
      (col.defaultValue === null || String(col.defaultValue).trim() === '');

    if (col.type !== undefined && hasDefaultChange) {
      statements.push(
        `ALTER TABLE "public".${tableSql} ALTER COLUMN ${activeColSql} DROP DEFAULT`,
      );
    }

    let normalizedType = null;
    if (col.type !== undefined) {
      normalizedType = normalizeColumnType(col.type);
      statements.push(
        `ALTER TABLE "public".${tableSql} ALTER COLUMN ${activeColSql} TYPE ${normalizedType} USING ${activeColSql}::${normalizedType}`,
      );
    }

    if (col.nullable === false) {
      statements.push(
        `ALTER TABLE "public".${tableSql} ALTER COLUMN ${activeColSql} SET NOT NULL`,
      );
    } else if (col.nullable === true) {
      statements.push(
        `ALTER TABLE "public".${tableSql} ALTER COLUMN ${activeColSql} DROP NOT NULL`,
      );
    }

    if (hasDefaultChange) {
      if (isClearingDefault) {
        if (col.type === undefined) {
          statements.push(
            `ALTER TABLE "public".${tableSql} ALTER COLUMN ${activeColSql} DROP DEFAULT`,
          );
        }
      } else {
        const defaultExpr = formatDefaultExpression(col.defaultValue, normalizedType);
        statements.push(
          `ALTER TABLE "public".${tableSql} ALTER COLUMN ${activeColSql} SET DEFAULT ${defaultExpr}`,
        );
      }
    }
  }

  if (Array.isArray(patch.addPrimaryKey) && patch.addPrimaryKey.length > 0) {
    const pkColsSql = patch.addPrimaryKey
      .map((c) => quoteIdentifier(c, 'primary key column'))
      .join(', ');
    statements.push(`ALTER TABLE "public".${tableSql} ADD PRIMARY KEY (${pkColsSql})`);
  }

  for (const uc of patch.addUniqueConstraints || []) {
    statements.push(`ALTER TABLE "public".${tableSql} ADD ${formatUniqueConstraintClause(uc)}`);
  }

  for (const fk of patch.addForeignKeys || []) {
    statements.push(`ALTER TABLE "public".${tableSql} ADD ${formatForeignKeyClause(fk)}`);
  }

  if (patch.newName && patch.newName !== tableName) {
    statements.push(
      `ALTER TABLE "public".${tableSql} RENAME TO ${quoteIdentifier(patch.newName, 'new table name')}`,
    );
  }

  if (statements.length === 0) {
    throw createSchemaError('No table alterations specified', 400);
  }

  return statements;
}

/**
 * Builds DDL statements to drop a table in `public`.
 */
export function buildDropTableStatements(tableName, { schema, cascade = false } = {}) {
  assertPublicSchemaTarget(schema);
  const tableSql = quoteIdentifier(tableName, 'table name');
  return [`DROP TABLE "public".${tableSql}${cascade ? ' CASCADE' : ''}`];
}
