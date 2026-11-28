import { createSchemaError, quoteIdentifier } from './schema-ddl.js';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function createTableContext(table) {
  const columns = new Map();
  for (const col of table.columns) {
    columns.set(col.name, col);
  }
  return {
    name: table.name,
    quotedName: quoteIdentifier(table.name, 'table name'),
    columns,
  };
}

function requireColumn(tableCtx, columnName, context = 'column') {
  const col = tableCtx.columns.get(columnName);
  if (!col) {
    throw createSchemaError(
      `Unknown ${context} "${columnName}" on table "${tableCtx.name}"`,
      400,
    );
  }
  return {
    meta: col,
    sql: quoteIdentifier(col.name, context),
  };
}

function serializeValue(colMeta, value) {
  if (
    value !== null &&
    value !== undefined &&
    typeof value === 'object' &&
    (colMeta.type === 'json' || colMeta.type === 'jsonb')
  ) {
    return JSON.stringify(value);
  }
  return value;
}

const COMPARISON_OPS = new Map([
  ['eq', '='],
  ['neq', '<>'],
  ['gt', '>'],
  ['gte', '>='],
  ['lt', '<'],
  ['lte', '<='],
]);

const PATTERN_OPS = new Map([
  ['like', 'LIKE'],
  ['ilike', 'ILIKE'],
]);

const IS_LITERALS = new Map([
  ['null', 'IS NULL'],
  ['not_null', 'IS NOT NULL'],
  ['true', 'IS TRUE'],
  ['false', 'IS FALSE'],
]);

function parseInList(rawArg) {
  if (!rawArg.startsWith('(') || !rawArg.endsWith(')')) {
    throw createSchemaError('Invalid "in." filter: expected format in.(val1,val2)', 400);
  }
  const inner = rawArg.slice(1, -1);
  if (inner === '') {
    return [];
  }

  const items = [];
  let i = 0;
  while (i <= inner.length) {
    if (i === inner.length) {
      items.push('');
      break;
    }

    if (inner[i] === '"') {
      i += 1;
      let buf = '';
      let closed = false;
      while (i < inner.length) {
        if (inner[i] === '\\' && i + 1 < inner.length) {
          buf += inner[i + 1];
          i += 2;
        } else if (inner[i] === '"' && inner[i + 1] === '"') {
          buf += '"';
          i += 2;
        } else if (inner[i] === '"') {
          closed = true;
          i += 1;
          break;
        } else {
          buf += inner[i];
          i += 1;
        }
      }
      if (!closed) {
        throw createSchemaError('Unterminated quoted value in "in." filter', 400);
      }
      items.push(buf);
      if (i < inner.length) {
        if (inner[i] !== ',') {
          throw createSchemaError('Expected comma after quoted value in "in." filter', 400);
        }
        i += 1;
      } else {
        break;
      }
    } else {
      const nextComma = inner.indexOf(',', i);
      if (nextComma === -1) {
        items.push(inner.slice(i));
        break;
      }
      items.push(inner.slice(i, nextComma));
      i = nextComma + 1;
    }
  }

  return items;
}

function compileSingleFilter(colSql, rawFilter, params) {
  if (typeof rawFilter !== 'string' || rawFilter.length === 0) {
    throw createSchemaError('Filter value must be an operator-prefixed string', 400);
  }

  const dotIdx = rawFilter.indexOf('.');
  if (dotIdx <= 0) {
    throw createSchemaError(
      `Invalid filter "${rawFilter}": expected operator prefix (e.g. eq., neq., gt.)`,
      400,
    );
  }

  const op = rawFilter.slice(0, dotIdx);
  const val = rawFilter.slice(dotIdx + 1);

  if (COMPARISON_OPS.has(op)) {
    params.push(val);
    return `${colSql} ${COMPARISON_OPS.get(op)} $${params.length}`;
  }

  if (PATTERN_OPS.has(op)) {
    params.push(val.replace(/\*/g, '%'));
    return `${colSql} ${PATTERN_OPS.get(op)} $${params.length}`;
  }

  if (op === 'in') {
    const items = parseInList(val);
    if (items.length === 0) {
      return 'FALSE';
    }
    const placeholders = items.map((item) => {
      params.push(item);
      return `$${params.length}`;
    });
    return `${colSql} IN (${placeholders.join(', ')})`;
  }

  if (op === 'is') {
    const isClause = IS_LITERALS.get(val.toLowerCase());
    if (!isClause) {
      throw createSchemaError(
        `Invalid "is." filter value "${val}": expected null, not_null, true, or false`,
        400,
      );
    }
    return `${colSql} ${isClause}`;
  }

  throw createSchemaError(`Unsupported filter operator "${op}"`, 400);
}

