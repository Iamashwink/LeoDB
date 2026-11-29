import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  compileDeleteQuery,
  compileInsertQuery,
  compileSelectQuery,
  compileUpdateQuery,
} from '../backend/services/rest-query.js';
import {
  buildTableRestDocs,
  FILTER_OPERATORS,
  findRelationshipExamples,
  sampleFilterForColumn,
  STATUS_CODES,
} from '../frontend/src/rest-docs.js';

function parsePathAndQuery(routePath) {
  const url = new URL(routePath, 'http://localhost');
  const query = {};
  for (const [k, v] of url.searchParams.entries()) {
    if (Object.hasOwn(query, k)) {
      query[k] = Array.isArray(query[k]) ? [...query[k], v] : [query[k], v];
    } else {
      query[k] = v;
    }
  }
  return { pathname: url.pathname, query };
}

test('FILTER_OPERATORS and STATUS_CODES document all supported REST query operators and status codes', () => {
  assert.deepEqual(
    FILTER_OPERATORS.map((item) => item.op),
    ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'in', 'is'],
  );
  assert.deepEqual(
    STATUS_CODES.map((item) => item.code),
    ['200', '201', '400', '401', '403', '404', '409', '503'],
  );
});

test('buildTableRestDocs generates valid per-table route endpoints and access-rule metadata that compile cleanly', () => {
  const categories = {
    schema: 'public',
    name: 'categories',
    primaryKey: ['id'],
    columns: [
      { name: 'id', type: 'uuid', isPrimaryKey: true, defaultValue: 'gen_random_uuid()', nullable: false },
      { name: 'name', type: 'text', isPrimaryKey: false, defaultValue: null, nullable: false },
    ],
    foreignKeys: [],
  };

  const products = {
    schema: 'public',
    name: 'products',
    primaryKey: ['id'],
    columns: [
      { name: 'id', type: 'uuid', isPrimaryKey: true, defaultValue: 'gen_random_uuid()', nullable: false },
      { name: 'title', type: 'text', isPrimaryKey: false, defaultValue: null, nullable: false },
      { name: 'price', type: 'numeric(10,2)', isPrimaryKey: false, defaultValue: null, nullable: false },
      { name: 'metadata', type: 'jsonb', isPrimaryKey: false, defaultValue: null, nullable: true },
      { name: 'category_id', type: 'uuid', isPrimaryKey: false, defaultValue: null, nullable: true },
    ],
    foreignKeys: [
      {
        name: 'products_category_id_fkey',
        columns: ['category_id'],
        referencedSchema: 'public',
        referencedTable: 'categories',
        referencedColumns: ['id'],
      },
    ],
  };

  const schemaGraph = { tables: [categories, products] };
  const rulesMap = new Map([
    ['products:POST', { tableName: 'products', method: 'POST', mode: 'protected', allowedRoles: ['admin'], ownershipColumn: null }],
    ['products:DELETE', { tableName: 'products', method: 'DELETE', mode: 'protected', allowedRoles: [], ownershipColumn: 'user_id' }],
  ]);

  const docs = buildTableRestDocs(products, schemaGraph.tables, {
    origin: 'https://api.leodb.local',
    rulesMap,
  });

  // GET compiles cleanly against rest-query
  assert.match(docs.get.path, /^\/rest\/products\?/);
  assert.equal(docs.get.url, `https://api.leodb.local${docs.get.path}`);
  assert.equal(docs.get.rule, null);
  const parsedGet = parsePathAndQuery(docs.get.path);
  const compiledGet = compileSelectQuery(products, parsedGet.query, {}, schemaGraph);
  assert.match(compiledGet.sql, /^SELECT /);

  // POST captures protected rule metadata and compiles cleanly
  assert.equal(docs.post.path, '/rest/products');
  assert.equal(docs.post.url, 'https://api.leodb.local/rest/products');
  assert.equal(docs.post.rule?.mode, 'protected');
  const compiledPost = compileInsertQuery(products, docs.post.payload);
  assert.match(compiledPost.sql, /^INSERT INTO "public"\."products"/);

  // PATCH compiles cleanly
  assert.match(docs.patch.path, /^\/rest\/products\?id=eq\./);
  assert.equal(docs.patch.url, `https://api.leodb.local${docs.patch.path}`);
  const parsedPatch = parsePathAndQuery(docs.patch.path);
  const compiledPatch = compileUpdateQuery(products, docs.patch.payload, parsedPatch.query);
  assert.match(compiledPatch.sql, /^UPDATE "public"\."products"/);

  // DELETE captures protected rule metadata and compiles cleanly
  assert.match(docs.delete.path, /^\/rest\/products\?id=eq\./);
  assert.equal(docs.delete.url, `https://api.leodb.local${docs.delete.path}`);
  assert.equal(docs.delete.rule?.ownershipColumn, 'user_id');
  const parsedDelete = parsePathAndQuery(docs.delete.path);
  const compiledDelete = compileDeleteQuery(products, parsedDelete.query);
  assert.match(compiledDelete.sql, /^DELETE FROM "public"\."products"/);

  // Embedded route compiles cleanly
  assert.equal(docs.embeds.length, 1);
  assert.equal(docs.embeds[0].direction, 'M:1 parent');
  assert.equal(docs.embeds[0].url, `https://api.leodb.local${docs.embeds[0].path}`);
  const parsedEmbed = parsePathAndQuery(docs.embeds[0].path);
  const compiledEmbed = compileSelectQuery(products, parsedEmbed.query, {}, schemaGraph);
  assert.match(compiledEmbed.sql, /row_to_json/);
});

