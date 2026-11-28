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

async function setupProjectWithTables(baseUrl, tables) {
  const portal = createHttpClient(baseUrl);
  const regRes = await portal.request('/portal/auth/register', {
    method: 'POST',
    body: {
      name: 'Embed Dev',
      email: 'embed@example.com',
      password: 'super-secret-password',
    },
  });
  assert.equal(regRes.status, 201);

  const projRes = await portal.request('/portal/projects', {
    method: 'POST',
    body: { name: 'Embed Project' },
  });
  assert.equal(projRes.status, 201);
  const project = projRes.json.project;

  for (const tableDef of tables) {
    const res = await portal.request(`/portal/projects/${project.id}/schema/tables`, {
      method: 'POST',
      body: tableDef,
    });
    assert.equal(res.status, 201, `Failed creating table ${tableDef.name}: ${JSON.stringify(res.json)}`);
  }

  return { portal, project };
}

test('embeds M:1 parent objects and 1:M child arrays from foreign keys in cached schema graph', async () => {
  await withServer(async ({ baseUrl }) => {
    const { project } = await setupProjectWithTables(baseUrl, [
      {
        name: 'categories',
        columns: [
          { name: 'id', type: 'uuid', primaryKey: true, defaultValue: 'gen_random_uuid()' },
          { name: 'slug', type: 'text', nullable: false, unique: true },
          { name: 'name', type: 'text', nullable: false },
        ],
      },
      {
        name: 'products',
        columns: [
          { name: 'id', type: 'uuid', primaryKey: true, defaultValue: 'gen_random_uuid()' },
          { name: 'sku', type: 'text', nullable: false, unique: true },
          { name: 'title', type: 'text', nullable: false },
          { name: 'category_id', type: 'uuid', nullable: true },
        ],
        foreignKeys: [
          {
            columns: ['category_id'],
            referencedSchema: 'public',
            referencedTable: 'categories',
            referencedColumns: ['id'],
            onDelete: 'SET NULL',
          },
        ],
      },
    ]);

    const api = createHttpClient(baseUrl);
    const headers = { 'x-api-key': project.publicKey };

    const catRes = await api.request('/rest/categories', {
      method: 'POST',
      headers,
      body: [
        { slug: 'tools', name: 'Tools' },
        { slug: 'empty', name: 'Empty Category' },
      ],
    });
    assert.equal(catRes.status, 201);
    const [toolsCat, emptyCat] = catRes.json;

    const prodRes = await api.request('/rest/products', {
      method: 'POST',
      headers,
      body: [
        { sku: 'W-1', title: 'Wrench', category_id: toolsCat.id },
        { sku: 'H-1', title: 'Hammer', category_id: toolsCat.id },
        { sku: 'U-1', title: 'Uncategorized', category_id: null },
      ],
    });
    assert.equal(prodRes.status, 201);

    // M:1 embedding: products -> categories
    const m2oRes = await api.request(
      '/rest/products?select=sku,title,categories(slug,name)&order=sku.asc',
      { headers },
    );
    assert.equal(m2oRes.status, 200);
    assert.deepEqual(m2oRes.json, [
      { sku: 'H-1', title: 'Hammer', categories: { slug: 'tools', name: 'Tools' } },
      { sku: 'U-1', title: 'Uncategorized', categories: null },
      { sku: 'W-1', title: 'Wrench', categories: { slug: 'tools', name: 'Tools' } },
    ]);

    // 1:M embedding: categories -> products (including * scalar projection + empty child array)
    const o2mRes = await api.request(
      '/rest/categories?select=slug,products(sku,title)&order=slug.asc',
      { headers },
    );
    assert.equal(o2mRes.status, 200);
    assert.equal(o2mRes.json.length, 2);
    assert.deepEqual(o2mRes.json[0], {
      slug: 'empty',
      products: [],
    });
    assert.equal(o2mRes.json[1].slug, 'tools');
    assert.deepEqual(
      [...o2mRes.json[1].products].sort((a, b) => a.sku.localeCompare(b.sku)),
      [
        { sku: 'H-1', title: 'Hammer' },
        { sku: 'W-1', title: 'Wrench' },
      ],
    );
    assert.ok(emptyCat.id);

    // Select * alongside embedded relation and nested *
    const starRes = await api.request(
      '/rest/products?select=*,categories(*)&sku=eq.W-1',
      { headers },
    );
    assert.equal(starRes.status, 200);
    assert.equal(starRes.json.length, 1);
    assert.equal(starRes.json[0].sku, 'W-1');
    assert.equal(starRes.json[0].title, 'Wrench');
    assert.deepEqual(starRes.json[0].categories, {
      id: toolsCat.id,
      slug: 'tools',
      name: 'Tools',
    });
  });
});