function compileWhereClause(tableCtx, queryParams, params, allowedNonColumnKeys) {
  const clauses = [];

  for (const [key, rawValue] of Object.entries(queryParams || {})) {
    if (allowedNonColumnKeys.has(key)) {
      continue;
    }

    const { sql: colSql } = requireColumn(tableCtx, key, 'filter column');
    const filters = Array.isArray(rawValue) ? rawValue : [rawValue];
    for (const filterStr of filters) {
      clauses.push(compileSingleFilter(colSql, filterStr, params));
    }
  }

  return clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
}

function compileColumnProjection(tableCtx, selectParam) {
  if (selectParam === undefined || selectParam === null || selectParam === '' || selectParam === '*') {
    return '*';
  }
  if (typeof selectParam !== 'string') {
    throw createSchemaError('Invalid select parameter', 400);
  }
  const cols = selectParam.split(',').map((s) => s.trim());
  if (cols.some((c) => c.length === 0)) {
    throw createSchemaError('Invalid select column list', 400);
  }
  return cols
    .map((c) => (c === '*' ? '*' : requireColumn(tableCtx, c, 'select column').sql))
    .join(', ');
}

const ORDER_DIRECTIONS = new Map([
  ['asc', 'ASC'],
  ['desc', 'DESC'],
]);

function compileOrderClause(tableCtx, orderParam) {
  if (orderParam === undefined) {
    return '';
  }
  if (typeof orderParam !== 'string' || orderParam.trim() === '') {
    throw createSchemaError('Invalid order parameter', 400);
  }

  const terms = orderParam.split(',').map((s) => s.trim());
  if (terms.some((t) => t.length === 0)) {
    throw createSchemaError('Invalid order clause', 400);
  }

  const parts = terms.map((term) => {
    const segments = term.split('.');
    if (segments.length > 2) {
      throw createSchemaError(`Invalid order term "${term}"`, 400);
    }

    const [colName, rawDir] = segments;
    const { sql: colSql } = requireColumn(tableCtx, colName, 'order column');
    const dir = rawDir ? ORDER_DIRECTIONS.get(rawDir.toLowerCase()) : 'ASC';
    if (!dir) {
      throw createSchemaError(
        `Invalid sort direction "${rawDir}": expected asc or desc`,
        400,
      );
    }

    return `${colSql} ${dir}`;
  });

  return ` ORDER BY ${parts.join(', ')}`;
}

function parseNonNegativeIntParam(rawValue, name) {
  if (typeof rawValue !== 'string' || !/^\d+$/.test(rawValue)) {
    throw createSchemaError(`Invalid ${name} parameter: must be a non-negative integer`, 400);
  }
  const parsed = Number.parseInt(rawValue, 10);
  if (!Number.isSafeInteger(parsed)) {
    throw createSchemaError(`Invalid ${name} parameter: integer overflow`, 400);
  }
  return parsed;
}

function compilePaginationClause(queryParams, params, config = {}) {
  const maxLimit = config?.restMaxLimit ?? 1000;
  const defaultLimit = Math.min(config?.restDefaultLimit ?? 100, maxLimit);

  const effectiveLimit =
    queryParams.limit === undefined
      ? defaultLimit
      : Math.min(parseNonNegativeIntParam(queryParams.limit, 'limit'), maxLimit);

  params.push(effectiveLimit);
  let sql = ` LIMIT $${params.length}`;

  if (queryParams.offset !== undefined) {
    const offset = parseNonNegativeIntParam(queryParams.offset, 'offset');
    if (offset > 0) {
      params.push(offset);
      sql += ` OFFSET $${params.length}`;
    }
  }

  return sql;
}

