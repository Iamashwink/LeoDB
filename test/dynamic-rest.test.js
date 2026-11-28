import assert from 'node:assert/strict';
import test from 'node:test';
import { bootstrap } from '../backend/bootstrap.js';
import { createHttpClient } from './helpers/http-client.js';
import { createIsolatedTestDatabase } from './helpers/test-db.js';
import { createTestProvisioner } from './helpers/test-provisioner.js';

async function withServer(fn, configOverrides = {}) {
  const testDb = await createIsolatedTestDatabase();
  const provisioner = createTestProvisioner({
    adminDatabaseUrl: testDb.adminDatabaseUrl,
  });
  const instance = await bootstrap({
    databaseUrl: testDb.databaseUrl,
    port: 0,
    provisioner,
    ...configOverrides,
  });

  try {
    await fn({ ...instance, provisioner });
  } finally {
    await instance.close();
    await provisioner.cleanup();
    await testDb.drop();
  }
}

async function createProjectWithProductsTable(baseUrl, { email = 'rest@example.com', projectName = 'Storefront' } = {}) {
  const portal = createHttpClient(baseUrl);
  const regRes = await portal.request('/portal/auth/register', {
    method: 'POST',
    body: {
      name: email.split('@')[0],
      email,
      password: 'super-secret-password',
    },
  });
  assert.equal(regRes.status, 201);

  const projRes = await portal.request('/portal/projects', {
    method: 'POST',
    body: { name: projectName },
  });
  assert.equal(projRes.status, 201);
  const project = projRes.json.project;

  const tableRes = await portal.request(`/portal/projects/${project.id}/schema/tables`, {
    method: 'POST',
    body: {
      name: 'products',
      columns: [
        {
          name: 'id',
          type: 'uuid',
          primaryKey: true,
          defaultValue: 'gen_random_uuid()',
        },
        { name: 'sku', type: 'text', nullable: false, unique: true },
        { name: 'name', type: 'text', nullable: false },
        { name: 'category', type: 'text', nullable: true },
        { name: 'price', type: 'integer', nullable: false, defaultValue: 0 },
        { name: 'in_stock', type: 'boolean', nullable: false, defaultValue: true },
        { name: 'tags', type: 'jsonb', nullable: true },
      ],
    },
  });
  assert.equal(tableRes.status, 201);

  return { portal, project };
}

test('resolves Project from x-api-key, rejects missing/invalid keys with 401, stopped projects with 503, and non-public/unknown tables with 404', async () => {
  await withServer(async ({ baseUrl, pool }) => {
    const { project } = await createProjectWithProductsTable(baseUrl);
    const api = createHttpClient(baseUrl);

    const missingKeyRes = await api.request('/rest/products');
    assert.equal(missingKeyRes.status, 401);

    const invalidKeyRes = await api.request('/rest/products', {
      headers: { 'x-api-key': 'ldb_pk_000000000000_deadbeef' },
    });
    assert.equal(invalidKeyRes.status, 401);

    const malformedKeyRes = await api.request('/rest/products', {
      headers: { 'x-api-key': 'not-a-valid-key' },
    });
    assert.equal(malformedKeyRes.status, 401);

    // Unknown table in public -> 404
    const unknownTableRes = await api.request('/rest/nonexistent', {
      headers: { 'x-api-key': project.publicKey },
    });
    assert.equal(unknownTableRes.status, 404);

    // Reserved auth schema -> 404
    const authDotRes = await api.request('/rest/auth.users', {
      headers: { 'x-api-key': project.publicKey },
    });
    assert.equal(authDotRes.status, 404);

    const authPathRes = await api.request('/rest/auth/users', {
      headers: { 'x-api-key': project.publicKey },
    });
    assert.equal(authPathRes.status, 404);

    const authTableNameRes = await api.request('/rest/users', {
      headers: { 'x-api-key': project.publicKey },
    });
    assert.equal(authTableNameRes.status, 404);

    // Valid public table -> 200 []
    const okRes = await api.request('/rest/products', {
      headers: { 'x-api-key': project.publicKey },
    });
    assert.equal(okRes.status, 200);
    assert.deepEqual(okRes.json, []);

    // Stopped project rejects data-plane requests with 503
    await pool.query(`UPDATE projects SET status = 'STOPPED' WHERE id = $1`, [project.id]);
    const stoppedRes = await api.request('/rest/products', {
      headers: { 'x-api-key': project.publicKey },
    });
    assert.equal(stoppedRes.status, 503);

    // Revoked public key -> 401
    await pool.query(`UPDATE projects SET status = 'RUNNING' WHERE id = $1`, [project.id]);
    await pool.query(`UPDATE public_keys SET active = FALSE, revoked_at = NOW() WHERE project_id = $1`, [project.id]);
    const revokedRes = await api.request('/rest/products', {
      headers: { 'x-api-key': project.publicKey },
    });
    assert.equal(revokedRes.status, 401);
  });
});

