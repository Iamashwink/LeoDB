export const FILTER_OPERATORS = [
  {
    op: 'eq',
    syntax: 'col=eq.<value>',
    sql: '= $n',
    example: '?status=eq.published',
    notes: 'Exact equality match.',
  },
  {
    op: 'neq',
    syntax: 'col=neq.<value>',
    sql: '<> $n',
    example: '?status=neq.archived',
    notes: 'Not equal.',
  },
  {
    op: 'gt',
    syntax: 'col=gt.<value>',
    sql: '> $n',
    example: '?price=gt.25',
    notes: 'Strictly greater than.',
  },
  {
    op: 'gte',
    syntax: 'col=gte.<value>',
    sql: '>= $n',
    example: '?price=gte.25',
    notes: 'Greater than or equal to.',
  },
  {
    op: 'lt',
    syntax: 'col=lt.<value>',
    sql: '< $n',
    example: '?price=lt.100',
    notes: 'Strictly less than.',
  },
  {
    op: 'lte',
    syntax: 'col=lte.<value>',
    sql: '<= $n',
    example: '?price=lte.100',
    notes: 'Less than or equal to.',
  },
  {
    op: 'like',
    syntax: 'col=like.<pattern>',
    sql: 'LIKE $n',
    example: '?title=like.*Guide',
    notes: 'Case-sensitive pattern match; * is converted to %.',
  },
  {
    op: 'ilike',
    syntax: 'col=ilike.<pattern>',
    sql: 'ILIKE $n',
    example: '?title=ilike.*leodb*',
    notes: 'Case-insensitive pattern match; * is converted to %.',
  },
  {
    op: 'in',
    syntax: 'col=in.(v1,v2,...)',
    sql: 'IN ($n, ...)',
    example: '?category=in.(tools,books) or ?name=in.("A, B","C")',
    notes: 'Match any value in list; quote items containing commas/parentheses. Empty in.() returns [].',
  },
  {
    op: 'is',
    syntax: 'col=is.<literal>',
    sql: 'IS NULL / IS TRUE ...',
    example: '?deleted_at=is.null or ?published=is.true',
    notes: 'Allowlist only: null, not_null, true, false.',
  },
];

export const STATUS_CODES = [
  { code: '200', meaning: 'OK — JSON array of matching, updated, or deleted rows' },
  { code: '201', meaning: 'Created — JSON array of inserted row(s)' },
  { code: '400', meaning: 'Bad Request — invalid query syntax, unknown column/relation, or constraint failure' },
  { code: '401', meaning: 'Unauthorized — missing/invalid x-api-key or missing/invalid End User JWT' },
  { code: '403', meaning: 'Forbidden — role mismatch, ownership violation, stale rule, or ungranted/revoked Service Key' },
  { code: '404', meaning: 'Not Found — unknown table or non-public schema target' },
  { code: '409', meaning: 'Conflict — unique constraint violation' },
  { code: '503', meaning: 'Unavailable — Project is STOPPED or not RUNNING' },
];

function isNumericType(colType = '') {
  return (
    colType === 'integer' ||
    colType === 'bigint' ||
    colType === 'smallint' ||
    colType === 'serial' ||
    colType === 'bigserial' ||
    colType === 'numeric' ||
    colType.startsWith('numeric(') ||
    colType === 'real' ||
    colType === 'double precision'
  );
}

export function sampleValueForColumn(col) {
  if (col.type === 'uuid') return '00000000-0000-0000-0000-000000000001';
  if (
    col.type === 'integer' ||
    col.type === 'bigint' ||
    col.type === 'smallint' ||
    col.type === 'serial' ||
    col.type === 'bigserial'
  ) {
    return 42;
  }
  if (
    col.type === 'numeric' ||
    col.type.startsWith('numeric(') ||
    col.type === 'real' ||
    col.type === 'double precision'
  ) {
    return 19.99;
  }
  if (col.type === 'boolean') return true;
  if (col.type === 'json' || col.type === 'jsonb') return { example: true };
  if (col.type === 'date') return '2026-11-29';
  if (col.type === 'timestamp' || col.type === 'timestamptz') return '2026-11-29T10:00:00Z';
  return `sample_${col.name}`;
}

export function sampleFilterForColumn(col) {
  if (!col) return 'id=eq.00000000-0000-0000-0000-000000000001';
  if (col.type === 'boolean') return `${col.name}=is.true`;
  if (col.type === 'json' || col.type === 'jsonb' || col.type === 'bytea') {
    return `${col.name}=is.not_null`;
  }
  if (isNumericType(col.type)) {
    return `${col.name}=gte.10`;
  }
  if (col.type === 'text' || col.type.startsWith('varchar')) {
    return `${col.name}=ilike.*sample*`;
  }
  return `${col.name}=eq.${sampleValueForColumn(col)}`;
}

export function buildSamplePayload(table) {
  const payload = {};
  const candidateCols = (table.columns || []).filter(
    (col) => !(col.isPrimaryKey && col.defaultValue),
  );
  const colsToUse =
    candidateCols.length > 0 ? candidateCols.slice(0, 5) : (table.columns || []).slice(0, 3);

  for (const col of colsToUse) {
    if (col.defaultValue && col.nullable) continue;
    payload[col.name] = sampleValueForColumn(col);
  }
  if (Object.keys(payload).length === 0 && table.columns?.length > 0) {
    const first = table.columns[0];
    payload[first.name] = sampleValueForColumn(first);
  }
  return payload;
}