test('requires and honors FK disambiguation hints when multiple foreign keys link two tables, and rejects ambiguous or invalid hints with 400', async () => {
  await withServer(async ({ baseUrl }) => {
    const { project } = await setupProjectWithTables(baseUrl, [
      {
        name: 'addresses',
        columns: [
          { name: 'id', type: 'uuid', primaryKey: true, defaultValue: 'gen_random_uuid()' },
          { name: 'city', type: 'text', nullable: false },
        ],
      },
      {
        name: 'orders',
        columns: [
          { name: 'id', type: 'uuid', primaryKey: true, defaultValue: 'gen_random_uuid()' },
          { name: 'order_number', type: 'text', nullable: false, unique: true },
          { name: 'billing_address_id', type: 'uuid', nullable: false },
          { name: 'shipping_address_id', type: 'uuid', nullable: true },
        ],
        foreignKeys: [
          {
            name: 'orders_billing_fk',
            columns: ['billing_address_id'],
            referencedSchema: 'public',
            referencedTable: 'addresses',
            referencedColumns: ['id'],
          },
          {
            name: 'orders_shipping_fk',
            columns: ['shipping_address_id'],
            referencedSchema: 'public',
            referencedTable: 'addresses',
            referencedColumns: ['id'],
          },
        ],
      },
    ]);

    const api = createHttpClient(baseUrl);
    const headers = { 'x-api-key': project.publicKey };

    const addrRes = await api.request('/rest/addresses', {
      method: 'POST',
      headers,
      body: [{ city: 'Seattle' }, { city: 'Austin' }],
    });
    assert.equal(addrRes.status, 201);
    const [seattle, austin] = addrRes.json;

    const ordRes = await api.request('/rest/orders', {
      method: 'POST',
      headers,
      body: [
        {
          order_number: 'ORD-1',
          billing_address_id: seattle.id,
          shipping_address_id: austin.id,
        },
        {
          order_number: 'ORD-2',
          billing_address_id: seattle.id,
          shipping_address_id: null,
        },
      ],
    });
    assert.equal(ordRes.status, 201);

    // Ambiguous M:1 without hint -> 400
    const ambigM2o = await api.request('/rest/orders?select=order_number,addresses(city)', {
      headers,
    });
    assert.equal(ambigM2o.status, 400);
    assert.match(ambigM2o.json.error, /ambiguous/i);

    // Ambiguous 1:M without hint -> 400
    const ambigO2m = await api.request('/rest/addresses?select=city,orders(order_number)', {
      headers,
    });
    assert.equal(ambigO2m.status, 400);
    assert.match(ambigO2m.json.error, /ambiguous/i);

    // Unknown hint -> 400
    const badHintRes = await api.request(
      '/rest/orders?select=order_number,addresses!nonexistent_fk(city)',
      { headers },
    );
    assert.equal(badHintRes.status, 400);

    // Unaliased duplicate relation embeds -> 400
    const dupKeyRes = await api.request(
      '/rest/orders?select=order_number,addresses!billing_address_id(city),addresses!shipping_address_id(city)',
      { headers },
    );
    assert.equal(dupKeyRes.status, 400);

    // Disambiguated M:1 via column hint and aliases
    const disambigM2o = await api.request(
      '/rest/orders?select=order_number,billing:addresses!billing_address_id(city),shipping:addresses!shipping_address_id(city)&order=order_number.asc',
      { headers },
    );
    assert.equal(disambigM2o.status, 200);
    assert.deepEqual(disambigM2o.json, [
      {
        order_number: 'ORD-1',
        billing: { city: 'Seattle' },
        shipping: { city: 'Austin' },
      },
      {
        order_number: 'ORD-2',
        billing: { city: 'Seattle' },
        shipping: null,
      },
    ]);

    // Disambiguated M:1 via FK constraint name
    const fkNameRes = await api.request(
      '/rest/orders?select=order_number,addresses!orders_shipping_fk(city)&order_number=eq.ORD-1',
      { headers },
    );
    assert.equal(fkNameRes.status, 200);
    assert.deepEqual(fkNameRes.json, [
      { order_number: 'ORD-1', addresses: { city: 'Austin' } },
    ]);

    // Disambiguated 1:M via column hints and aliases
    const disambigO2m = await api.request(
      '/rest/addresses?select=city,billed_orders:orders!billing_address_id(order_number),shipped_orders:orders!shipping_address_id(order_number)&order=city.asc',
      { headers },
    );
    assert.equal(disambigO2m.status, 200);
    assert.equal(disambigO2m.json.length, 2);
    assert.equal(disambigO2m.json[0].city, 'Austin');
    assert.deepEqual(disambigO2m.json[0].billed_orders, []);
    assert.deepEqual(disambigO2m.json[0].shipped_orders, [{ order_number: 'ORD-1' }]);
    assert.equal(disambigO2m.json[1].city, 'Seattle');
    assert.deepEqual(
      disambigO2m.json[1].billed_orders.map((o) => o.order_number).sort(),
      ['ORD-1', 'ORD-2'],
    );
    assert.deepEqual(disambigO2m.json[1].shipped_orders, []);
  });
});