test('supports dynamic POST, PATCH, and DELETE CRUD on public tables with schema validation and 404/400/409 handling', async () => {
  await withServer(async ({ baseUrl }) => {
    const { project } = await createProjectWithProductsTable(baseUrl);
    const api = createHttpClient(baseUrl);
    const headers = { 'x-api-key': project.publicKey };

    // Unknown or auth tables reject writes with 404
    const postAuthRes = await api.request('/rest/auth.users', {
      method: 'POST',
      headers,
      body: { email: 'x@y.com' },
    });
    assert.equal(postAuthRes.status, 404);

    // Invalid bodies -> 400
    const emptyArrRes = await api.request('/rest/products', {
      method: 'POST',
      headers,
      body: [],
    });
    assert.equal(emptyArrRes.status, 400);

    const unknownColPost = await api.request('/rest/products', {
      method: 'POST',
      headers,
      body: { sku: 'BAD-1', name: 'Bad', nonexistent: 'x' },
    });
    assert.equal(unknownColPost.status, 400);

    // Single row POST with jsonb array and server defaults
    const createOneRes = await api.request('/rest/products', {
      method: 'POST',
      headers,
      body: {
        sku: 'W-1',
        name: 'Widget',
        category: 'tools',
        price: 25,
        tags: ['featured', 'sale'],
      },
    });
    assert.equal(createOneRes.status, 201);
    assert.equal(createOneRes.json.length, 1);
    assert.ok(createOneRes.json[0].id);
    assert.equal(createOneRes.json[0].sku, 'W-1');
    assert.equal(createOneRes.json[0].in_stock, true);
    assert.deepEqual(createOneRes.json[0].tags, ['featured', 'sale']);

    // Bulk POST with heterogeneous optional columns
    const bulkRes = await api.request('/rest/products', {
      method: 'POST',
      headers,
      body: [
        { sku: 'G-1', name: 'Gadget', category: 'electronics', price: 100 },
        { sku: 'G-2', name: 'Gizmo', price: 50, in_stock: false, tags: { tier: 'pro' } },
      ],
    });
    assert.equal(bulkRes.status, 201);
    assert.equal(bulkRes.json.length, 2);
    assert.equal(bulkRes.json[0].category, 'electronics');
    assert.equal(bulkRes.json[1].category, null);
    assert.deepEqual(bulkRes.json[1].tags, { tier: 'pro' });

    // Unique constraint conflict -> 409
    const dupRes = await api.request('/rest/products', {
      method: 'POST',
      headers,
      body: { sku: 'W-1', name: 'Duplicate' },
    });
    assert.equal(dupRes.status, 409);

    // PATCH validation errors -> 400
    const emptyPatchRes = await api.request('/rest/products?sku=eq.W-1', {
      method: 'PATCH',
      headers,
      body: {},
    });
    assert.equal(emptyPatchRes.status, 400);

    const badColPatchRes = await api.request('/rest/products?sku=eq.W-1', {
      method: 'PATCH',
      headers,
      body: { unknown_col: 'val' },
    });
    assert.equal(badColPatchRes.status, 400);

    const badFilterPatchRes = await api.request('/rest/products?typo_col=eq.W-1', {
      method: 'PATCH',
      headers,
      body: { price: 99 },
    });
    assert.equal(badFilterPatchRes.status, 400);

    // PATCH updates matching row(s)
    const patchRes = await api.request('/rest/products?sku=eq.W-1', {
      method: 'PATCH',
      headers,
      body: { price: 30, in_stock: false },
    });
    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.json.length, 1);
    assert.equal(patchRes.json[0].price, 30);
    assert.equal(patchRes.json[0].in_stock, false);

    // DELETE removes matching row(s)
    const delRes = await api.request('/rest/products?sku=eq.W-1', {
      method: 'DELETE',
      headers,
    });
    assert.equal(delRes.status, 200);
    assert.equal(delRes.json.length, 1);
    assert.equal(delRes.json[0].sku, 'W-1');

    const listAfterDel = await api.request('/rest/products', { headers });
    assert.equal(listAfterDel.status, 200);
    assert.deepEqual(
      listAfterDel.json.map((r) => r.sku).sort(),
      ['G-1', 'G-2'],
    );
  });
});