export function buildUpdatePayload(table) {
  const nonPk = (table.columns || []).find((col) => !col.isPrimaryKey);
  const target = nonPk || table.columns?.[0];
  if (!target) return {};
  return { [target.name]: sampleValueForColumn(target) };
}

function getFkHintToken(fk) {
  return fk.columns.length === 1 ? fk.columns[0] : fk.name;
}

export function findRelationshipExamples(table, allTables) {
  const examples = [];
  const rootCols = (table.columns || []).slice(0, 2).map((c) => c.name);
  const rootColsSet = new Set(rootCols);
  const publicFks = (table.foreignKeys || []).filter(
    (fk) => fk.referencedSchema === 'public',
  );

  const fkCountByTarget = new Map();
  for (const fk of publicFks) {
    fkCountByTarget.set(
      fk.referencedTable,
      (fkCountByTarget.get(fk.referencedTable) || 0) + 1,
    );
  }

  for (const fk of publicFks) {
    const targetTable = allTables.find((t) => t.name === fk.referencedTable);
    const targetCols =
      (targetTable?.columns || []).slice(0, 2).map((c) => c.name).join(',') || 'id';
    const needsHint =
      (fkCountByTarget.get(fk.referencedTable) || 0) > 1 ||
      fk.referencedTable === table.name;
    const hintToken = getFkHintToken(fk);
    const hint = needsHint ? `!${hintToken}` : '';
    let alias = '';
    if (needsHint) {
      const candidateAlias =
        fk.columns.length === 1 ? fk.columns[0].replace(/_id$/, '') : fk.name;
      alias = rootColsSet.has(candidateAlias) ? `${candidateAlias}_rel:` : `${candidateAlias}:`;
    } else if (rootColsSet.has(fk.referencedTable)) {
      alias = `${fk.referencedTable}_rel:`;
    }

    examples.push({
      direction: 'M:1 parent',
      label: `${table.name}.${fk.columns.join(',')} → ${fk.referencedTable}.${fk.referencedColumns.join(',')}`,
      select: `${alias}${fk.referencedTable}${hint}(${targetCols})`,
    });
  }

  for (const other of allTables) {
    if (other.name === table.name) continue;
    const incoming = (other.foreignKeys || []).filter(
      (fk) => fk.referencedSchema === 'public' && fk.referencedTable === table.name,
    );
    for (const fk of incoming) {
      const childCols =
        (other.columns || []).slice(0, 2).map((c) => c.name).join(',') || 'id';
      const hint = incoming.length > 1 ? `!${getFkHintToken(fk)}` : '';
      const alias = rootColsSet.has(other.name) ? `${other.name}_items:` : '';
      examples.push({
        direction: '1:M child array',
        label: `${other.name}.${fk.columns.join(',')} → ${table.name}.${fk.referencedColumns.join(',')}`,
        select: `${alias}${other.name}${hint}(${childCols})`,
      });
    }
  }

  return examples;
}

/**
 * Generates project-specific REST route paths, full endpoint URLs, and sample payloads for a table.
 */
export function buildTableRestDocs(table, allTables, { origin = '', rulesMap }) {
  const cols = table.columns || [];
  const colNames = cols.map((c) => c.name);
  const projectedCols = colNames.slice(0, 4).join(',') || '*';
  const pkCol =
    cols.find((c) => c.isPrimaryKey) || cols[0] || { name: 'id', type: 'uuid' };
  const filterCol = cols.find((c) => !c.isPrimaryKey) || pkCol;
  const sortCol = colNames[1] || colNames[0] || 'id';

  const insertPayload = buildSamplePayload(table);
  const updatePayload = buildUpdatePayload(table);
  const relExamples = findRelationshipExamples(table, allTables);

  const getRule = rulesMap.get(`${table.name}:GET`) || null;
  const postRule = rulesMap.get(`${table.name}:POST`) || null;
  const patchRule = rulesMap.get(`${table.name}:PATCH`) || null;
  const deleteRule = rulesMap.get(`${table.name}:DELETE`) || null;

  const getPath = `/rest/${table.name}?select=${projectedCols}&${sampleFilterForColumn(filterCol)}&order=${sortCol}.desc&limit=20&offset=0`;
  const postPath = `/rest/${table.name}`;
  const pkFilter = `${pkCol.name}=eq.${sampleValueForColumn(pkCol)}`;
  const patchPath = `/rest/${table.name}?${pkFilter}`;
  const deletePath = `/rest/${table.name}?${pkFilter}`;

  const baseSelect = colNames.slice(0, 2).join(',') || '*';
  const embedRoutes = relExamples.map((rel) => {
    const embedPath = `/rest/${table.name}?select=${baseSelect},${rel.select}`;
    return { ...rel, path: embedPath, url: `${origin}${embedPath}` };
  });

  return {
    get: { path: getPath, url: `${origin}${getPath}`, rule: getRule },
    post: { path: postPath, url: `${origin}${postPath}`, payload: insertPayload, rule: postRule },
    patch: { path: patchPath, url: `${origin}${patchPath}`, payload: updatePayload, rule: patchRule },
    delete: { path: deletePath, url: `${origin}${deletePath}`, rule: deleteRule },
    embeds: embedRoutes,
  };
}