test('findRelationshipExamples disambiguates multiple FKs, self-references, composite FKs, and column-name collisions', () => {
  const addresses = {
    schema: 'public',
    name: 'addresses',
    primaryKey: ['id'],
    columns: [
      { name: 'id', type: 'uuid', isPrimaryKey: true },
      { name: 'city', type: 'text', isPrimaryKey: false },
    ],
    foreignKeys: [],
  };

  const orders = {
    schema: 'public',
    name: 'orders',
    primaryKey: ['id'],
    columns: [
      { name: 'id', type: 'uuid', isPrimaryKey: true },
      { name: 'billing_address_id', type: 'uuid', isPrimaryKey: false },
      { name: 'shipping_address_id', type: 'uuid', isPrimaryKey: false },
      { name: 'parent_order_id', type: 'uuid', isPrimaryKey: false },
    ],
    foreignKeys: [
      {
        name: 'orders_billing_fkey',
        columns: ['billing_address_id'],
        referencedSchema: 'public',
        referencedTable: 'addresses',
        referencedColumns: ['id'],
      },
      {
        name: 'orders_shipping_fkey',
        columns: ['shipping_address_id'],
        referencedSchema: 'public',
        referencedTable: 'addresses',
        referencedColumns: ['id'],
      },
      {
        name: 'orders_parent_fkey',
        columns: ['parent_order_id'],
        referencedSchema: 'public',
        referencedTable: 'orders',
        referencedColumns: ['id'],
      },
    ],
  };

  const lineItems = {
    schema: 'public',
    name: 'line_items',
    primaryKey: ['id'],
    columns: [
      { name: 'id', type: 'uuid', isPrimaryKey: true },
      { name: 'order_a', type: 'uuid', isPrimaryKey: false },
      { name: 'order_b', type: 'uuid', isPrimaryKey: false },
    ],
    foreignKeys: [
      {
        name: 'line_items_composite_fkey',
        columns: ['order_a', 'order_b'],
        referencedSchema: 'public',
        referencedTable: 'orders',
        referencedColumns: ['id', 'parent_order_id'],
      },
    ],
  };

  const schemaGraph = { tables: [addresses, orders, lineItems] };
  const docs = buildTableRestDocs(orders, schemaGraph.tables, {
    origin: 'http://localhost:3000',
    apiKey: 'ldb_pk_1',
    rulesMap: new Map(),
  });

  assert.equal(docs.embeds.length, 4);
  for (const embed of docs.embeds) {
    const parsed = parsePathAndQuery(embed.path);
    const compiled = compileSelectQuery(orders, parsed.query, {}, schemaGraph);
    assert.match(compiled.sql, /SELECT /);
  }

  // Composite FK uses constraint name hint when ambiguous
  const parentTable = {
    schema: 'public',
    name: 'parents',
    primaryKey: ['a', 'b'],
    columns: [
      { name: 'a', type: 'uuid', isPrimaryKey: true },
      { name: 'b', type: 'uuid', isPrimaryKey: true },
    ],
    foreignKeys: [],
  };
  const childTable = {
    schema: 'public',
    name: 'children',
    primaryKey: ['id'],
    columns: [
      { name: 'id', type: 'uuid', isPrimaryKey: true },
      { name: 'a1', type: 'uuid', isPrimaryKey: false },
      { name: 'b1', type: 'uuid', isPrimaryKey: false },
      { name: 'a2', type: 'uuid', isPrimaryKey: false },
      { name: 'b2', type: 'uuid', isPrimaryKey: false },
    ],
    foreignKeys: [
      {
        name: 'children_fk_one',
        columns: ['a1', 'b1'],
        referencedSchema: 'public',
        referencedTable: 'parents',
        referencedColumns: ['a', 'b'],
      },
      {
        name: 'children_fk_two',
        columns: ['a2', 'b2'],
        referencedSchema: 'public',
        referencedTable: 'parents',
        referencedColumns: ['a', 'b'],
      },
    ],
  };

  const compositeRels = findRelationshipExamples(childTable, [parentTable, childTable]);
  assert.equal(compositeRels.length, 2);
  assert.match(compositeRels[0].select, /parents!children_fk_one/);
  assert.match(compositeRels[1].select, /parents!children_fk_two/);
});

test('sampleFilterForColumn produces valid filter expressions for jsonb and numeric types', () => {
  assert.equal(sampleFilterForColumn({ name: 'payload', type: 'jsonb' }), 'payload=is.not_null');
  assert.equal(sampleFilterForColumn({ name: 'total', type: 'numeric(12,2)' }), 'total=gte.10');
  assert.equal(sampleFilterForColumn({ name: 'active', type: 'boolean' }), 'active=is.true');
  assert.equal(sampleFilterForColumn({ name: 'title', type: 'text' }), 'title=ilike.*sample*');
});

test('built portal bundle includes Dynamic REST Explorer and Query & Filter Options without Ticket 04 placeholder', () => {
  const assetsDir = path.resolve(import.meta.dirname, '../dist/frontend/assets');
  const jsFiles = fs.readdirSync(assetsDir).filter((file) => file.endsWith('.js'));
  assert.ok(jsFiles.length > 0, 'Expected built frontend JS asset');
  const bundle = jsFiles
    .map((file) => fs.readFileSync(path.join(assetsDir, file), 'utf8'))
    .join('\n');

  assert.match(bundle, /Dynamic REST Explorer/);
  assert.match(bundle, /Query & Filter Options/);
  assert.match(bundle, /Example Routes/);
  assert.match(bundle, /End User Auth Routes/);
  assert.match(bundle, /Copy route/);
  assert.doesNotMatch(bundle, /Copy curl/);
  assert.doesNotMatch(bundle, /Ticket 04/);
});