test('supports PostgREST filter operators (eq, neq, gt, gte, lt, lte, like, ilike, in, is) and special characters', async () => {
  await withServer(async ({ baseUrl }) => {
    const { project } = await createProjectWithProductsTable(baseUrl);
    const api = createHttpClient(baseUrl);
    const headers = { 'x-api-key': project.publicKey };

    const seedRes = await api.request('/rest/products', {
      method: 'POST',
      headers,
      body: [
        { sku: 'A-1', name: 'Alpha.Pro (v1,0)', category: 'tools', price: 10, in_stock: true },
        { sku: 'B-1', name: 'Beta Widget', category: 'tools', price: 25, in_stock: true },
        { sku: 'C-1', name: 'Gamma Gadget', category: 'electronics', price: 50, in_stock: false },
        { sku: 'D-1', name: 'Delta Uncategorized', category: null, price: 100, in_stock: true },
      ],
    });
    assert.equal(seedRes.status, 201);

    // eq. with dots, commas, and parentheses in value
    const eqSpecial = await api.request(
      `/rest/products?name=${encodeURIComponent('eq.Alpha.Pro (v1,0)')}`,
      { headers },
    );
    assert.equal(eqSpecial.status, 200);
    assert.deepEqual(eqSpecial.json.map((r) => r.sku), ['A-1']);

    // neq.
    const neqRes = await api.request('/rest/products?category=neq.tools', { headers });
    assert.equal(neqRes.status, 200);
    assert.deepEqual(neqRes.json.map((r) => r.sku), ['C-1']);

    // gt. / gte. / lt. / lte. and multi-filter range on same column
    const gtRes = await api.request('/rest/products?price=gt.25', { headers });
    assert.equal(gtRes.status, 200);
    assert.deepEqual(gtRes.json.map((r) => r.sku).sort(), ['C-1', 'D-1']);

    const rangeRes = await api.request('/rest/products?price=gte.25&price=lt.100', { headers });
    assert.equal(rangeRes.status, 200);
    assert.deepEqual(rangeRes.json.map((r) => r.sku).sort(), ['B-1', 'C-1']);

    const lteRes = await api.request('/rest/products?price=lte.25', { headers });
    assert.equal(lteRes.status, 200);
    assert.deepEqual(lteRes.json.map((r) => r.sku).sort(), ['A-1', 'B-1']);

    // like. and ilike. (supporting both % and * wildcards)
    const likeRes = await api.request('/rest/products?name=like.*Widget', { headers });
    assert.equal(likeRes.status, 200);
    assert.deepEqual(likeRes.json.map((r) => r.sku), ['B-1']);

    const ilikeRes = await api.request('/rest/products?name=ilike.%25gadget%25', { headers });
    assert.equal(ilikeRes.status, 200);
    assert.deepEqual(ilikeRes.json.map((r) => r.sku), ['C-1']);

    // in.(...) with unquoted values, quoted values containing commas/parens, and empty in.()
    const inRes = await api.request('/rest/products?sku=in.(A-1,C-1)', { headers });
    assert.equal(inRes.status, 200);
    assert.deepEqual(inRes.json.map((r) => r.sku).sort(), ['A-1', 'C-1']);

    const inQuotedRes = await api.request(
      `/rest/products?name=${encodeURIComponent('in.("Alpha.Pro (v1,0)","Gamma Gadget")')}`,
      { headers },
    );
    assert.equal(inQuotedRes.status, 200);
    assert.deepEqual(inQuotedRes.json.map((r) => r.sku).sort(), ['A-1', 'C-1']);

    const inEmptyRes = await api.request('/rest/products?sku=in.()', { headers });
    assert.equal(inEmptyRes.status, 200);
    assert.deepEqual(inEmptyRes.json, []);

    // is.null, is.not_null, is.true, is.false
    const isNullRes = await api.request('/rest/products?category=is.null', { headers });
    assert.equal(isNullRes.status, 200);
    assert.deepEqual(isNullRes.json.map((r) => r.sku), ['D-1']);

    const isNotNullRes = await api.request('/rest/products?category=is.not_null', { headers });
    assert.equal(isNotNullRes.status, 200);
    assert.deepEqual(isNotNullRes.json.map((r) => r.sku).sort(), ['A-1', 'B-1', 'C-1']);

    const isFalseRes = await api.request('/rest/products?in_stock=is.false', { headers });
    assert.equal(isFalseRes.status, 200);
    assert.deepEqual(isFalseRes.json.map((r) => r.sku), ['C-1']);

    const isTrueRes = await api.request('/rest/products?in_stock=is.true', { headers });
    assert.equal(isTrueRes.status, 200);
    assert.deepEqual(isTrueRes.json.map((r) => r.sku).sort(), ['A-1', 'B-1', 'D-1']);

    // Invalid operator / syntax / unknown column -> 400
    for (const badQuery of [
      'price=100',
      'price=bogus.10',
      'sku=in.A-1,B-1',
      'category=is.maybe',
      'unknown_col=eq.1',
    ]) {
      const badRes = await api.request(`/rest/products?${badQuery}`, { headers });
      assert.equal(badRes.status, 400, `Expected 400 for query: ${badQuery}`);
    }
  });
});

