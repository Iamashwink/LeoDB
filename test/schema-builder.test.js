import assert from 'node:assert/strict';
import test from 'node:test';
import { bootstrap } from '../backend/bootstrap.js';
import { createHttpClient } from './helpers/http-client.js';
import { createIsolatedTestDatabase } from './helpers/test-db.js';
import { createTestProvisioner } from './helpers/test-provisioner.js';

async function withServer(fn) {
  const testDb = await createIsolatedTestDatabase();
  const provisioner = createTestProvisioner({
    adminDatabaseUrl: testDb.adminDatabaseUrl,
  });
  const instance = await bootstrap({
    databaseUrl: testDb.databaseUrl,
    port: 0,
    provisioner,
  });

  try {
    await fn(instance);
  } finally {
    await instance.close();
    await provisioner.cleanup();
    await testDb.drop();
  }
}

async function createDeveloperAndProject(baseUrl, { email, projectName }) {
  const client = createHttpClient(baseUrl);
  const regRes = await client.request('/portal/auth/register', {
    method: 'POST',
    body: {
      name: email.split('@')[0],
      email,
      password: 'super-secret-password',
    },
  });
  assert.equal(regRes.status, 201);

  const projRes = await client.request('/portal/projects', {
    method: 'POST',
    body: { name: projectName },
  });
  assert.equal(projRes.status, 201);
  return { client, project: projRes.json.project };
}

test('rejects unauthenticated or non-owner access to project schema endpoints', async () => {
  await withServer(async ({ baseUrl }) => {
    const alice = await createDeveloperAndProject(baseUrl, {
      email: 'alice@example.com',
      projectName: 'Alice Project',
    });
    const bob = await createDeveloperAndProject(baseUrl, {
      email: 'bob@example.com',
      projectName: 'Bob Project',
    });
    const anon = createHttpClient(baseUrl);

    const anonRes = await anon.request(`/portal/projects/${alice.project.id}/schema`);
    assert.equal(anonRes.status, 401);

    const bobGetRes = await bob.client.request(`/portal/projects/${alice.project.id}/schema`);
    assert.equal(bobGetRes.status, 404);

    const bobCreateRes = await bob.client.request(
      `/portal/projects/${alice.project.id}/schema/tables`,
      {
        method: 'POST',
        body: {
          name: 'hacked',
          columns: [{ name: 'id', type: 'uuid', primaryKey: true }],
        },
      },
    );
    assert.equal(bobCreateRes.status, 404);
  });
});