test('supports self-referential FK embedding with column disambiguation hint and rejects unhinted self-reference', async () => {
  await withServer(async ({ baseUrl }) => {
    const { project } = await setupProjectWithTables(baseUrl, [
      {
        name: 'employees',
        columns: [
          { name: 'id', type: 'uuid', primaryKey: true, defaultValue: 'gen_random_uuid()' },
          { name: 'name', type: 'text', nullable: false },
          { name: 'manager_id', type: 'uuid', nullable: true },
        ],
        foreignKeys: [
          {
            columns: ['manager_id'],
            referencedSchema: 'public',
            referencedTable: 'employees',
            referencedColumns: ['id'],
          },
        ],
      },
    ]);

    const api = createHttpClient(baseUrl);
    const headers = { 'x-api-key': project.publicKey };

    const ceoRes = await api.request('/rest/employees', {
      method: 'POST',
      headers,
      body: { name: 'Alice', manager_id: null },
    });
    assert.equal(ceoRes.status, 201);
    const ceo = ceoRes.json[0];

    const engRes = await api.request('/rest/employees', {
      method: 'POST',
      headers,
      body: { name: 'Bob', manager_id: ceo.id },
    });
    assert.equal(engRes.status, 201);

    // Unhinted self-ref is ambiguous (M:1 vs 1:M) -> 400
    const unhintedRes = await api.request('/rest/employees?select=name,employees(name)', {
      headers,
    });
    assert.equal(unhintedRes.status, 400);

    // Column hint selects M:1 parent
    const parentRes = await api.request(
      '/rest/employees?select=name,manager:employees!manager_id(name)&order=name.asc',
      { headers },
    );
    assert.equal(parentRes.status, 200);
    assert.deepEqual(parentRes.json, [
      { name: 'Alice', manager: null },
      { name: 'Bob', manager: { name: 'Alice' } },
    ]);
  });
});

test('enforces max join nesting depth and embedded child row-limit caps', async () => {
  await withServer(
    async ({ baseUrl }) => {
      const { project } = await setupProjectWithTables(baseUrl, [
        {
          name: 'orgs',
          columns: [
            { name: 'id', type: 'uuid', primaryKey: true, defaultValue: 'gen_random_uuid()' },
            { name: 'name', type: 'text', nullable: false },
          ],
        },
        {
          name: 'teams',
          columns: [
            { name: 'id', type: 'uuid', primaryKey: true, defaultValue: 'gen_random_uuid()' },
            { name: 'name', type: 'text', nullable: false },
            { name: 'org_id', type: 'uuid', nullable: false },
          ],
          foreignKeys: [
            {
              columns: ['org_id'],
              referencedSchema: 'public',
              referencedTable: 'orgs',
              referencedColumns: ['id'],
            },
          ],
        },
        {
          name: 'tasks',
          columns: [
            { name: 'id', type: 'uuid', primaryKey: true, defaultValue: 'gen_random_uuid()' },
            { name: 'title', type: 'text', nullable: false },
            { name: 'team_id', type: 'uuid', nullable: false },
          ],
          foreignKeys: [
            {
              columns: ['team_id'],
              referencedSchema: 'public',
              referencedTable: 'teams',
              referencedColumns: ['id'],
            },
          ],
        },
        {
          name: 'subtasks',
          columns: [
            { name: 'id', type: 'uuid', primaryKey: true, defaultValue: 'gen_random_uuid()' },
            { name: 'label', type: 'text', nullable: false },
            { name: 'task_id', type: 'uuid', nullable: false },
          ],
          foreignKeys: [
            {
              columns: ['task_id'],
              referencedSchema: 'public',
              referencedTable: 'tasks',
              referencedColumns: ['id'],
            },
          ],
        },
      ]);

      const api = createHttpClient(baseUrl);
      const headers = { 'x-api-key': project.publicKey };

      const orgRes = await api.request('/rest/orgs', {
        method: 'POST',
        headers,
        body: { name: 'Acme' },
      });
      assert.equal(orgRes.status, 201);
      const org = orgRes.json[0];

      const teamsRes = await api.request('/rest/teams', {
        method: 'POST',
        headers,
        body: [
          { name: 'Team A', org_id: org.id },
          { name: 'Team B', org_id: org.id },
          { name: 'Team C', org_id: org.id },
          { name: 'Team D', org_id: org.id },
        ],
      });
      assert.equal(teamsRes.status, 201);
      const firstTeam = teamsRes.json[0];

      const tasksRes = await api.request('/rest/tasks', {
        method: 'POST',
        headers,
        body: [
          { title: 'Task 1', team_id: firstTeam.id },
          { title: 'Task 2', team_id: firstTeam.id },
          { title: 'Task 3', team_id: firstTeam.id },
        ],
      });
      assert.equal(tasksRes.status, 201);

      // Depth 2 (orgs -> teams -> tasks) succeeds under maxJoinDepth = 2
      const depth2Res = await api.request(
        '/rest/orgs?select=name,teams(name,tasks(title))',
        { headers },
      );
      assert.equal(depth2Res.status, 200);
      assert.equal(depth2Res.json.length, 1);
      assert.equal(depth2Res.json[0].name, 'Acme');
      // Embedded child array is capped at restEmbedLimit = 2 (out of 4 teams)
      assert.equal(depth2Res.json[0].teams.length, 2);

      // Depth 2 in M:1 direction (tasks -> teams -> orgs) also succeeds
      const m2oDepth2 = await api.request(
        '/rest/tasks?select=title,teams(name,orgs(name))&limit=1',
        { headers },
      );
      assert.equal(m2oDepth2.status, 200);
      assert.equal(m2oDepth2.json[0].teams.orgs.name, 'Acme');

      // Depth 3 (orgs -> teams -> tasks -> subtasks) exceeds maxJoinDepth = 2 -> 400
      const depth3Res = await api.request(
        '/rest/orgs?select=name,teams(name,tasks(title,subtasks(label)))',
        { headers },
      );
      assert.equal(depth3Res.status, 400);
      assert.match(depth3Res.json.error, /depth/i);
    },
    { restMaxJoinDepth: 2, restEmbedLimit: 2, restDefaultLimit: 10, restMaxLimit: 10 },
  );
});