test('supports select column projections, multi-column order, and limit/offset pagination with default and max row caps', async () => {
  await withServer(
    async ({ baseUrl }) => {
      const { project } = await createProjectWithProductsTable(baseUrl);
      const api = createHttpClient(baseUrl);
      const headers = { 'x-api-key': project.publicKey };

      const seedRes = await api.request('/rest/products', {
        method: 'POST',
        headers,
        body: [
          { sku: 'P-1', name: 'Item 1', category: 'b', price: 10 },
          { sku: 'P-2', name: 'Item 2', category: 'a', price: 30 },
          { sku: 'P-3', name: 'Item 3', category: 'a', price: 50 },
          { sku: 'P-4', name: 'Item 4', category: 'b', price: 40 },
          { sku: 'P-5', name: 'Item 5', category: 'a', price: 20 },
          { sku: 'P-6', name: 'Item 6', category: 'c', price: 60 },
        ],
      });
      assert.equal(seedRes.status, 201);

      // select projection
      const selectRes = await api.request('/rest/products?select=sku,price&sku=eq.P-2', {
        headers,
      });
      assert.equal(selectRes.status, 200);
      assert.deepEqual(selectRes.json, [{ sku: 'P-2', price: 30 }]);

      const badSelectRes = await api.request('/rest/products?select=sku,missing_col', { headers });
      assert.equal(badSelectRes.status, 400);

      // multi-column order: category.asc, price.desc
      const orderRes = await api.request(
        '/rest/products?select=sku,category,price&order=category.asc,price.desc&limit=10',
        { headers },
      );
      assert.equal(orderRes.status, 200);
      // Max cap is 5, so 6 seeded rows cap at 5!
      assert.deepEqual(
        orderRes.json.map((r) => r.sku),
        ['P-3', 'P-2', 'P-5', 'P-4', 'P-1'],
      );

      // default limit cap (3) when limit is omitted
      const defaultLimitRes = await api.request('/rest/products?order=sku.asc', { headers });
      assert.equal(defaultLimitRes.status, 200);
      assert.deepEqual(
        defaultLimitRes.json.map((r) => r.sku),
        ['P-1', 'P-2', 'P-3'],
      );

      // explicit limit & offset pagination
      const pageRes = await api.request('/rest/products?select=sku&order=sku.asc&limit=2&offset=2', {
        headers,
      });
      assert.equal(pageRes.status, 200);
      assert.deepEqual(
        pageRes.json.map((r) => r.sku),
        ['P-3', 'P-4'],
      );

      // invalid order / limit / offset -> 400
      for (const badQuery of [
        'order=unknown.asc',
        'order=price.sideways',
        'limit=-1',
        'limit=abc',
        'offset=-5',
        'offset=1.5',
      ]) {
        const badRes = await api.request(`/rest/products?${badQuery}`, { headers });
        assert.equal(badRes.status, 400, `Expected 400 for query: ${badQuery}`);
      }
    },
    { restDefaultLimit: 3, restMaxLimit: 5 },
  );
});