test('Developer creates tables with columns, constraints, and FKs to public tables and auth.users(id), and inspects refreshed schema graph', async () => {
  await withServer(async ({ baseUrl }) => {
    const { client, project } = await createDeveloperAndProject(baseUrl, {
      email: 'schema@example.com',
      projectName: 'Blog Backend',
    });

    const initialRes = await client.request(`/portal/projects/${project.id}/schema`);
    assert.equal(initialRes.status, 200);
    assert.deepEqual(initialRes.json.schema.tables, []);

    const categoriesRes = await client.request(
      `/portal/projects/${project.id}/schema/tables`,
      {
        method: 'POST',
        body: {
          name: 'categories',
          columns: [
            {
              name: 'id',
              type: 'uuid',
              nullable: false,
              primaryKey: true,
              defaultValue: 'gen_random_uuid()',
            },
            {
              name: 'slug',
              type: 'text',
              nullable: false,
              unique: true,
            },
            {
              name: 'title',
              type: 'text',
              nullable: false,
            },
          ],
        },
      },
    );
    assert.equal(categoriesRes.status, 201);

    const postsRes = await client.request(
      `/portal/projects/${project.id}/schema/tables`,
      {
        method: 'POST',
        body: {
          name: 'posts',
          columns: [
            {
              name: 'id',
              type: 'uuid',
              nullable: false,
              primaryKey: true,
              defaultValue: 'gen_random_uuid()',
            },
            {
              name: 'author_id',
              type: 'uuid',
              nullable: false,
              references: {
                schema: 'auth',
                table: 'users',
                column: 'id',
                onDelete: 'CASCADE',
              },
            },
            {
              name: 'category_id',
              type: 'uuid',
              nullable: true,
              references: {
                schema: 'public',
                table: 'categories',
                column: 'id',
                onDelete: 'SET NULL',
              },
            },
            {
              name: 'title',
              type: 'text',
              nullable: false,
            },
            {
              name: 'published',
              type: 'boolean',
              nullable: false,
              defaultValue: 'false',
            },
            {
              name: 'created_at',
              type: 'timestamptz',
              nullable: false,
              defaultValue: 'now()',
            },
          ],
        },
      },
    );
    assert.equal(postsRes.status, 201);

    const schemaGraph = postsRes.json.schema;
    assert.equal(schemaGraph.tables.length, 2);
    assert.deepEqual(
      schemaGraph.tables.map((t) => t.name),
      ['categories', 'posts'],
    );

    const categories = schemaGraph.tables[0];
    assert.deepEqual(categories.primaryKey, ['id']);
    assert.equal(categories.columns.find((c) => c.name === 'slug').isUnique, true);

    const posts = schemaGraph.tables[1];
    assert.deepEqual(posts.primaryKey, ['id']);
    assert.equal(posts.foreignKeys.length, 2);
    const authorFk = posts.foreignKeys.find((fk) => fk.columns.includes('author_id'));
    assert.deepEqual(authorFk.referencedSchema, 'auth');
    assert.deepEqual(authorFk.referencedTable, 'users');
    assert.deepEqual(authorFk.referencedColumns, ['id']);
    assert.equal(authorFk.onDelete, 'CASCADE');

    const categoryFk = posts.foreignKeys.find((fk) => fk.columns.includes('category_id'));
    assert.equal(categoryFk.referencedSchema, 'public');
    assert.equal(categoryFk.referencedTable, 'categories');
    assert.equal(categoryFk.onDelete, 'SET NULL');

    // Subsequent GET returns the updated schema graph without server restart, and hides auth tables
    const getAfterRes = await client.request(`/portal/projects/${project.id}/schema`);
    assert.equal(getAfterRes.status, 200);
    assert.deepEqual(
      getAfterRes.json.schema.tables.map((t) => t.name),
      ['categories', 'posts'],
    );
  });
});

test('protects reserved auth schema and rejects unsafe types or default expressions', async () => {
  await withServer(async ({ baseUrl }) => {
    const { client, project } = await createDeveloperAndProject(baseUrl, {
      email: 'guard@example.com',
      projectName: 'Guarded App',
    });

    const authSchemaRead = await client.request(
      `/portal/projects/${project.id}/schema?schema=auth`,
    );
    assert.equal(authSchemaRead.status, 403);

    const authTableCreate = await client.request(
      `/portal/projects/${project.id}/schema/tables`,
      {
        method: 'POST',
        body: {
          schema: 'auth',
          name: 'rogue',
          columns: [{ name: 'id', type: 'uuid', primaryKey: true }],
        },
      },
    );
    assert.equal(authTableCreate.status, 403);

    const authNonUsersFk = await client.request(
      `/portal/projects/${project.id}/schema/tables`,
      {
        method: 'POST',
        body: {
          name: 'tokens_leak',
          columns: [
            { name: 'id', type: 'uuid', primaryKey: true },
            {
              name: 'token_id',
              type: 'uuid',
              references: { schema: 'auth', table: 'refresh_tokens', column: 'id' },
            },
          ],
        },
      },
    );
    assert.equal(authNonUsersFk.status, 403);

    const unsafeDefault = await client.request(
      `/portal/projects/${project.id}/schema/tables`,
      {
        method: 'POST',
        body: {
          name: 'unsafe_tbl',
          columns: [
            { name: 'id', type: 'uuid', primaryKey: true },
            { name: 'note', type: 'text', defaultValue: 'pg_sleep(5)' },
          ],
        },
      },
    );
    assert.equal(unsafeDefault.status, 400);

    const badIdentifier = await client.request(
      `/portal/projects/${project.id}/schema/tables`,
      {
        method: 'POST',
        body: {
          name: 'bad; DROP SCHEMA auth;',
          columns: [{ name: 'id', type: 'uuid', primaryKey: true }],
        },
      },
    );
    assert.equal(badIdentifier.status, 400);
  });
});

