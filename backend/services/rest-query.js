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

function qualifyColumnSql(colSql, tableAlias) {
  return tableAlias ? `${tableAlias}.${colSql}` : colSql;
}

function buildOwnershipPredicate(policy, tableAlias, params) {
  if (!policy?.ownershipColumn || !policy?.ownerSub) {
    return null;
  }
  const ownerColSql = qualifyColumnSql(
    quoteIdentifier(policy.ownershipColumn, 'ownership column'),
    tableAlias,
  );
  params.push(policy.ownerSub);
  return `${ownerColSql} = $${params.length}`;
}

function compileWhereClause(
  tableCtx,
  queryParams,
  params,
  allowedNonColumnKeys,
  tableAlias = null,
  ownershipPolicy = null,
) {
  const clauses = [];

  const ownerPredicate = buildOwnershipPredicate(ownershipPolicy, tableAlias, params);
  if (ownerPredicate) {
    clauses.push(ownerPredicate);
  }

  for (const [key, rawValue] of Object.entries(queryParams || {})) {
    if (allowedNonColumnKeys.has(key)) {
      continue;
    }

    const { sql: colSql } = requireColumn(tableCtx, key, 'filter column');
    const qualifiedColSql = qualifyColumnSql(colSql, tableAlias);
    const filters = Array.isArray(rawValue) ? rawValue : [rawValue];
    for (const filterStr of filters) {
      clauses.push(compileSingleFilter(qualifiedColSql, filterStr, params));
    }
  }

  return clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
}

const SELECT_IDENT_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function assertSelectIdentifier(token, label) {
  if (!SELECT_IDENT_PATTERN.test(token)) {
    throw createSchemaError(`Invalid ${label} "${token}" in select parameter`, 400);
  }
  return token;
}

function skipWhitespace(str, pos) {
  let i = pos;
  while (i < str.length && /\s/.test(str[i])) {
    i += 1;
  }
  return i;
}

function readSelectToken(str, startPos) {
  let pos = startPos;
  while (pos < str.length && !/[,():!\s]/.test(str[pos])) {
    pos += 1;
  }
  return { token: str.slice(startPos, pos), nextPos: pos };
}

function parseSelectList(str, startPos, stopAtParen) {
  const items = [];
  let pos = skipWhitespace(str, startPos);

  if (pos >= str.length || (stopAtParen && str[pos] === ')')) {
    throw createSchemaError('Invalid select parameter: empty column or relation list', 400);
  }

  while (pos < str.length) {
    pos = skipWhitespace(str, pos);
    if (pos >= str.length || str[pos] === ',' || str[pos] === ')') {
      throw createSchemaError('Invalid select parameter: unexpected separator or empty item', 400);
    }

    if (str[pos] === '*') {
      items.push({ type: 'wildcard' });
      pos = skipWhitespace(str, pos + 1);
    } else {
      const first = readSelectToken(str, pos);
      const firstToken = first.token;
      if (!firstToken) {
        throw createSchemaError('Invalid select parameter', 400);
      }

      pos = skipWhitespace(str, first.nextPos);

      let alias = null;
      let targetName = firstToken;
      if (pos < str.length && str[pos] === ':') {
        alias = assertSelectIdentifier(firstToken, 'alias');
        pos = skipWhitespace(str, pos + 1);
        const rel = readSelectToken(str, pos);
        targetName = rel.token;
        if (!targetName) {
          throw createSchemaError('Invalid select parameter: missing relation name after alias', 400);
        }
        pos = skipWhitespace(str, rel.nextPos);
      }

      let hint = null;
      if (pos < str.length && str[pos] === '!') {
        pos = skipWhitespace(str, pos + 1);
        const hintRead = readSelectToken(str, pos);
        hint = hintRead.token;
        if (!hint) {
          throw createSchemaError('Invalid select parameter: missing foreign key hint after "!"', 400);
        }
        assertSelectIdentifier(hint, 'foreign key hint');
        pos = skipWhitespace(str, hintRead.nextPos);
      }

      if (pos < str.length && str[pos] === '(') {
        const relation = assertSelectIdentifier(targetName, 'relation');
        const nested = parseSelectList(str, pos + 1, true);
        pos = nested.nextPos;
        if (pos >= str.length || str[pos] !== ')') {
          throw createSchemaError('Invalid select parameter: expected closing ")"', 400);
        }
        pos = skipWhitespace(str, pos + 1);
        items.push({
          type: 'embed',
          alias,
          relation,
          hint,
          items: nested.items,
        });
      } else {
        if (alias !== null || hint !== null) {
          throw createSchemaError(
            'Invalid select parameter: alias and foreign key hints are only supported on embedded relations',
            400,
          );
        }
        items.push({
          type: 'column',
          name: targetName,
        });
      }
    }

    if (pos >= str.length) {
      if (stopAtParen) {
        throw createSchemaError('Invalid select parameter: missing closing ")"', 400);
      }
      break;
    }

    if (str[pos] === ')') {
      if (!stopAtParen) {
        throw createSchemaError('Invalid select parameter: unexpected ")"', 400);
      }
      break;
    }

    if (str[pos] === ',') {
      pos += 1;
      const afterComma = skipWhitespace(str, pos);
      if (afterComma >= str.length || (stopAtParen && str[afterComma] === ')')) {
        throw createSchemaError('Invalid select parameter: trailing comma', 400);
      }
      continue;
    }

    throw createSchemaError(`Invalid select parameter near "${str.slice(pos, pos + 16)}"`, 400);
  }

  return { items, nextPos: pos };
}