test('rejects unknown relations, unrelated tables, invalid nested columns, malformed select syntax, and auth.users embeds with 400 without leaking database internals', async () => {
  await withServer(async ({ baseUrl }) => {
    const { project } = await setupProjectWithTables(baseUrl, [
      {
        name: 'authors',
        columns: [
          { name: 'id', type: 'uuid', primaryKey: true, defaultValue: 'gen_random_uuid()' },
          { name: 'name', type: 'text', nullable: false },
        ],
      },
      {
        name: 'books',
        columns: [
          { name: 'id', type: 'uuid', primaryKey: true, defaultValue: 'gen_random_uuid()' },
          { name: 'title', type: 'text', nullable: false },
          { name: 'author_id', type: 'uuid', nullable: false },
        ],
        foreignKeys: [
          {
            columns: ['author_id'],
            referencedSchema: 'public',
            referencedTable: 'authors',
            referencedColumns: ['id'],
          },
        ],
      },
      {
        name: 'standalone',
        columns: [
          { name: 'id', type: 'uuid', primaryKey: true, defaultValue: 'gen_random_uuid()' },
          { name: 'owner_id', type: 'uuid', nullable: true },
        ],
        foreignKeys: [
          {
            columns: ['owner_id'],
            referencedSchema: 'auth',
            referencedTable: 'users',
            referencedColumns: ['id'],
          },
        ],
      },
    ]);

    const api = createHttpClient(baseUrl);
    const headers = { 'x-api-key': project.publicKey };

    const invalidQueries = [
      '/rest/books?select=title,missing_rel(id)',
      '/rest/books?select=title,standalone(id)',
      '/rest/books?select=title,authors(id,nonexistent_col)',
      '/rest/books?select=title,authors()',
      '/rest/books?select=title,authors(id',
      '/rest/books?select=title,authors(id))',
      '/rest/books?select=title,,authors(id)',
      '/rest/books?select=title!author_id',
      '/rest/books?select=a:title',
      '/rest/standalone?select=id,users(email)',
      `/rest/standalone?select=${encodeURIComponent('id,auth.users(email)')}`,
      `/rest/books?select=${encodeURIComponent('title,authors(id); DROP TABLE books--')}`,
    ];

    for (const path of invalidQueries) {
      const res = await api.request(path, { headers });
      assert.equal(res.status, 400, `Expected 400 for ${path}, got ${res.status}: ${JSON.stringify(res.json)}`);
      assert.equal(typeof res.json.error, 'string');
      assert.doesNotMatch(
        res.json.error,
        /"public"\.|row_to_json|json_agg|pg_catalog|syntax error at or near|FROM "public"/i,
      );
    }
  });
});


