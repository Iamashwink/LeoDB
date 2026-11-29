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
    await fn({ ...instance, provisioner });
  } finally {
    await instance.close();
    await provisioner.cleanup();
    await testDb.drop();
  }
}

async function setupDeveloperProject(baseUrl, { email, projectName }) {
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
  return { portal, project: projRes.json.project };
}

test('Developer executes SQL queries and DDL in portal SQL Editor and inspects rows, rowCounts, and PostgreSQL errors', async () => {
  await withServer(async ({ baseUrl, pool }) => {
    const owner = await setupDeveloperProject(baseUrl, {
      email: 'sql-owner@example.com',
      projectName: 'SQL Project',
    });
    const stranger = await setupDeveloperProject(baseUrl, {
      email: 'sql-stranger@example.com',
      projectName: 'Other SQL Project',
    });
    const anon = createHttpClient(baseUrl);

    // Unauthenticated & non-owner guards
    assert.equal(
      (
        await anon.request(`/portal/projects/${owner.project.id}/sql`, {
          method: 'POST',
          body: { sql: 'SELECT 1' },
        })
      ).status,
      401,
    );
    assert.equal(
      (
        await stranger.portal.request(`/portal/projects/${owner.project.id}/sql`, {
          method: 'POST',
          body: { sql: 'SELECT 1' },
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await owner.portal.request('/portal/projects/not-a-uuid/sql', {
          method: 'POST',
          body: { sql: 'SELECT 1' },
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await owner.portal.request(`/portal/projects/${owner.project.id}/sql`, {
          method: 'POST',
          body: { sql: '   ' },
        })
      ).status,
      400,
    );

    // Single SELECT returns rows, columns, rowCount, and command
    const selectRes = await owner.portal.request(
      `/portal/projects/${owner.project.id}/sql`,
      {
        method: 'POST',
        body: { sql: "SELECT 40 + 2 AS answer, 'leodb' AS label;" },
      },
    );
    assert.equal(selectRes.status, 200);
    assert.equal(selectRes.json.command, 'SELECT');
    assert.equal(selectRes.json.rowCount, 1);
    assert.deepEqual(selectRes.json.columns, ['answer', 'label']);
    assert.deepEqual(selectRes.json.rows, [{ answer: 42, label: 'leodb' }]);
    assert.equal(selectRes.json.results.length, 1);

    // Multi-statement DDL + DML returns per-statement results and final rows
    const ddlDmlRes = await owner.portal.request(
      `/portal/projects/${owner.project.id}/sql`,
      {
        method: 'POST',
        body: {
          sql: `
            CREATE TABLE public.items (
              id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
              name text NOT NULL,
              qty integer NOT NULL DEFAULT 1
            );
            INSERT INTO public.items (name, qty)
            VALUES ('Bolt', 5), ('Nut', 10)
            RETURNING name, qty;
          `,
        },
      },
    );
    assert.equal(ddlDmlRes.status, 200);
    assert.equal(ddlDmlRes.json.results.length, 2);
    assert.equal(ddlDmlRes.json.results[0].command, 'CREATE');
    assert.equal(ddlDmlRes.json.results[1].command, 'INSERT');
    assert.equal(ddlDmlRes.json.rowCount, 2);
    assert.deepEqual(ddlDmlRes.json.rows, [
      { name: 'Bolt', qty: 5 },
      { name: 'Nut', qty: 10 },
    ]);

    // PostgreSQL syntax error surfaces pgCode & message
    const syntaxErrRes = await owner.portal.request(
      `/portal/projects/${owner.project.id}/sql`,
      {
        method: 'POST',
        body: { sql: 'SELEC * FROM public.items;' },
      },
    );
    assert.equal(syntaxErrRes.status, 400);
    assert.equal(syntaxErrRes.json.pgCode, '42601');
    assert.ok(syntaxErrRes.json.error.length > 0);

    // Missing table error surfaces 404 & pgCode 42P01
    const missingTableErrRes = await owner.portal.request(
      `/portal/projects/${owner.project.id}/sql`,
      {
        method: 'POST',
        body: { sql: 'SELECT * FROM public.does_not_exist;' },
      },
    );
    assert.equal(missingTableErrRes.status, 404);
    assert.equal(missingTableErrRes.json.pgCode, '42P01');

    // Non-42*/22*/23* PostgreSQL errors (e.g. P0001 RAISE EXCEPTION, 3F000 invalid schema) surface PG error instead of 500
    const raiseErrRes = await owner.portal.request(
      `/portal/projects/${owner.project.id}/sql`,
      {
        method: 'POST',
        body: { sql: "DO $$ BEGIN RAISE EXCEPTION 'custom sql failure'; END $$;" },
      },
    );
    assert.equal(raiseErrRes.status, 400);
    assert.equal(raiseErrRes.json.pgCode, 'P0001');
    assert.match(raiseErrRes.json.error, /custom sql failure/);

    const missingSchemaErrRes = await owner.portal.request(
      `/portal/projects/${owner.project.id}/sql`,
      {
        method: 'POST',
        body: { sql: 'CREATE TABLE missing_schema.bad (id int);' },
      },
    );
    assert.equal(missingSchemaErrRes.status, 400);
    assert.equal(missingSchemaErrRes.json.pgCode, '3F000');

    // STOPPED project rejects SQL execution with 503
    await pool.query("UPDATE projects SET status = 'STOPPED' WHERE id = $1", [
      owner.project.id,
    ]);
    const stoppedRes = await owner.portal.request(
      `/portal/projects/${owner.project.id}/sql`,
      {
        method: 'POST',
        body: { sql: 'SELECT 1;' },
      },
    );
    assert.equal(stoppedRes.status, 503);
  });
});

test('SQL Editor runs as scoped non-superuser role protecting auth schema and immediately re-introspects public tables for /rest/*', async () => {
  await withServer(async ({ baseUrl }) => {
    const { portal, project } = await setupDeveloperProject(baseUrl, {
      email: 'sql-guard@example.com',
      projectName: 'Guarded SQL Project',
    });

    // Prime schema cache while empty
    const initialSchema = await portal.request(`/portal/projects/${project.id}/schema`);
    assert.equal(initialSchema.status, 200);
    assert.deepEqual(initialSchema.json.schema.tables, []);

    // Confirm execution runs under the Project's scoped non-superuser role
    const roleCheck = await portal.request(`/portal/projects/${project.id}/sql`, {
      method: 'POST',
      body: {
        sql: 'SELECT current_user AS role_name, usesuper FROM pg_user WHERE usename = current_user;',
      },
    });
    assert.equal(roleCheck.status, 200);
    assert.equal(roleCheck.json.rows[0].role_name, project.dbRoleName);
    assert.equal(roleCheck.json.rows[0].usesuper, false);

    // Destructive or unauthorized operations on reserved `auth` schema are rejected by PostgreSQL (42501 -> 403)
    const forbiddenAuthStatements = [
      'DROP SCHEMA auth CASCADE;',
      'ALTER SCHEMA auth RENAME TO hacked_auth;',
      'DROP TABLE auth.users;',
      'ALTER TABLE auth.users ADD COLUMN hacked text;',
      'SELECT * FROM auth.users;',
      'CREATE TABLE auth.evil (id int);',
    ];
    for (const stmt of forbiddenAuthStatements) {
      const res = await portal.request(`/portal/projects/${project.id}/sql`, {
        method: 'POST',
        body: { sql: stmt },
      });
      assert.equal(res.status, 403, `Expected 403 for "${stmt}", got ${res.status}`);
      assert.equal(res.json.pgCode, '42501');
    }

    // Creating public tables (including FK to auth.users(id)) & indexes triggers immediate re-introspection
    const createRes = await portal.request(`/portal/projects/${project.id}/sql`, {
      method: 'POST',
      body: {
        sql: `
          CREATE TABLE public.articles (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            author_id uuid REFERENCES auth.users(id) ON DELETE CASCADE,
            title text NOT NULL
          );
          CREATE INDEX idx_articles_author_id ON public.articles (author_id);
          CREATE TABLE reviews (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            article_id uuid NOT NULL REFERENCES public.articles(id) ON DELETE CASCADE,
            rating integer NOT NULL
          );
        `,
      },
    });
    assert.equal(createRes.status, 200);
    assert.deepEqual(
      createRes.json.schema.tables.map((t) => t.name),
      ['articles', 'reviews'],
    );

    // Newly created tables & FK relationships are immediately usable in /rest/* without manual refresh
    const api = createHttpClient(baseUrl);
    const headers = { 'x-api-key': project.publicKey };

    const articleRes = await api.request('/rest/articles', {
      method: 'POST',
      headers,
      body: { title: 'SQL Created' },
    });
    assert.equal(articleRes.status, 201);
    const articleId = articleRes.json[0].id;

    const reviewRes = await api.request('/rest/reviews', {
      method: 'POST',
      headers,
      body: { article_id: articleId, rating: 5 },
    });
    assert.equal(reviewRes.status, 201);

    const embedRes = await api.request(
      '/rest/reviews?select=rating,articles(title)',
      { headers },
    );
    assert.equal(embedRes.status, 200);
    assert.deepEqual(embedRes.json, [
      { rating: 5, articles: { title: 'SQL Created' } },
    ]);

    // Altering table via SQL Editor immediately exposes new column on /rest/*
    const alterRes = await portal.request(`/portal/projects/${project.id}/sql`, {
      method: 'POST',
      body: {
        sql: "ALTER TABLE public.articles ADD COLUMN summary text NOT NULL DEFAULT 'draft';",
      },
    });
    assert.equal(alterRes.status, 200);
    const getAltered = await api.request(
      '/rest/articles?select=title,summary',
      { headers },
    );
    assert.equal(getAltered.status, 200);
    assert.deepEqual(getAltered.json, [{ title: 'SQL Created', summary: 'draft' }]);
  });
});

test('raw SQL dropping or renaming tables or ownership columns flags stale access rules and fails closed on /rest/*', async () => {
  await withServer(async ({ baseUrl }) => {
    const { portal, project } = await setupDeveloperProject(baseUrl, {
      email: 'sql-stale@example.com',
      projectName: 'Fail Closed Project',
    });

    // Create tables via SQL Editor
    const setupSql = await portal.request(`/portal/projects/${project.id}/sql`, {
      method: 'POST',
      body: {
        sql: `
          CREATE TABLE public.categories (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            name text NOT NULL
          );
          CREATE TABLE public.posts (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            category_id uuid REFERENCES public.categories(id) ON DELETE SET NULL,
            user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
            title text NOT NULL
          );
          CREATE TABLE public.secrets (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            code text NOT NULL
          );
        `,
      },
    });
    assert.equal(setupSql.status, 200);
    assert.deepEqual(setupSql.json.staleRules, []);

    // Configure protected rules on posts (ownership) and secrets (role-protected)
    for (const method of ['GET', 'POST']) {
      assert.equal(
        (
          await portal.request(`/portal/projects/${project.id}/rules/posts/${method}`, {
            method: 'PUT',
            body: { mode: 'protected', ownershipColumn: 'user_id' },
          })
        ).status,
        200,
      );
    }
    assert.equal(
      (
        await portal.request(`/portal/projects/${project.id}/rules/secrets/GET`, {
          method: 'PUT',
          body: { mode: 'protected', allowedRoles: ['admin'] },
        })
      ).status,
      200,
    );

    const api = createHttpClient(baseUrl);
    const baseHeaders = { 'x-api-key': project.publicKey };

    // Sign up End User Alice and seed data
    const aliceSignup = await api.request('/auth/signup', {
      method: 'POST',
      headers: baseHeaders,
      body: { email: 'alice-sql@example.com', password: 'password-1234' },
    });
    assert.equal(aliceSignup.status, 201);
    const aliceHeaders = {
      ...baseHeaders,
      authorization: `Bearer ${aliceSignup.json.accessToken}`,
    };

    const catRes = await api.request('/rest/categories', {
      method: 'POST',
      headers: baseHeaders,
      body: { name: 'Engineering' },
    });
    assert.equal(catRes.status, 201);
    const catId = catRes.json[0].id;

    assert.equal(
      (
        await api.request('/rest/posts', {
          method: 'POST',
          headers: aliceHeaders,
          body: { category_id: catId, title: 'Confidential Post' },
        })
      ).status,
      201,
    );

    // 1. Raw SQL renames ownership column `user_id` -> `owner_uuid`
    const renameColRes = await portal.request(`/portal/projects/${project.id}/sql`, {
      method: 'POST',
      body: { sql: 'ALTER TABLE public.posts RENAME COLUMN user_id TO owner_uuid;' },
    });
    assert.equal(renameColRes.status, 200);
    assert.equal(renameColRes.json.staleRules.length, 2);
    assert.ok(renameColRes.json.staleRules.every((r) => r.stale && /user_id/.test(r.staleReason)));

    // Portal rules endpoint reports stale rules
    const rulesAfterColRename = await portal.request(`/portal/projects/${project.id}/rules`);
    assert.equal(rulesAfterColRename.status, 200);
    assert.equal(
      rulesAfterColRename.json.rules.filter((r) => r.stale).length,
      2,
    );

    // Affected /rest/posts routes (root + embed, anon + authenticated) fail closed with 403
    assert.equal((await api.request('/rest/posts', { headers: baseHeaders })).status, 403);
    assert.equal((await api.request('/rest/posts', { headers: aliceHeaders })).status, 403);
    assert.equal(
      (
        await api.request('/rest/categories?select=name,posts(title)', {
          headers: aliceHeaders,
        })
      ).status,
      403,
    );

    // Repair ownership rule to use `owner_uuid` -> /rest/posts works again
    for (const method of ['GET', 'POST']) {
      assert.equal(
        (
          await portal.request(`/portal/projects/${project.id}/rules/posts/${method}`, {
            method: 'PUT',
            body: { mode: 'protected', ownershipColumn: 'owner_uuid' },
          })
        ).status,
        200,
      );
    }
    const repairedGet = await api.request('/rest/posts', { headers: aliceHeaders });
    assert.equal(repairedGet.status, 200);
    assert.equal(repairedGet.json.length, 1);

    // 2. Raw SQL renames protected table `posts` -> `renamed_posts`
    const renameTableRes = await portal.request(`/portal/projects/${project.id}/sql`, {
      method: 'POST',
      body: { sql: 'ALTER TABLE public.posts RENAME TO renamed_posts;' },
    });
    assert.equal(renameTableRes.status, 200);
    assert.equal(renameTableRes.json.staleRules.length, 2);
    assert.match(renameTableRes.json.staleRules[0].staleReason, /renamed_posts/);

    // Old path, renamed path, and embed targeting renamed table all fail closed (403)
    assert.equal((await api.request('/rest/posts', { headers: aliceHeaders })).status, 403);
    assert.equal((await api.request('/rest/renamed_posts', { headers: baseHeaders })).status, 403);
    assert.equal((await api.request('/rest/renamed_posts', { headers: aliceHeaders })).status, 403);
    assert.equal(
      (
        await api.request('/rest/categories?select=name,renamed_posts(title)', {
          headers: aliceHeaders,
        })
      ).status,
      403,
    );

    // Clearing stale rules on `posts` and re-configuring on `renamed_posts` restores access
    for (const method of ['GET', 'POST']) {
      assert.equal(
        (
          await portal.request(`/portal/projects/${project.id}/rules/posts/${method}`, {
            method: 'DELETE',
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await portal.request(`/portal/projects/${project.id}/rules/renamed_posts/${method}`, {
            method: 'PUT',
            body: { mode: 'protected', ownershipColumn: 'owner_uuid' },
          })
        ).status,
        200,
      );
    }
    const renamedOk = await api.request('/rest/renamed_posts', { headers: aliceHeaders });
    assert.equal(renamedOk.status, 200);
    assert.equal(renamedOk.json.length, 1);

    // 3. Raw SQL drops protected table `secrets` -> fails closed (403) even after recreation until rule is re-saved
    const dropTableRes = await portal.request(`/portal/projects/${project.id}/sql`, {
      method: 'POST',
      body: { sql: 'DROP TABLE public.secrets;' },
    });
    assert.equal(dropTableRes.status, 200);
    assert.equal(dropTableRes.json.staleRules.length, 1);
    assert.equal(dropTableRes.json.staleRules[0].tableName, 'secrets');
    assert.match(dropTableRes.json.staleRules[0].staleReason, /no longer exists/);

    assert.equal((await api.request('/rest/secrets', { headers: baseHeaders })).status, 403);
    assert.equal((await api.request('/rest/secrets', { headers: aliceHeaders })).status, 403);

    // Recreating `secrets` with a new OID still flags rule as stale and fails closed until re-saved
    const recreateRes = await portal.request(`/portal/projects/${project.id}/sql`, {
      method: 'POST',
      body: {
        sql: 'CREATE TABLE public.secrets (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code text NOT NULL);',
      },
    });
    assert.equal(recreateRes.status, 200);
    assert.equal(recreateRes.json.staleRules.length, 1);
    assert.equal((await api.request('/rest/secrets', { headers: aliceHeaders })).status, 403);
  });
});