function parseSelectExpression(selectParam) {
  if (selectParam === undefined || selectParam === null || selectParam === '' || selectParam === '*') {
    return [{ type: 'wildcard' }];
  }
  if (typeof selectParam !== 'string') {
    throw createSchemaError('Invalid select parameter', 400);
  }
  const { items, nextPos } = parseSelectList(selectParam, 0, false);
  if (nextPos !== selectParam.length) {
    throw createSchemaError('Invalid select parameter', 400);
  }
  return items;
}

function formatFkHintExample(relationName, candidate) {
  const fk = candidate.fk;
  const hint = fk.columns.length === 1 ? fk.columns[0] : fk.name;
  return `${relationName}!${hint}(...)`;
}

function resolveRelationship(currentTable, relationName, hint, tablesByName) {
  const targetTable = tablesByName.get(relationName);
  if (!targetTable) {
    throw createSchemaError(
      `Unknown relation "${relationName}" on table "${currentTable.name}"`,
      400,
    );
  }

  const candidates = [];

  for (const fk of currentTable.foreignKeys || []) {
    if (fk.referencedSchema === 'public' && fk.referencedTable === relationName) {
      candidates.push({
        cardinality: 'm2o',
        fk,
        targetTable,
        localColumns: fk.columns,
        remoteColumns: fk.referencedColumns,
      });
    }
  }

  for (const fk of targetTable.foreignKeys || []) {
    if (fk.referencedSchema === 'public' && fk.referencedTable === currentTable.name) {
      candidates.push({
        cardinality: 'o2m',
        fk,
        targetTable,
        localColumns: fk.referencedColumns,
        remoteColumns: fk.columns,
      });
    }
  }

  if (candidates.length === 0) {
    throw createSchemaError(
      `Could not find a foreign key relationship between "${currentTable.name}" and "${relationName}"`,
      400,
    );
  }

  if (hint) {
    const matched = candidates.filter(
      (candidate) =>
        candidate.fk.name === hint ||
        (candidate.fk.columns.length === 1 && candidate.fk.columns[0] === hint),
    );
    if (matched.length === 0) {
      throw createSchemaError(
        `No foreign key relationship between "${currentTable.name}" and "${relationName}" matches hint "${hint}"`,
        400,
      );
    }
    if (matched.length === 2 && matched[0].fk.name === matched[1].fk.name) {
      // Self-referential FK: a column hint names the local FK column pointing to the parent row.
      const m2o = matched.find(
        (candidate) =>
          candidate.cardinality === 'm2o' &&
          candidate.fk.columns.length === 1 &&
          candidate.fk.columns[0] === hint,
      );
      if (m2o) {
        return m2o;
      }
    }
    if (matched.length > 1) {
      throw createSchemaError(
        `Ambiguous relationship between "${currentTable.name}" and "${relationName}" for hint "${hint}"`,
        400,
      );
    }
    return matched[0];
  }

  if (candidates.length > 1) {
    const suggestions = candidates
      .map((candidate) => `"${formatFkHintExample(relationName, candidate)}"`)
      .join(' or ');
    throw createSchemaError(
      `Ambiguous relationship between "${currentTable.name}" and "${relationName}"; specify a disambiguation hint such as ${suggestions}`,
      400,
    );
  }

  return candidates[0];
}

