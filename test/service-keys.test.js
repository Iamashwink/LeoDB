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
  { email = 'dev@example.com', projectName = 'Keys Project', tables = [] } = {},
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
    assert.equal(res.status, 201);
  }

  return { portal, project };
}

test('Developer can create, list, rotate, and revoke Service Keys with secret shown only once', async () => {
  await withServer(async ({ baseUrl, pool }) => {
    const { portal, project } = await setupProjectWithSchema(baseUrl, {
      email: 'owner@example.com',
    });
    const stranger = await setupProjectWithSchema(baseUrl, {
      email: 'stranger@example.com',
      projectName: 'Other Project',
    });

    // Unauthenticated and non-owner access rejected
    const unauth = createHttpClient(baseUrl);
    assert.equal((await unauth.request(`/portal/projects/${project.id}/keys`)).status, 401);
    assert.equal(
      (await stranger.portal.request(`/portal/projects/${project.id}/keys`)).status,
      404,
    );

    // Invalid inputs rejected with 400
    const emptyScopeRes = await portal.request(`/portal/projects/${project.id}/keys`, {
      method: 'POST',
      body: { name: 'empty-key', fullAccess: false, scopes: [] },
    });
    assert.equal(emptyScopeRes.status, 400);

    const badMethodRes = await portal.request(`/portal/projects/${project.id}/keys`, {
      method: 'POST',
      body: {
        name: 'bad-method',
        fullAccess: false,
        scopes: [{ table: 'posts', methods: ['TRACE'] }],
      },
    });
    assert.equal(badMethodRes.status, 400);

    // Create a scoped Service Key
    const createScopedRes = await portal.request(`/portal/projects/${project.id}/keys`, {
      method: 'POST',
      body: {
        name: 'posts-reader',
        fullAccess: false,
        scopes: [{ table: 'posts', methods: ['get', 'POST'] }],
      },
    });
    assert.equal(createScopedRes.status, 201);
    const scopedRawKey = createScopedRes.json.rawKey;
    const scopedMeta = createScopedRes.json.serviceKey;
    assert.match(scopedRawKey, /^ldb_sk_[0-9a-f]{12}_[0-9a-f]{48}$/);
    assert.equal(scopedMeta.name, 'posts-reader');
    assert.equal(scopedMeta.fullAccess, false);
    assert.deepEqual(scopedMeta.scopes, [{ table: 'posts', methods: ['GET', 'POST'] }]);
    assert.equal(scopedMeta.active, true);
    assert.equal(scopedMeta.revokedAt, null);
    assert.equal(scopedMeta.keyPrefix, scopedRawKey.split('_').slice(0, 3).join('_'));
    assert.equal(scopedMeta.keyHash, undefined);

    // Create a full-access Service Key
    const createFullRes = await portal.request(`/portal/projects/${project.id}/keys`, {
      method: 'POST',
      body: {
        name: 'full-access-worker',
        fullAccess: true,
      },
    });
    assert.equal(createFullRes.status, 201);
    const fullRawKey = createFullRes.json.rawKey;
    assert.match(fullRawKey, /^ldb_sk_[0-9a-f]{12}_[0-9a-f]{48}$/);
    assert.equal(createFullRes.json.serviceKey.fullAccess, true);
    assert.deepEqual(createFullRes.json.serviceKey.scopes, []);

    // Stored hashed in Control Plane Database (raw secret never persisted)
    const { rows: dbRows } = await pool.query(
      'SELECT key_prefix, key_hash FROM service_keys WHERE id = $1',
      [scopedMeta.id],
    );
    assert.equal(dbRows.length, 1);
    assert.notEqual(dbRows[0].key_hash, scopedRawKey);
    assert.equal(dbRows[0].key_hash.length, 64);

    // Listing Service Keys returns metadata only (no raw secrets or hashes)
    const listRes = await portal.request(`/portal/projects/${project.id}/keys`);
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json.serviceKeys.length, 2);
    for (const item of listRes.json.serviceKeys) {
      assert.equal(item.rawKey, undefined);
      assert.equal(item.keyHash, undefined);
      assert.equal(item.key_hash, undefined);
    }

    // Rotate scoped Service Key -> returns new secret once and revokes old key
    const rotateRes = await portal.request(
      `/portal/projects/${project.id}/keys/${scopedMeta.id}/rotate`,
      { method: 'POST' },
    );
    assert.equal(rotateRes.status, 200);
    assert.equal(rotateRes.json.revokedKeyId, scopedMeta.id);
    assert.notEqual(rotateRes.json.rawKey, scopedRawKey);
    assert.equal(rotateRes.json.serviceKey.name, 'posts-reader');
    assert.deepEqual(rotateRes.json.serviceKey.scopes, [
      { table: 'posts', methods: ['GET', 'POST'] },
    ]);

    // Rotating an already-revoked key fails with 409
    const rotateOldAgain = await portal.request(
      `/portal/projects/${project.id}/keys/${scopedMeta.id}/rotate`,
      { method: 'POST' },
    );
    assert.equal(rotateOldAgain.status, 409);

    // Revoke the newly rotated key
    const revokeRes = await portal.request(
      `/portal/projects/${project.id}/keys/${rotateRes.json.serviceKey.id}/revoke`,
      { method: 'POST' },
    );
    assert.equal(revokeRes.status, 200);
    assert.equal(revokeRes.json.serviceKey.active, false);
    assert.ok(revokeRes.json.serviceKey.revokedAt);
  });
});