test('Developer alters columns, renames and drops tables in public, and immediately refreshes cached schema graph', async () => {
  await withServer(async ({ baseUrl, schemaService }) => {
    const { client, project } = await createDeveloperAndProject(baseUrl, {
      email: 'alter@example.com',
      projectName: 'Alter App',
    });

    const createUsersRefRes = await client.request(
      `/portal/projects/${project.id}/schema/tables`,
      {
        method: 'POST',
        body: {
          name: 'tasks',
          columns: [
            {
              name: 'id',
              type: 'uuid',
              primaryKey: true,
              defaultValue: 'gen_random_uuid()',
            },
            {
              name: 'title',
              type: 'varchar(100)',
              nullable: false,
            },
            {
              name: 'legacy_notes',
              type: 'text',
              nullable: true,
            },
          ],
        },
      },
    );
    assert.equal(createUsersRefRes.status, 201);
    assert.equal(schemaService.getCachedSchema(project.id)?.tables.length, 1);

    const patchRes = await client.request(
      `/portal/projects/${project.id}/schema/tables/tasks`,
      {
        method: 'PATCH',
        body: {
          newName: 'todo_items',
          addColumns: [
            {
              name: 'owner_id',
              type: 'uuid',
              nullable: false,
              references: {
                schema: 'auth',
                table: 'users',
                column: 'id',
                onDelete: 'CASCADE',
              },
            },
            {
              name: 'priority',
              type: 'integer',
              nullable: false,
              defaultValue: '1',
            },
          ],
          alterColumns: [
            {
              name: 'title',
              newName: 'summary',
              type: 'text',
              nullable: true,
              defaultValue: 'Untitled',
            },
          ],
          dropColumns: ['legacy_notes'],
          addUniqueConstraints: [{ name: 'todo_owner_summary_uniq', columns: ['owner_id', 'summary'] }],
        },
      },
    );
    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.json.table.name, 'todo_items');

    const cachedAfterPatch = schemaService.getCachedSchema(project.id);
    assert.deepEqual(
      cachedAfterPatch.tables.map((t) => t.name),
      ['todo_items'],
    );
    const todoCols = cachedAfterPatch.tables[0].columns;
    assert.deepEqual(
      todoCols.map((c) => c.name),
      ['id', 'summary', 'owner_id', 'priority'],
    );
    const summaryCol = todoCols.find((c) => c.name === 'summary');
    assert.equal(summaryCol.type, 'text');
    assert.equal(summaryCol.nullable, true);
    assert.match(summaryCol.defaultValue || '', /Untitled/);

    assert.equal(
      cachedAfterPatch.tables[0].uniqueConstraints.some(
        (uc) => uc.name === 'todo_owner_summary_uniq' && uc.columns.length === 2,
      ),
      true,
    );

    // Alter default on numeric column without re-specifying type, then drop the unique constraint
    const patchNumericDefaultRes = await client.request(
      `/portal/projects/${project.id}/schema/tables/todo_items`,
      {
        method: 'PATCH',
        body: {
          alterColumns: [{ name: 'priority', defaultValue: '5' }],
          dropUniqueConstraints: ['todo_owner_summary_uniq'],
        },
      },
    );
    assert.equal(patchNumericDefaultRes.status, 200);
    assert.equal(patchNumericDefaultRes.json.table.uniqueConstraints.length, 0);
    assert.equal(
      patchNumericDefaultRes.json.table.columns.find((c) => c.name === 'priority')?.defaultValue,
      '5',
    );

    // Alter column type across non-implicit-cast types (text -> integer) with USING cast
    const addTextColRes = await client.request(
      `/portal/projects/${project.id}/schema/tables/todo_items`,
      {
        method: 'PATCH',
        body: {
          addColumns: [{ name: 'estimate', type: 'text', nullable: true, defaultValue: '0' }],
        },
      },
    );
    assert.equal(addTextColRes.status, 200);

    const castTypeRes = await client.request(
      `/portal/projects/${project.id}/schema/tables/todo_items`,
      {
        method: 'PATCH',
        body: {
          alterColumns: [{ name: 'estimate', type: 'integer', defaultValue: null }],
        },
      },
    );
    assert.equal(castTypeRes.status, 200);
    const estimateCol = castTypeRes.json.table.columns.find((c) => c.name === 'estimate');
    assert.equal(estimateCol?.type, 'integer');
    assert.equal(estimateCol?.defaultValue, null);

    const ownerFk = cachedAfterPatch.tables[0].foreignKeys.find((fk) =>
      fk.columns.includes('owner_id'),
    );
    assert.equal(ownerFk?.referencedSchema, 'auth');
    assert.equal(ownerFk?.referencedTable, 'users');

    // Protect auth schema on PATCH and DELETE
    const patchAuthRes = await client.request(
      `/portal/projects/${project.id}/schema/tables/users?schema=auth`,
      {
        method: 'PATCH',
        body: { dropColumns: ['password_hash'] },
      },
    );
    assert.equal(patchAuthRes.status, 403);

    const deleteAuthRes = await client.request(
      `/portal/projects/${project.id}/schema/tables/users?schema=auth`,
      { method: 'DELETE' },
    );
    assert.equal(deleteAuthRes.status, 403);

    const deleteRes = await client.request(
      `/portal/projects/${project.id}/schema/tables/todo_items`,
      { method: 'DELETE' },
    );
    assert.equal(deleteRes.status, 200);
    assert.deepEqual(deleteRes.json.schema.tables, []);
    assert.deepEqual(schemaService.getCachedSchema(project.id)?.tables, []);

    const deleteMissingRes = await client.request(
      `/portal/projects/${project.id}/schema/tables/todo_items`,
      { method: 'DELETE' },
    );
    assert.equal(deleteMissingRes.status, 404);
  });
});