function recordOutputField(seenFields, fieldName, hintTarget) {
  if (seenFields.has(fieldName)) {
    const aliasTip = hintTarget ? `; use an alias like "alias:${hintTarget}(...)"` : '';
    throw createSchemaError(
      `Duplicate output field "${fieldName}" in select${aliasTip}`,
      400,
    );
  }
  seenFields.add(fieldName);
}

function compileSelectProjection(table, items, tableAlias, depth, state) {
  const tableCtx = createTableContext(table);
  const seenFields = new Set();
  const sqlParts = [];

  for (const item of items) {
    if (item.type === 'wildcard') {
      if (table.columns.length === 0) {
        sqlParts.push(`${tableAlias}.*`);
      } else {
        for (const col of table.columns) {
          recordOutputField(seenFields, col.name);
          sqlParts.push(`${tableAlias}.${quoteIdentifier(col.name, 'select column')}`);
        }
      }
      continue;
    }

    if (item.type === 'column') {
      const { sql: colSql } = requireColumn(tableCtx, item.name, 'select column');
      recordOutputField(seenFields, item.name);
      sqlParts.push(`${tableAlias}.${colSql}`);
      continue;
    }

    if (item.type === 'embed') {
      const nextDepth = depth + 1;
      if (nextDepth > state.maxJoinDepth) {
        throw createSchemaError(
          `Query exceeds maximum join nesting depth of ${state.maxJoinDepth}`,
          400,
        );
      }

      const rel = resolveRelationship(table, item.relation, item.hint, state.tablesByName);
      const targetPolicy = state.authorizeEmbed ? state.authorizeEmbed(rel.targetTable) : null;
      const outputKey = item.alias || item.relation;
      recordOutputField(seenFields, outputKey, item.relation);

      state.aliasCounter += 1;
      const childAlias = `"e${state.aliasCounter}"`;
      const rowAlias = `"r${state.aliasCounter}"`;
      const childSelectSql = compileSelectProjection(
        rel.targetTable,
        item.items,
        childAlias,
        nextDepth,
        state,
      );

      const quotedTargetTable = quoteIdentifier(rel.targetTable.name, 'table name');
      const whereParts = rel.localColumns.map(
        (localCol, idx) =>
          `${childAlias}.${quoteIdentifier(rel.remoteColumns[idx], 'column')} = ${tableAlias}.${quoteIdentifier(localCol, 'column')}`,
      );
      const ownerPredicate = buildOwnershipPredicate(targetPolicy, childAlias, state.params);
      if (ownerPredicate) {
        whereParts.push(ownerPredicate);
      }
      const childWhereSql = whereParts.join(' AND ');
      const outputAliasSql = quoteIdentifier(outputKey, 'alias');

      if (rel.cardinality === 'm2o') {
        sqlParts.push(
          `(SELECT row_to_json(${rowAlias}) FROM (SELECT ${childSelectSql} FROM "public".${quotedTargetTable} AS ${childAlias} WHERE ${childWhereSql} LIMIT 1) AS ${rowAlias}) AS ${outputAliasSql}`,
        );
      } else {
        const orderSql =
          rel.targetTable.primaryKey && rel.targetTable.primaryKey.length > 0
            ? ` ORDER BY ${rel.targetTable.primaryKey.map((pk) => `${childAlias}.${quoteIdentifier(pk, 'column')} ASC`).join(', ')}`
            : '';
        state.params.push(state.embedLimit);
        const limitPlaceholder = `$${state.params.length}`;
        sqlParts.push(
          `COALESCE((SELECT json_agg(${rowAlias}) FROM (SELECT ${childSelectSql} FROM "public".${quotedTargetTable} AS ${childAlias} WHERE ${childWhereSql}${orderSql} LIMIT ${limitPlaceholder}) AS ${rowAlias}), '[]'::json) AS ${outputAliasSql}`,
        );
      }
    }
  }

  return sqlParts.join(', ');
}

const ORDER_DIRECTIONS = new Map([
  ['asc', 'ASC'],
  ['desc', 'DESC'],
]);