test('Developer can rotate Project Public Key and immediately invalidate previous Public Key', async () => {
  await withServer(async ({ baseUrl }) => {
    const { portal, project } = await setupProjectWithSchema(baseUrl, {
      email: 'dev@example.com',
      tables: [
        {
          name: 'items',
          columns: [
            { name: 'id', type: 'uuid', primaryKey: true, defaultValue: 'gen_random_uuid()' },
            { name: 'title', type: 'text', nullable: false },
          ],
        },
      ],
    });

    const originalKey = project.publicKey;
    const dataClient = createHttpClient(baseUrl);

    // Original Public Key works
    const beforeRes = await dataClient.request('/rest/items', {
      headers: { 'x-api-key': originalKey },
    });
    assert.equal(beforeRes.status, 200);

    // Rotate Public Key
    const rotateRes = await portal.request(
      `/portal/projects/${project.id}/public-key/rotate`,
      { method: 'POST' },
    );
    assert.equal(rotateRes.status, 200);
    const rotatedKey = rotateRes.json.publicKey;
    assert.match(rotatedKey, /^ldb_pk_[0-9a-f]{12}_[0-9a-f]{24}$/);
    assert.notEqual(rotatedKey, originalKey);
    assert.equal(rotateRes.json.project.publicKey, rotatedKey);

    // Previous Public Key is immediately invalidated
    const oldRestRes = await dataClient.request('/rest/items', {
      headers: { 'x-api-key': originalKey },
    });
    assert.equal(oldRestRes.status, 401);

    const oldAuthRes = await dataClient.request('/auth/signup', {
      method: 'POST',
      headers: { 'x-api-key': originalKey },
      body: { email: 'user@example.com', password: 'password123' },
    });
    assert.equal(oldAuthRes.status, 401);

    // New Public Key works immediately
    const newRestRes = await dataClient.request('/rest/items', {
      headers: { 'x-api-key': rotatedKey },
    });
    assert.equal(newRestRes.status, 200);
  });
});