test('resists SQL injection in identifiers and parameterized values, and enforces cross-Project isolation and schema refresh', async () => {
  await withServer(async ({ baseUrl }) => {
    const alice = await createProjectWithProductsTable(baseUrl, {
      email: 'alice-sqli@example.com',
      projectName: 'Alice Store',
    });
    const bob = await createProjectWithProductsTable(baseUrl, {
      email: 'bob-sqli@example.com',
      projectName: 'Bob Store',
    });

    // Create an extra table only in Bob's Project
    const bobOrdersRes = await bob.portal.request(
      `/portal/projects/${bob.project.id}/schema/tables`,
      {
        method: 'POST',
        body: {
          name: 'orders',
          columns: [
            { name: 'id', type: 'uuid', primaryKey: true, defaultValue: 'gen_random_uuid()' },
            { name: 'total', type: 'integer', nullable: false },
          ],
        },
      },
    );
    assert.equal(bobOrdersRes.status, 201);

    const api = createHttpClient(baseUrl);
    const aliceHeaders = { 'x-api-key': alice.project.publicKey };
    const bobHeaders = { 'x-api-key': bob.project.publicKey };

    // Cross-project isolation: Alice cannot see Bob's orders table or Bob's products
    const aliceOrdersRes = await api.request('/rest/orders', { headers: aliceHeaders });
    assert.equal(aliceOrdersRes.status, 404);

    // Malicious table identifiers -> 404
    for (const badPath of [
      '/rest/products%3B%20DROP%20TABLE%20products--',
      '/rest/pg_catalog.pg_tables',
      '/rest/"products"',
    ]) {
      const res = await api.request(badPath, { headers: aliceHeaders });
      assert.equal(res.status, 404, `Expected 404 for path: ${badPath}`);
    }

    // Malicious column identifiers -> 400
    const badSelect = await api.request(
      `/rest/products?select=${encodeURIComponent('id,(SELECT password_hash FROM auth.users LIMIT 1)')}`,
      { headers: aliceHeaders },
    );
    assert.equal(badSelect.status, 400);

    const badOrder = await api.request(
      `/rest/products?order=${encodeURIComponent('id; DROP TABLE products--')}`,
      { headers: aliceHeaders },
    );
    assert.equal(badOrder.status, 400);

    const badFilterCol = await api.request(
      `/rest/products?${encodeURIComponent('name; DROP TABLE products--')}=eq.x`,
      { headers: aliceHeaders },
    );
    assert.equal(badFilterCol.status, 400);

    const badBodyCol = await api.request('/rest/products', {
      method: 'POST',
      headers: aliceHeaders,
      body: { 'name"; DROP TABLE products--': 'x', sku: 'BAD-KEY', name: 'Bad' },
    });
    assert.equal(badBodyCol.status, 400);

    // SQLi payloads inside values are strictly parameterized and stored/matched literally
    const sqliLiteral = "'; DROP TABLE products; --";
    const insertSqli = await api.request('/rest/products', {
      method: 'POST',
      headers: aliceHeaders,
      body: [
        { sku: 'SQLI-1', name: sqliLiteral, price: 10 },
        { sku: 'SAFE-1', name: 'Normal Product', price: 20 },
      ],
    });
    assert.equal(insertSqli.status, 201);

    const tautologyRes = await api.request(
      `/rest/products?name=${encodeURIComponent("eq.' OR '1'='1")}`,
      { headers: aliceHeaders },
    );
    assert.equal(tautologyRes.status, 200);
    assert.deepEqual(tautologyRes.json, []);

    const literalMatchRes = await api.request(
      `/rest/products?name=${encodeURIComponent(`eq.${sqliLiteral}`)}`,
      { headers: aliceHeaders },
    );
    assert.equal(literalMatchRes.status, 200);
    assert.deepEqual(literalMatchRes.json.map((r) => r.sku), ['SQLI-1']);

    const inSqliRes = await api.request(
      `/rest/products?sku=${encodeURIComponent("in.(SQLI-1,\"foo'); DROP TABLE products;--\")")}`,
      { headers: aliceHeaders },
    );
    assert.equal(inSqliRes.status, 200);
    assert.deepEqual(inSqliRes.json.map((r) => r.sku), ['SQLI-1']);

    // Bob's project has 0 products (isolated from Alice's inserts)
    const bobProductsRes = await api.request('/rest/products', { headers: bobHeaders });
    assert.equal(bobProductsRes.status, 200);
    assert.deepEqual(bobProductsRes.json, []);

    // Schema edit immediately refreshes cached schema graph for /rest/<table>
    const alterRes = await alice.portal.request(
      `/portal/projects/${alice.project.id}/schema/tables/products`,
      {
        method: 'PATCH',
        body: {
          addColumns: [{ name: 'badge', type: 'text', nullable: true }],
        },
      },
    );
    assert.equal(alterRes.status, 200);

    const badgeInsert = await api.request('/rest/products', {
      method: 'POST',
      headers: aliceHeaders,
      body: { sku: 'NEW-1', name: 'With Badge', badge: 'hot' },
    });
    assert.equal(badgeInsert.status, 201);
    assert.equal(badgeInsert.json[0].badge, 'hot');
  });
});