function compileOrderClause(tableCtx, orderParam, tableAlias = null) {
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

    return `${qualifyColumnSql(colSql, tableAlias)} ${dir}`;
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

function resolvePaginationLimits(config = {}) {
  const maxLimit = config?.restMaxLimit ?? 1000;
  const defaultLimit = Math.min(config?.restDefaultLimit ?? 100, maxLimit);
  const embedLimit = Math.min(config?.restEmbedLimit ?? defaultLimit, maxLimit);
  return { maxLimit, defaultLimit, embedLimit };
}

function compilePaginationClause(queryParams, params, config = {}) {
  const { maxLimit, defaultLimit } = resolvePaginationLimits(config);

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
export function compileSelectQuery(
  table,
  queryParams = {},
  config = {},
  schemaGraph = null,
  authContext = null,
) {
  const tableCtx = createTableContext(table);
  const rootAlias = '"t0"';
  const params = [];
  const tablesByName = new Map();
  for (const t of schemaGraph?.tables ?? [table]) {
    tablesByName.set(t.name, t);
  }

  const { embedLimit } = resolvePaginationLimits(config);
  const maxJoinDepth = config?.restMaxJoinDepth ?? 3;

  const selectItems = parseSelectExpression(queryParams.select);
  const selectSql = compileSelectProjection(table, selectItems, rootAlias, 0, {
    params,
    aliasCounter: 0,
    tablesByName,
    maxJoinDepth,
    embedLimit,
    authorizeEmbed: authContext?.authorizeEmbed ?? null,
  });
  const whereSql = compileWhereClause(
    tableCtx,
    queryParams,
    params,
    new Set(['select', 'order', 'limit', 'offset']),
    rootAlias,
    authContext?.ownershipPolicy ?? null,
  );
  const orderSql = compileOrderClause(tableCtx, queryParams.order, rootAlias);
  const paginationSql = compilePaginationClause(queryParams, params, config);
  return {
    sql: `SELECT ${selectSql} FROM "public".${tableCtx.quotedName} AS ${rootAlias}${whereSql}${orderSql}${paginationSql}`,
    params,
  };
}

function assertOwnershipWriteMatch(record, ownershipPolicy, actionVerb) {
  const ownerCol = ownershipPolicy?.ownershipColumn;
  const ownerSub = ownershipPolicy?.ownerSub;
  if (
    ownerCol &&
    ownerSub &&
    Object.hasOwn(record, ownerCol) &&
    record[ownerCol] !== undefined &&
    record[ownerCol] !== ownerSub
  ) {
    throw createSchemaError(
      `Cannot ${actionVerb} ownership column "${ownerCol}" to another user`,
      403,
    );
  }
  return ownerCol && ownerSub ? { ownerCol, ownerSub } : null;
}

/**
 * Compiles a parameterized INSERT query for `POST /rest/<table>`.
 */
export function compileInsertQuery(table, body, ownershipPolicy = null) {
  const rawRows = Array.isArray(body) ? body : [body];
  if (rawRows.length === 0 || rawRows.some((row) => !isPlainObject(row))) {
    throw createSchemaError(
      'Request body must be a JSON object or a non-empty array of JSON objects',
      400,
    );
  }

  const rows = rawRows.map((row) => {
    const ownership = assertOwnershipWriteMatch(row, ownershipPolicy, 'assign');
    return ownership ? { ...row, [ownership.ownerCol]: ownership.ownerSub } : row;
  });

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
export function compileUpdateQuery(table, body, queryParams = {}, ownershipPolicy = null) {
  if (!isPlainObject(body)) {
    throw createSchemaError('PATCH body must be a JSON object', 400);
  }

  const entries = Object.entries(body).filter(([, value]) => value !== undefined);
  if (entries.length === 0) {
    throw createSchemaError('PATCH body must specify at least one column to update', 400);
  }

  assertOwnershipWriteMatch(body, ownershipPolicy, 'modify');

  const tableCtx = createTableContext(table);
  const params = [];

  const setClauses = entries.map(([colName, value]) => {
    const { meta, sql: colSql } = requireColumn(tableCtx, colName, 'column');
    params.push(serializeValue(meta, value));
    return `${colSql} = $${params.length}`;
  });

  const whereSql = compileWhereClause(
    tableCtx,
    queryParams,
    params,
    new Set(),
    null,
    ownershipPolicy,
  );

  return {
    sql: `UPDATE "public".${tableCtx.quotedName} SET ${setClauses.join(', ')}${whereSql} RETURNING *`,
    params,
  };
}

/**
 * Compiles a parameterized DELETE query for `DELETE /rest/<table>`.
 */
export function compileDeleteQuery(table, queryParams = {}, ownershipPolicy = null) {
  const tableCtx = createTableContext(table);
  const params = [];
  const whereSql = compileWhereClause(
    tableCtx,
    queryParams,
    params,
    new Set(),
    null,
    ownershipPolicy,
  );

  return {
    sql: `DELETE FROM "public".${tableCtx.quotedName}${whereSql} RETURNING *`,
    params,
  };
}