/**
 * Compiles a parameterized SELECT query for `GET /rest/<table>`.
 */
export function compileSelectQuery(table, queryParams = {}, config = {}) {
  const tableCtx = createTableContext(table);
  const params = [];
  const selectSql = compileColumnProjection(tableCtx, queryParams.select);
  const whereSql = compileWhereClause(
    tableCtx,
    queryParams,
    params,
    new Set(['select', 'order', 'limit', 'offset']),
  );
  const orderSql = compileOrderClause(tableCtx, queryParams.order);
  const paginationSql = compilePaginationClause(queryParams, params, config);
  return {
    sql: `SELECT ${selectSql} FROM "public".${tableCtx.quotedName}${whereSql}${orderSql}${paginationSql}`,
    params,
  };
}

/**
 * Compiles a parameterized INSERT query for `POST /rest/<table>`.
 */
export function compileInsertQuery(table, body) {
  const rows = Array.isArray(body) ? body : [body];
  if (rows.length === 0 || rows.some((row) => !isPlainObject(row))) {
    throw createSchemaError(
      'Request body must be a JSON object or a non-empty array of JSON objects',
      400,
    );
  }

  const tableCtx = createTableContext(table);
  const columnOrder = [];
  const seenCols = new Set();
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (row[key] === undefined) continue;
      requireColumn(tableCtx, key, 'column');
      if (!seenCols.has(key)) {
        seenCols.add(key);
        columnOrder.push(key);
      }
    }
  }

  if (columnOrder.length === 0) {
    if (rows.length > 1) {
      throw createSchemaError('Bulk insert rows must specify at least one column', 400);
    }
    return {
      sql: `INSERT INTO "public".${tableCtx.quotedName} DEFAULT VALUES RETURNING *`,
      params: [],
    };
  }

  const colsSql = columnOrder
    .map((colName) => quoteIdentifier(colName, 'column'))
    .join(', ');
  const params = [];
  const valueTuples = rows.map((row) => {
    const placeholders = columnOrder.map((colName) => {
      if (!Object.hasOwn(row, colName) || row[colName] === undefined) {
        return 'DEFAULT';
      }
      const colMeta = tableCtx.columns.get(colName);
      params.push(serializeValue(colMeta, row[colName]));
      return `$${params.length}`;
    });
    return `(${placeholders.join(', ')})`;
  });

  return {
    sql: `INSERT INTO "public".${tableCtx.quotedName} (${colsSql}) VALUES ${valueTuples.join(', ')} RETURNING *`,
    params,
  };
}

/**
 * Compiles a parameterized UPDATE query for `PATCH /rest/<table>`.
 */
export function compileUpdateQuery(table, body, queryParams = {}) {
  if (!isPlainObject(body)) {
    throw createSchemaError('PATCH body must be a JSON object', 400);
  }

  const entries = Object.entries(body).filter(([, value]) => value !== undefined);
  if (entries.length === 0) {
    throw createSchemaError('PATCH body must specify at least one column to update', 400);
  }

  const tableCtx = createTableContext(table);
  const params = [];

  const setClauses = entries.map(([colName, value]) => {
    const { meta, sql: colSql } = requireColumn(tableCtx, colName, 'column');
    params.push(serializeValue(meta, value));
    return `${colSql} = $${params.length}`;
  });

  const whereSql = compileWhereClause(tableCtx, queryParams, params, new Set());

  return {
    sql: `UPDATE "public".${tableCtx.quotedName} SET ${setClauses.join(', ')}${whereSql} RETURNING *`,
    params,
  };
}

/**
 * Compiles a parameterized DELETE query for `DELETE /rest/<table>`.
 */
export function compileDeleteQuery(table, queryParams = {}) {
  const tableCtx = createTableContext(table);
  const params = [];
  const whereSql = compileWhereClause(tableCtx, queryParams, params, new Set());

  return {
    sql: `DELETE FROM "public".${tableCtx.quotedName}${whereSql} RETURNING *`,
    params,
  };
}
