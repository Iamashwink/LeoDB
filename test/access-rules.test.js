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

async function setupProjectWithSchema(
  baseUrl,
  { email = 'dev@example.com', projectName = 'Rules App', tables = [] } = {},
) {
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

  for (const tableDef of tables) {
    const res = await portal.request(`/portal/projects/${project.id}/schema/tables`, {
      method: 'POST',
      body: tableDef,
    });
    assert.equal(
      res.status,
      201,
      `Failed creating table ${tableDef.name}: ${JSON.stringify(res.json)}`,
    );
  }

  return { portal, project };
}

test('Developer can configure, list, update, and reset per-table per-method access rules with schema and role validation', async () => {
  await withServer(async ({ baseUrl }) => {
    const { portal, project } = await setupProjectWithSchema(baseUrl, {
      email: 'owner@example.com',
      tables: [
        {
          name: 'posts',
          columns: [
            { name: 'id', type: 'uuid', primaryKey: true, defaultValue: 'gen_random_uuid()' },
            {
              name: 'user_id',
              type: 'uuid',
              nullable: false,
              references: { schema: 'auth', table: 'users', column: 'id', onDelete: 'CASCADE' },
            },
            { name: 'title', type: 'text', nullable: false },
            { name: 'views', type: 'integer', nullable: false, defaultValue: 0 },
          ],
        },
      ],
    });

    const otherDev = await setupProjectWithSchema(baseUrl, {
      email: 'stranger@example.com',
      projectName: 'Stranger App',
    });

    const unauth = createHttpClient(baseUrl);
    assert.equal((await unauth.request(`/portal/projects/${project.id}/rules`)).status, 401);
    assert.equal(
      (await otherDev.portal.request(`/portal/projects/${project.id}/rules`)).status,
      404,
    );

    const initialRes = await portal.request(`/portal/projects/${project.id}/rules`);
    assert.equal(initialRes.status, 200);
    assert.deepEqual(initialRes.json.rules, []);

    // Create custom role 'moderator'
    const roleRes = await portal.request(`/portal/projects/${project.id}/auth/roles`, {
      method: 'POST',
      body: { name: 'moderator', description: 'Content moderator' },
    });
    assert.equal(roleRes.status, 201);

    // Invalid method -> 400
    const badMethod = await portal.request(
      `/portal/projects/${project.id}/rules/posts/TRACE`,
      {
        method: 'PUT',
        body: { mode: 'protected' },
      },
    );
    assert.equal(badMethod.status, 400);

    // Nonexistent table -> 404
    const missingTable = await portal.request(
      `/portal/projects/${project.id}/rules/missing_table/GET`,
      {
        method: 'PUT',
        body: { mode: 'protected' },
      },
    );
    assert.equal(missingTable.status, 404);

    // Unknown ownership column -> 400
    const missingCol = await portal.request(
      `/portal/projects/${project.id}/rules/posts/GET`,
      {
        method: 'PUT',
        body: { mode: 'protected', ownershipColumn: 'nonexistent_col' },
      },
    );
    assert.equal(missingCol.status, 400);

    // Incompatible ownership column types (integer, text) -> 400
    for (const badCol of ['views', 'title']) {
      const badColType = await portal.request(
        `/portal/projects/${project.id}/rules/posts/GET`,
        {
          method: 'PUT',
          body: { mode: 'protected', ownershipColumn: badCol },
        },
      );
      assert.equal(badColType.status, 400);
    }

    // Unknown role -> 400
    const badRole = await portal.request(
      `/portal/projects/${project.id}/rules/posts/GET`,
      {
        method: 'PUT',
        body: { mode: 'protected', allowedRoles: ['superadmin'] },
      },
    );
    assert.equal(badRole.status, 400);

    // Setting ownershipColumn or allowedRoles on public rule -> 400
    const publicWithOwner = await portal.request(
      `/portal/projects/${project.id}/rules/posts/GET`,
      {
        method: 'PUT',
        body: { mode: 'public', ownershipColumn: 'user_id' },
      },
    );
    assert.equal(publicWithOwner.status, 400);

    // Valid protected rule with roles and ownership column
    const putGet = await portal.request(
      `/portal/projects/${project.id}/rules/posts/get`,
      {
        method: 'PUT',
        body: {
          mode: 'protected',
          allowedRoles: ['authenticated', 'moderator', 'authenticated'],
          ownershipColumn: 'user_id',
        },
      },
    );
    assert.equal(putGet.status, 200);
    assert.equal(putGet.json.rule.tableName, 'posts');
    assert.equal(putGet.json.rule.method, 'GET');
    assert.equal(putGet.json.rule.mode, 'protected');
    assert.deepEqual(putGet.json.rule.allowedRoles, ['authenticated', 'moderator']);
    assert.equal(putGet.json.rule.ownershipColumn, 'user_id');
    assert.equal(putGet.json.rule.stale, false);
    assert.equal(putGet.json.rule.staleReason, null);

    // Upsert updates existing rule
    const updateGet = await portal.request(
      `/portal/projects/${project.id}/rules/posts/GET`,
      {
        method: 'PUT',
        body: {
          mode: 'protected',
          allowedRoles: ['moderator'],
          ownershipColumn: 'user_id',
        },
      },
    );
    assert.equal(updateGet.status, 200);
    assert.deepEqual(updateGet.json.rule.allowedRoles, ['moderator']);

    const listRes = await portal.request(`/portal/projects/${project.id}/rules`);
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json.rules.length, 1);
    assert.equal(listRes.json.rules[0].stale, false);

    // Dropping the ownership column flags the rule as stale
    const dropColRes = await portal.request(
      `/portal/projects/${project.id}/schema/tables/posts`,
      {
        method: 'PATCH',
        body: { dropColumns: ['user_id'] },
      },
    );
    assert.equal(dropColRes.status, 200);

    const staleListRes = await portal.request(`/portal/projects/${project.id}/rules`);
    assert.equal(staleListRes.status, 200);
    assert.equal(staleListRes.json.rules[0].stale, true);
    assert.match(staleListRes.json.rules[0].staleReason, /user_id/);

    // Resetting rule back to public clears ownership/roles
    const resetPublic = await portal.request(
      `/portal/projects/${project.id}/rules/posts/GET`,
      {
        method: 'PUT',
        body: { mode: 'public' },
      },
    );
    assert.equal(resetPublic.status, 200);
    assert.equal(resetPublic.json.rule.mode, 'public');
    assert.deepEqual(resetPublic.json.rule.allowedRoles, []);
    assert.equal(resetPublic.json.rule.ownershipColumn, null);
    assert.equal(resetPublic.json.rule.stale, false);

    // Deleting a rule restores default public state
    const delRes = await portal.request(
      `/portal/projects/${project.id}/rules/posts/GET`,
      { method: 'DELETE' },
    );
    assert.equal(delRes.status, 200);
    const afterDel = await portal.request(`/portal/projects/${project.id}/rules`);
    assert.deepEqual(afterDel.json.rules, []);
  });
});