test('Service Keys authenticate without End User JWT, bypass row ownership within granted scopes (including embeds), and reject ungranted/revoked keys with 403', async () => {
  await withServer(async ({ baseUrl }) => {
    const { portal, project } = await setupProjectWithSchema(baseUrl, {
      email: 'dev@example.com',
      tables: [
        {
          name: 'authors',
          columns: [
            { name: 'id', type: 'uuid', primaryKey: true, defaultValue: 'gen_random_uuid()' },
            { name: 'name', type: 'text', nullable: false },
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
              name: 'author_id',
              type: 'uuid',
              nullable: false,
              references: { schema: 'public', table: 'authors', column: 'id', onDelete: 'CASCADE' },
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
            {
              name: 'user_id',
              type: 'uuid',
              nullable: false,
              references: { schema: 'auth', table: 'users', column: 'id', onDelete: 'CASCADE' },
            },
            { name: 'body', type: 'text', nullable: false },
          ],
        },
      ],
    });

    const dataClient = createHttpClient(baseUrl);

    // Sign up two End Users
    const aliceSignup = await dataClient.request('/auth/signup', {
      method: 'POST',
      headers: { 'x-api-key': project.publicKey },
      body: { email: 'alice@example.com', password: 'password123' },
    });
    assert.equal(aliceSignup.status, 201);
    const alice = aliceSignup.json.user;

    const bobSignup = await dataClient.request('/auth/signup', {
      method: 'POST',
      headers: { 'x-api-key': project.publicKey },
      body: { email: 'bob@example.com', password: 'password123' },
    });
    assert.equal(bobSignup.status, 201);
    const bob = bobSignup.json.user;

    // Protect posts & comments with strict role ('admin') and ownership rules
    for (const tableName of ['posts', 'comments']) {
      for (const method of ['GET', 'POST', 'PATCH', 'DELETE']) {
        const ruleRes = await portal.request(
          `/portal/projects/${project.id}/rules/${tableName}/${method}`,
          {
            method: 'PUT',
            body: {
              mode: 'protected',
              allowedRoles: ['admin'],
              ownershipColumn: 'user_id',
            },
          },
        );
        assert.equal(ruleRes.status, 200);
      }
    }

    // Seed an author (public table), posts, and comments using a full-access Service Key
    const fullKeyRes = await portal.request(`/portal/projects/${project.id}/keys`, {
      method: 'POST',
      body: { name: 'full-access-worker', fullAccess: true },
    });
    assert.equal(fullKeyRes.status, 201);
    const fullKey = fullKeyRes.json.rawKey;

    const authorRes = await dataClient.request('/rest/authors', {
      method: 'POST',
      headers: { 'x-api-key': fullKey },
      body: { name: 'Ada Lovelace' },
    });
    assert.equal(authorRes.status, 201);
    const authorId = authorRes.json[0].id;

    // Full-access key bypasses role ('admin') and row ownership on POST without End User JWT
    const postsInsert = await dataClient.request('/rest/posts', {
      method: 'POST',
      headers: { 'x-api-key': fullKey },
      body: [
        { user_id: alice.id, author_id: authorId, title: 'Alice Post' },
        { user_id: bob.id, author_id: authorId, title: 'Bob Post' },
      ],
    });
    assert.equal(postsInsert.status, 201);
    const [alicePost, bobPost] = postsInsert.json;

    const commentsInsert = await dataClient.request('/rest/comments', {
      method: 'POST',
      headers: { 'x-api-key': fullKey },
      body: [
        { post_id: alicePost.id, user_id: bob.id, body: 'Bob on Alice post' },
        { post_id: bobPost.id, user_id: alice.id, body: 'Alice on Bob post' },
      ],
    });
    assert.equal(commentsInsert.status, 201);

    // Wrong secret with valid prefix -> 401
    const [prefixPart] = [fullKey.split('_').slice(0, 3).join('_')];
    const tamperedKey = `${prefixPart}_${'0'.repeat(48)}`;
    const tamperedRes = await dataClient.request('/rest/posts', {
      headers: { 'x-api-key': tamperedKey },
    });
    assert.equal(tamperedRes.status, 401);

    // Scoped Service Key: posts [GET, PATCH], comments [POST] (no GET on comments, no authors)
    const scopedKeyRes = await portal.request(`/portal/projects/${project.id}/keys`, {
      method: 'POST',
      body: {
        name: 'posts-moderator',
        fullAccess: false,
        scopes: [
          { table: 'posts', methods: ['GET', 'PATCH'] },
          { table: 'comments', methods: ['POST'] },
        ],
      },
    });
    assert.equal(scopedKeyRes.status, 201);
    const scopedKey = scopedKeyRes.json.rawKey;
    const scopedKeyId = scopedKeyRes.json.serviceKey.id;

    // Granted GET on posts returns ALL End Users' posts without End User JWT
    const listPostsRes = await dataClient.request('/rest/posts?order=title.asc', {
      headers: { 'x-api-key': scopedKey },
    });
    assert.equal(listPostsRes.status, 200);
    assert.deepEqual(
      listPostsRes.json.map((r) => r.title),
      ['Alice Post', 'Bob Post'],
    );

    // Granted PATCH on posts can update any End User's row
    const patchPostRes = await dataClient.request(`/rest/posts?id=eq.${bobPost.id}`, {
      method: 'PATCH',
      headers: { 'x-api-key': scopedKey },
      body: { title: 'Bob Post Edited' },
    });
    assert.equal(patchPostRes.status, 200);
    assert.equal(patchPostRes.json[0].title, 'Bob Post Edited');

    // Ungranted HTTP methods return 403
    assert.equal(
      (
        await dataClient.request('/rest/posts', {
          method: 'POST',
          headers: { 'x-api-key': scopedKey },
          body: { user_id: alice.id, author_id: authorId, title: 'Blocked' },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await dataClient.request(`/rest/posts?id=eq.${alicePost.id}`, {
          method: 'DELETE',
          headers: { 'x-api-key': scopedKey },
        })
      ).status,
      403,
    );

    // Ungranted table (even though authors is public!) returns 403
    assert.equal(
      (
        await dataClient.request('/rest/authors', {
          headers: { 'x-api-key': scopedKey },
        })
      ).status,
      403,
    );

    // Embedding an ungranted table (authors, or comments where only POST is granted) returns 403
    assert.equal(
      (
        await dataClient.request('/rest/posts?select=id,title,authors(name)', {
          headers: { 'x-api-key': scopedKey },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await dataClient.request('/rest/posts?select=id,title,comments(body)', {
          headers: { 'x-api-key': scopedKey },
        })
      ).status,
      403,
    );

    // Scoped key cannot call /auth/* endpoints -> 403
    assert.equal(
      (
        await dataClient.request('/auth/signup', {
          method: 'POST',
          headers: { 'x-api-key': scopedKey },
          body: { email: 'charlie@example.com', password: 'password123' },
        })
      ).status,
      403,
    );

    // Full-access key embeds protected comments and bypasses row ownership across relations
    const fullEmbedRes = await dataClient.request(
      '/rest/posts?select=title,comments(body)&order=title.asc',
      { headers: { 'x-api-key': fullKey } },
    );
    assert.equal(fullEmbedRes.status, 200);
    assert.equal(fullEmbedRes.json.length, 2);
    assert.equal(fullEmbedRes.json[0].comments[0].body, 'Bob on Alice post');
    assert.equal(fullEmbedRes.json[1].comments[0].body, 'Alice on Bob post');

    // Scoped key with GET on both posts and comments succeeds across embedded relations
    const embedScopedRes = await portal.request(`/portal/projects/${project.id}/keys`, {
      method: 'POST',
      body: {
        name: 'reader-with-comments',
        fullAccess: false,
        scopes: [
          { table: 'posts', methods: ['GET'] },
          { table: 'comments', methods: ['GET'] },
        ],
      },
    });
    assert.equal(embedScopedRes.status, 201);
    const readerEmbedRes = await dataClient.request(
      '/rest/posts?select=title,comments(body)&order=title.asc',
      { headers: { 'x-api-key': embedScopedRes.json.rawKey } },
    );
    assert.equal(readerEmbedRes.status, 200);
    assert.equal(readerEmbedRes.json[0].comments.length, 1);

    // Revoking scopedKey causes subsequent requests with it to return 403
    const revokeRes = await portal.request(
      `/portal/projects/${project.id}/keys/${scopedKeyId}/revoke`,
      { method: 'POST' },
    );
    assert.equal(revokeRes.status, 200);

    const revokedRestRes = await dataClient.request('/rest/posts', {
      headers: { 'x-api-key': scopedKey },
    });
    assert.equal(revokedRestRes.status, 403);

    // Rotating an active key issues a working replacement and returns 403 for the old key
    const rotateEmbedRes = await portal.request(
      `/portal/projects/${project.id}/keys/${embedScopedRes.json.serviceKey.id}/rotate`,
      { method: 'POST' },
    );
    assert.equal(rotateEmbedRes.status, 200);
    assert.equal(
      (
        await dataClient.request('/rest/posts', {
          headers: { 'x-api-key': embedScopedRes.json.rawKey },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await dataClient.request('/rest/posts', {
          headers: { 'x-api-key': rotateEmbedRes.json.rawKey },
        })
      ).status,
      200,
    );
  });
});