test('Developer inspects rows of a public table in paginated tabular response and cannot read auth tables', async () => {
  await withServer(async ({ baseUrl, pool, projectDb }) => {
    const { client, project } = await createDeveloperAndProject(baseUrl, {
      email: 'rows@example.com',
      projectName: 'Rows App',
    });
    const bob = await createDeveloperAndProject(baseUrl, {
      email: 'bob-rows@example.com',
      projectName: 'Bob App',
    });

    const createRes = await client.request(
      `/portal/projects/${project.id}/schema/tables`,
      {
        method: 'POST',
        body: {
          name: 'products',
          columns: [
            { name: 'id', type: 'serial', primaryKey: true },
            { name: 'sku', type: 'text', nullable: false, unique: true },
            { name: 'price', type: 'integer', nullable: false },
          ],
        },
      },
    );
    assert.equal(createRes.status, 201);

    const { rows: projRows } = await pool.query(
      'SELECT * FROM projects WHERE id = $1',
      [project.id],
    );
    await projectDb.runTransaction(projRows[0], [
      `INSERT INTO "public"."products" ("sku", "price") VALUES ('SKU-1', 100), ('SKU-2', 200), ('SKU-3', 300)`,
    ]);

    const page1 = await client.request(
      `/portal/projects/${project.id}/schema/tables/products/rows?limit=2&offset=0`,
    );
    assert.equal(page1.status, 200);
    assert.equal(page1.json.totalCount, 3);
    assert.equal(page1.json.limit, 2);
    assert.equal(page1.json.offset, 0);
    assert.equal(page1.json.rows.length, 2);
    assert.deepEqual(
      page1.json.rows.map((r) => r.sku),
      ['SKU-1', 'SKU-2'],
    );
    assert.deepEqual(
      page1.json.table.columns.map((c) => c.name),
      ['id', 'sku', 'price'],
    );

    const page2 = await client.request(
      `/portal/projects/${project.id}/schema/tables/products/rows?limit=2&offset=2`,
    );
    assert.equal(page2.status, 200);
    assert.equal(page2.json.rows.length, 1);
    assert.equal(page2.json.rows[0].sku, 'SKU-3');

    const missingTable = await client.request(
      `/portal/projects/${project.id}/schema/tables/nonexistent/rows`,
    );
    assert.equal(missingTable.status, 404);

    const authTable = await client.request(
      `/portal/projects/${project.id}/schema/tables/users/rows?schema=auth`,
    );
    assert.equal(authTable.status, 403);

    const bobAccess = await bob.client.request(
      `/portal/projects/${project.id}/schema/tables/products/rows`,
    );
    assert.equal(bobAccess.status, 404);
  });
});