test('REST routes enforce public vs protected mode, JWT validity, allowed End User roles, and fail closed on stale rules', async () => {
  await withServer(async ({ baseUrl }) => {
    const { portal, project } = await setupProjectWithSchema(baseUrl, {
      email: 'dev-roles@example.com',
      projectName: 'Role Guard App',
      tables: [
        {
          name: 'notes',
          columns: [
            { name: 'id', type: 'uuid', primaryKey: true, defaultValue: 'gen_random_uuid()' },
            { name: 'owner_id', type: 'uuid', nullable: true },
            { name: 'title', type: 'text', nullable: false },
          ],
        },
      ],
    });

    const otherProjectSetup = await setupProjectWithSchema(baseUrl, {
      email: 'other-dev@example.com',
      projectName: 'Other App',
    });

    await portal.request(`/portal/projects/${project.id}/auth/roles`, {
      method: 'POST',
      body: { name: 'moderator' },
    });

    // POST -> protected (any valid End User role)
    assert.equal(
      (
        await portal.request(`/portal/projects/${project.id}/rules/notes/POST`, {
          method: 'PUT',
          body: { mode: 'protected' },
        })
      ).status,
      200,
    );
    // PATCH -> protected (moderator or admin)
    assert.equal(
      (
        await portal.request(`/portal/projects/${project.id}/rules/notes/PATCH`, {
          method: 'PUT',
          body: { mode: 'protected', allowedRoles: ['moderator', 'admin'] },
        })
      ).status,
      200,
    );
    // DELETE -> protected (admin only)
    assert.equal(
      (
        await portal.request(`/portal/projects/${project.id}/rules/notes/DELETE`, {
          method: 'PUT',
          body: { mode: 'protected', allowedRoles: ['admin'] },
        })
      ).status,
      200,
    );

    const api = createHttpClient(baseUrl);
    const baseHeaders = { 'x-api-key': project.publicKey };

    // GET remains public by default
    const anonGet = await api.request('/rest/notes', { headers: baseHeaders });
    assert.equal(anonGet.status, 200);

    // Anonymous POST/PATCH/DELETE rejected with 401 before query execution
    assert.equal(
      (
        await api.request('/rest/notes', {
          method: 'POST',
          headers: baseHeaders,
          body: { title: 'Anon note' },
        })
      ).status,
      401,
    );
    assert.equal(
      (
        await api.request('/rest/notes', {
          method: 'PATCH',
          headers: baseHeaders,
          body: { title: 'Updated' },
        })
      ).status,
      401,
    );
    assert.equal(
      (
        await api.request('/rest/notes', {
          method: 'DELETE',
          headers: baseHeaders,
        })
      ).status,
      401,
    );

    // Invalid / malformed / cross-project JWTs rejected with 401
    const otherSignup = await api.request('/auth/signup', {
      method: 'POST',
      headers: { 'x-api-key': otherProjectSetup.project.publicKey },
      body: { email: 'cross@example.com', password: 'password-1234' },
    });
    assert.equal(otherSignup.status, 201);

    for (const badAuth of [
      'Basic dXNlcjpwYXNz',
      'Bearer not-a-jwt',
      `Bearer ${otherSignup.json.accessToken}`,
    ]) {
      const protectedRes = await api.request('/rest/notes', {
        method: 'POST',
        headers: { ...baseHeaders, authorization: badAuth },
        body: { title: 'Bad auth' },
      });
      assert.equal(protectedRes.status, 401);

      const publicWithBadAuth = await api.request('/rest/notes', {
        headers: { ...baseHeaders, authorization: badAuth },
      });
      assert.equal(publicWithBadAuth.status, 200);
    }

    // Signup regular 'authenticated' End User
    const signup = await api.request('/auth/signup', {
      method: 'POST',
      headers: baseHeaders,
      body: { email: 'reader@example.com', password: 'password-1234' },
    });
    assert.equal(signup.status, 201);
    const userId = signup.json.user.id;
    const authHeaders = {
      ...baseHeaders,
      authorization: `Bearer ${signup.json.accessToken}`,
    };

    // 'authenticated' user can POST (allowedRoles empty = any valid End User role)
    const created = await api.request('/rest/notes', {
      method: 'POST',
      headers: authHeaders,
      body: { title: 'User Note' },
    });
    assert.equal(created.status, 201);
    const noteId = created.json[0].id;

    // 'authenticated' user rejected with 403 on PATCH and DELETE
    assert.equal(
      (
        await api.request(`/rest/notes?id=eq.${noteId}`, {
          method: 'PATCH',
          headers: authHeaders,
          body: { title: 'Blocked' },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await api.request(`/rest/notes?id=eq.${noteId}`, {
          method: 'DELETE',
          headers: authHeaders,
        })
      ).status,
      403,
    );

    // Promote user to 'moderator' -> PATCH allowed, DELETE still 403
    await portal.request(`/portal/projects/${project.id}/auth/users/${userId}/role`, {
      method: 'PATCH',
      body: { role: 'moderator' },
    });
    const modLogin = await api.request('/auth/login', {
      method: 'POST',
      headers: baseHeaders,
      body: { email: 'reader@example.com', password: 'password-1234' },
    });
    const modHeaders = {
      ...baseHeaders,
      authorization: `Bearer ${modLogin.json.accessToken}`,
    };

    const patched = await api.request(`/rest/notes?id=eq.${noteId}`, {
      method: 'PATCH',
      headers: modHeaders,
      body: { title: 'Moderated Note' },
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.json[0].title, 'Moderated Note');

    assert.equal(
      (
        await api.request(`/rest/notes?id=eq.${noteId}`, {
          method: 'DELETE',
          headers: modHeaders,
        })
      ).status,
      403,
    );

    // Promote user to 'admin' -> DELETE allowed
    await portal.request(`/portal/projects/${project.id}/auth/users/${userId}/role`, {
      method: 'PATCH',
      body: { role: 'admin' },
    });
    const adminLogin = await api.request('/auth/login', {
      method: 'POST',
      headers: baseHeaders,
      body: { email: 'reader@example.com', password: 'password-1234' },
    });
    const adminHeaders = {
      ...baseHeaders,
      authorization: `Bearer ${adminLogin.json.accessToken}`,
    };

    const deleted = await api.request(`/rest/notes?id=eq.${noteId}`, {
      method: 'DELETE',
      headers: adminHeaders,
    });
    assert.equal(deleted.status, 200);
    assert.equal(deleted.json.length, 1);

    // Stale ownership column rule fails closed (403) instead of bypassing ownership
    assert.equal(
      (
        await portal.request(`/portal/projects/${project.id}/rules/notes/GET`, {
          method: 'PUT',
          body: { mode: 'protected', ownershipColumn: 'owner_id' },
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await portal.request(`/portal/projects/${project.id}/schema/tables/notes`, {
          method: 'PATCH',
          body: { dropColumns: ['owner_id'] },
        })
      ).status,
      200,
    );
    const staleGet = await api.request('/rest/notes', { headers: adminHeaders });
    assert.equal(staleGet.status, 403);
  });
});

test('row-ownership rules isolate GET/PATCH/DELETE to jwt.sub and derive or validate ownership on POST/PATCH', async () => {
  await withServer(async ({ baseUrl }) => {
    const { portal, project } = await setupProjectWithSchema(baseUrl, {
      email: 'owner-rules@example.com',
      projectName: 'Ownership App',
      tables: [
        {
          name: 'posts',
          columns: [
            { name: 'id', type: 'uuid', primaryKey: true, defaultValue: 'gen_random_uuid()' },
            {
              name: 'user_id',
              type: 'uuid',
              nullable: false,
              references: { schema: 'auth', table: 'users', column: 'id', onDelete: 'CASCADE' },
            },
            { name: 'title', type: 'text', nullable: false },
          ],
        },
      ],
    });

    for (const method of ['GET', 'POST', 'PATCH', 'DELETE']) {
      const ruleRes = await portal.request(
        `/portal/projects/${project.id}/rules/posts/${method}`,
        {
          method: 'PUT',
          body: { mode: 'protected', ownershipColumn: 'user_id' },
        },
      );
      assert.equal(ruleRes.status, 200);
    }

    const api = createHttpClient(baseUrl);
    const baseHeaders = { 'x-api-key': project.publicKey };

    const aliceSignup = await api.request('/auth/signup', {
      method: 'POST',
      headers: baseHeaders,
      body: { email: 'alice@example.com', password: 'alice-password-123' },
    });
    assert.equal(aliceSignup.status, 201);
    const alice = aliceSignup.json.user;
    const aliceHeaders = {
      ...baseHeaders,
      authorization: `Bearer ${aliceSignup.json.accessToken}`,
    };

    const bobSignup = await api.request('/auth/signup', {
      method: 'POST',
      headers: baseHeaders,
      body: { email: 'bob@example.com', password: 'bob-password-123' },
    });
    assert.equal(bobSignup.status, 201);
    const bob = bobSignup.json.user;
    const bobHeaders = {
      ...baseHeaders,
      authorization: `Bearer ${bobSignup.json.accessToken}`,
    };

    // POST omitting user_id derives user_id from jwt.sub
    const aliceCreate1 = await api.request('/rest/posts', {
      method: 'POST',
      headers: aliceHeaders,
      body: { title: 'Alice Derived' },
    });
    assert.equal(aliceCreate1.status, 201);
    assert.equal(aliceCreate1.json[0].user_id, alice.id);

    // POST supplying matching user_id succeeds
    const aliceCreate2 = await api.request('/rest/posts', {
      method: 'POST',
      headers: aliceHeaders,
      body: { title: 'Alice Explicit', user_id: alice.id },
    });
    assert.equal(aliceCreate2.status, 201);
    assert.equal(aliceCreate2.json[0].user_id, alice.id);

    // POST attempting to spoof Bob's user_id -> 403
    const spoofPost = await api.request('/rest/posts', {
      method: 'POST',
      headers: aliceHeaders,
      body: { title: 'Spoofed', user_id: bob.id },
    });
    assert.equal(spoofPost.status, 403);

    // Bulk POST with one spoofed row -> 403 and no partial insert
    const bulkSpoofPost = await api.request('/rest/posts', {
      method: 'POST',
      headers: aliceHeaders,
      body: [
        { title: 'Bulk Should Rollback' },
        { title: 'Bulk Spoof', user_id: bob.id },
      ],
    });
    assert.equal(bulkSpoofPost.status, 403);

    // Bob creates his own post
    const bobCreate = await api.request('/rest/posts', {
      method: 'POST',
      headers: bobHeaders,
      body: { title: 'Bob Post' },
    });
    assert.equal(bobCreate.status, 201);
    const bobPost = bobCreate.json[0];
    assert.equal(bobPost.user_id, bob.id);

    // GET returns only caller's rows
    const aliceList = await api.request('/rest/posts?order=title.asc', {
      headers: aliceHeaders,
    });
    assert.equal(aliceList.status, 200);
    assert.deepEqual(
      aliceList.json.map((r) => r.title),
      ['Alice Derived', 'Alice Explicit'],
    );

    // GET filtering by Bob's user_id returns empty (never leaks Bob's row)
    const aliceFilterBob = await api.request(`/rest/posts?user_id=eq.${bob.id}`, {
      headers: aliceHeaders,
    });
    assert.equal(aliceFilterBob.status, 200);
    assert.deepEqual(aliceFilterBob.json, []);

    // PATCH targeting Bob's row updates 0 rows
    const alicePatchBob = await api.request(`/rest/posts?id=eq.${bobPost.id}`, {
      method: 'PATCH',
      headers: aliceHeaders,
      body: { title: 'Hacked by Alice' },
    });
    assert.equal(alicePatchBob.status, 200);
    assert.deepEqual(alicePatchBob.json, []);

    // PATCH attempting to reassign ownership column to Bob -> 403
    const aliceTransfer = await api.request(
      `/rest/posts?id=eq.${aliceCreate1.json[0].id}`,
      {
        method: 'PATCH',
        headers: aliceHeaders,
        body: { user_id: bob.id },
      },
    );
    assert.equal(aliceTransfer.status, 403);

    // PATCH on Alice's own row succeeds
    const alicePatchOwn = await api.request(
      `/rest/posts?id=eq.${aliceCreate1.json[0].id}`,
      {
        method: 'PATCH',
        headers: aliceHeaders,
        body: { title: 'Alice Updated' },
      },
    );
    assert.equal(alicePatchOwn.status, 200);
    assert.equal(alicePatchOwn.json[0].title, 'Alice Updated');

    // DELETE targeting Bob's row deletes 0 rows
    const aliceDeleteBob = await api.request(`/rest/posts?id=eq.${bobPost.id}`, {
      method: 'DELETE',
      headers: aliceHeaders,
    });
    assert.equal(aliceDeleteBob.status, 200);
    assert.deepEqual(aliceDeleteBob.json, []);

    // Unfiltered DELETE by Alice deletes only Alice's posts; Bob's post survives
    const aliceDeleteAll = await api.request('/rest/posts', {
      method: 'DELETE',
      headers: aliceHeaders,
    });
    assert.equal(aliceDeleteAll.status, 200);
    assert.equal(aliceDeleteAll.json.length, 2);

    const bobListAfter = await api.request('/rest/posts', { headers: bobHeaders });
    assert.equal(bobListAfter.status, 200);
    assert.equal(bobListAfter.json.length, 1);
    assert.equal(bobListAfter.json[0].title, 'Bob Post');
  });
});

test('relationship embeds in select enforce target-table route, role, row-ownership, and fail-closed rules inside joined subqueries', async () => {
  await withServer(async ({ baseUrl }) => {
    const { portal, project } = await setupProjectWithSchema(baseUrl, {
      email: 'embed-auth@example.com',
      projectName: 'Embed Auth App',
      tables: [
        {
          name: 'categories',
          columns: [
            { name: 'id', type: 'uuid', primaryKey: true, defaultValue: 'gen_random_uuid()' },
            { name: 'name', type: 'text', nullable: false, unique: true },
          ],
        },
        {
          name: 'posts',
          columns: [
            { name: 'id', type: 'uuid', primaryKey: true, defaultValue: 'gen_random_uuid()' },
            {
              name: 'user_id',
              type: 'uuid',
              nullable: false,
              references: { schema: 'auth', table: 'users', column: 'id', onDelete: 'CASCADE' },
            },
            {
              name: 'category_id',
              type: 'uuid',
              nullable: false,
              references: { schema: 'public', table: 'categories', column: 'id', onDelete: 'CASCADE' },
            },
            { name: 'title', type: 'text', nullable: false },
          ],
        },
        {
          name: 'comments',
          columns: [
            { name: 'id', type: 'uuid', primaryKey: true, defaultValue: 'gen_random_uuid()' },
            {
              name: 'post_id',
              type: 'uuid',
              nullable: false,
              references: { schema: 'public', table: 'posts', column: 'id', onDelete: 'CASCADE' },
            },
            { name: 'body', type: 'text', nullable: false },
          ],
        },
        {
          name: 'admin_notes',
          columns: [
            { name: 'id', type: 'uuid', primaryKey: true, defaultValue: 'gen_random_uuid()' },
            {
              name: 'post_id',
              type: 'uuid',
              nullable: false,
              references: { schema: 'public', table: 'posts', column: 'id', onDelete: 'CASCADE' },
            },
            { name: 'note', type: 'text', nullable: false },
          ],
        },
        {
          name: 'secrets',
          columns: [
            { name: 'id', type: 'uuid', primaryKey: true, defaultValue: 'gen_random_uuid()' },
            {
              name: 'category_id',
              type: 'uuid',
              nullable: false,
              references: { schema: 'public', table: 'categories', column: 'id', onDelete: 'CASCADE' },
            },
            { name: 'owner_id', type: 'uuid', nullable: true },
            { name: 'label', type: 'text', nullable: false },
          ],
        },
      ],
    });

    // posts: protected GET & POST with ownership user_id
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
    // admin_notes: protected GET & POST for admin role only
    for (const method of ['GET', 'POST']) {
      assert.equal(
        (
          await portal.request(`/portal/projects/${project.id}/rules/admin_notes/${method}`, {
            method: 'PUT',
            body: { mode: 'protected', allowedRoles: ['admin'] },
          })
        ).status,
        200,
      );
    }
    // secrets: protected GET with ownership owner_id (will be made stale later)
    assert.equal(
      (
        await portal.request(`/portal/projects/${project.id}/rules/secrets/GET`, {
          method: 'PUT',
          body: { mode: 'protected', ownershipColumn: 'owner_id' },
        })
      ).status,
      200,
    );

    const api = createHttpClient(baseUrl);
    const baseHeaders = { 'x-api-key': project.publicKey };

    const aliceSignup = await api.request('/auth/signup', {
      method: 'POST',
      headers: baseHeaders,
      body: { email: 'alice-embed@example.com', password: 'password-1234' },
    });
    const aliceHeaders = {
      ...baseHeaders,
      authorization: `Bearer ${aliceSignup.json.accessToken}`,
    };

    const bobSignup = await api.request('/auth/signup', {
      method: 'POST',
      headers: baseHeaders,
      body: { email: 'bob-embed@example.com', password: 'password-1234' },
    });
    const bobHeaders = {
      ...baseHeaders,
      authorization: `Bearer ${bobSignup.json.accessToken}`,
    };

    const adminSignup = await api.request('/auth/signup', {
      method: 'POST',
      headers: baseHeaders,
      body: { email: 'admin-embed@example.com', password: 'password-1234' },
    });
    await portal.request(
      `/portal/projects/${project.id}/auth/users/${adminSignup.json.user.id}/role`,
      {
        method: 'PATCH',
        body: { role: 'admin' },
      },
    );
    const adminLogin = await api.request('/auth/login', {
      method: 'POST',
      headers: baseHeaders,
      body: { email: 'admin-embed@example.com', password: 'password-1234' },
    });
    const adminHeaders = {
      ...baseHeaders,
      authorization: `Bearer ${adminLogin.json.accessToken}`,
    };

    // Seed public categories
    const catRes = await api.request('/rest/categories', {
      method: 'POST',
      headers: baseHeaders,
      body: [{ name: 'Bob Only' }, { name: 'Shared' }],
    });
    assert.equal(catRes.status, 201);
    const bobOnlyCat = catRes.json.find((c) => c.name === 'Bob Only');
    const sharedCat = catRes.json.find((c) => c.name === 'Shared');

    // Seed Alice's and Bob's posts
    const alicePost = (
      await api.request('/rest/posts', {
        method: 'POST',
        headers: aliceHeaders,
        body: { category_id: sharedCat.id, title: 'Alice Shared Post' },
      })
    ).json[0];

    const bobSharedPost = (
      await api.request('/rest/posts', {
        method: 'POST',
        headers: bobHeaders,
        body: { category_id: sharedCat.id, title: 'Bob Shared Post' },
      })
    ).json[0];

    const bobPrivatePost = (
      await api.request('/rest/posts', {
        method: 'POST',
        headers: bobHeaders,
        body: { category_id: bobOnlyCat.id, title: 'Bob Only Post' },
      })
    ).json[0];

    // Seed public comments on both Alice's and Bob's posts
    await api.request('/rest/comments', {
      method: 'POST',
      headers: baseHeaders,
      body: [
        { post_id: alicePost.id, body: 'Comment on Alice' },
        { post_id: bobSharedPost.id, body: 'Comment on Bob' },
      ],
    });

    // Seed admin_notes on an admin-owned post
    const adminPost = (
      await api.request('/rest/posts', {
        method: 'POST',
        headers: adminHeaders,
        body: { category_id: sharedCat.id, title: 'Admin Post' },
      })
    ).json[0];
    await api.request('/rest/admin_notes', {
      method: 'POST',
      headers: adminHeaders,
      body: { post_id: adminPost.id, note: 'Top secret audit' },
    });

    // 1. Anonymous query on public categories embedding protected posts -> 401
    const anonEmbedRes = await api.request(
      '/rest/categories?select=name,posts(title)',
      { headers: baseHeaders },
    );
    assert.equal(anonEmbedRes.status, 401);

    // 2. Role-mismatched nested embed (authenticated user embedding admin_notes) -> 403
    const roleMismatchEmbed = await api.request(
      '/rest/categories?select=name,posts(title,admin_notes(note))',
      { headers: aliceHeaders },
    );
    assert.equal(roleMismatchEmbed.status, 403);

    // 3. 1:M embed: Alice sees only her own posts inside public categories
    const aliceO2m = await api.request(
      '/rest/categories?select=name,posts(title)&order=name.asc',
      { headers: aliceHeaders },
    );
    assert.equal(aliceO2m.status, 200);
    assert.deepEqual(aliceO2m.json, [
      { name: 'Bob Only', posts: [] },
      { name: 'Shared', posts: [{ title: 'Alice Shared Post' }] },
    ]);

    // 4. M:1 embed: Alice queries public comments embedding protected posts -> Bob's post is null
    const aliceM2o = await api.request(
      '/rest/comments?select=body,posts(title)&order=body.asc',
      { headers: aliceHeaders },
    );
    assert.equal(aliceM2o.status, 200);
    assert.deepEqual(aliceM2o.json, [
      { body: 'Comment on Alice', posts: { title: 'Alice Shared Post' } },
      { body: 'Comment on Bob', posts: null },
    ]);

    // 5. Multi-level nested embed as admin succeeds and still filters posts by admin's jwt.sub
    const adminNested = await api.request(
      '/rest/categories?select=name,posts(title,admin_notes(note))&name=eq.Shared',
      { headers: adminHeaders },
    );
    assert.equal(adminNested.status, 200);
    assert.deepEqual(adminNested.json, [
      {
        name: 'Shared',
        posts: [
          {
            title: 'Admin Post',
            admin_notes: [{ note: 'Top secret audit' }],
          },
        ],
      },
    ]);

    // 6. Stale ownership rule on embedded table fails closed (403)
    assert.equal(
      (
        await portal.request(`/portal/projects/${project.id}/schema/tables/secrets`, {
          method: 'PATCH',
          body: { dropColumns: ['owner_id'] },
        })
      ).status,
      200,
    );
    const staleEmbedRes = await api.request(
      '/rest/categories?select=name,secrets(label)',
      { headers: aliceHeaders },
    );
    assert.equal(staleEmbedRes.status, 403);
    assert.ok(bobPrivatePost.id);
  });
});



