import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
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

async function registerAndLogin(baseUrl, { name, email, password = 'super-secret-password' }) {
  const client = createHttpClient(baseUrl);
  const res = await client.request('/portal/auth/register', {
    method: 'POST',
    body: { name, email, password },
  });
  assert.equal(res.status, 201);
  return { client, developer: res.json.developer };
}

test('rejects unauthenticated requests to /portal/projects with 401', async () => {
  await withServer(async ({ baseUrl }) => {
    const client = createHttpClient(baseUrl);

    const listRes = await client.request('/portal/projects');
    assert.equal(listRes.status, 401);

    const createRes = await client.request('/portal/projects', {
      method: 'POST',
      body: { name: 'My App' },
    });
    assert.equal(createRes.status, 401);
  });
});

test('Developer creates a Project, receives RUNNING status and Public Key, and sees only their own Projects', async () => {
  await withServer(async ({ baseUrl, pool }) => {
    const alice = await registerAndLogin(baseUrl, {
      name: 'Alice',
      email: 'alice@example.com',
    });
    const bob = await registerAndLogin(baseUrl, {
      name: 'Bob',
      email: 'bob@example.com',
    });

    const badRes = await alice.client.request('/portal/projects', {
      method: 'POST',
      body: { name: '   ' },
    });
    assert.equal(badRes.status, 400);

    const createRes = await alice.client.request('/portal/projects', {
      method: 'POST',
      body: { name: 'Alice Storefront' },
    });
    assert.equal(createRes.status, 201);

    const project = createRes.json?.project;
    assert.ok(project?.id);
    assert.equal(project.name, 'Alice Storefront');
    assert.equal(project.developerId, alice.developer.id);
    assert.equal(project.status, 'RUNNING');
    assert.ok(project.containerId);
    assert.ok(project.containerName);
    assert.ok(project.volumeName);
    assert.ok(project.networkName);
    assert.ok(project.dbRoleName);
    assert.match(project.publicKey, /^ldb_pk_[0-9a-f]+_[0-9a-f]+$/);
    assert.equal(project.dbAdminPassword, undefined);
    assert.equal(project.dbRolePassword, undefined);
    assert.equal(project.db_admin_password, undefined);
    assert.equal(project.db_role_password, undefined);

    const { rows: dbRows } = await pool.query(
      'SELECT status, container_id, volume_name, network_name FROM projects WHERE id = $1',
      [project.id],
    );
    assert.equal(dbRows.length, 1);
    assert.equal(dbRows[0].status, 'RUNNING');
    assert.equal(dbRows[0].container_id, project.containerId);

    const aliceList = await alice.client.request('/portal/projects');
    assert.equal(aliceList.status, 200);
    assert.equal(aliceList.json.projects.length, 1);
    assert.equal(aliceList.json.projects[0].id, project.id);
    assert.equal(aliceList.json.projects[0].publicKey, project.publicKey);

    const aliceGet = await alice.client.request(`/portal/projects/${project.id}`);
    assert.equal(aliceGet.status, 200);
    assert.equal(aliceGet.json.project.id, project.id);

    const bobList = await bob.client.request('/portal/projects');
    assert.equal(bobList.status, 200);
    assert.deepEqual(bobList.json.projects, []);

    const bobGet = await bob.client.request(`/portal/projects/${project.id}`);
    assert.equal(bobGet.status, 404);
  });
});

test('transitions Project status to ERROR without issuing a Public Key when provisioning fails', async () => {
  await withServer(async ({ baseUrl, provisioner }) => {
    const alice = await registerAndLogin(baseUrl, {
      name: 'Alice',
      email: 'alice@example.com',
    });

    provisioner.failNextProvision('Docker daemon unavailable');

    const failRes = await alice.client.request('/portal/projects', {
      method: 'POST',
      body: { name: 'Broken App' },
    });
    assert.equal(failRes.status, 502);
    assert.equal(failRes.json?.project?.status, 'ERROR');
    assert.match(failRes.json.project.errorMessage || '', /Docker daemon unavailable/);
    assert.equal(failRes.json.project.publicKey, null);

    const listRes = await alice.client.request('/portal/projects');
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json.projects.length, 1);
    assert.equal(listRes.json.projects[0].status, 'ERROR');
    assert.equal(listRes.json.projects[0].publicKey, null);
  });
});

test('provisions reserved auth schema and scoped non-superuser role owning public with FK-only access to auth.users(id)', async () => {
  await withServer(async ({ baseUrl, pool }) => {
    const alice = await registerAndLogin(baseUrl, {
      name: 'Alice',
      email: 'alice@example.com',
    });

    const createRes = await alice.client.request('/portal/projects', {
      method: 'POST',
      body: { name: 'Schema Guard App' },
    });
    assert.equal(createRes.status, 201);
    const projectId = createRes.json.project.id;

    const { rows } = await pool.query(
      `SELECT db_host, db_port, db_name, db_admin_user, db_admin_password, db_role_name, db_role_password
       FROM projects
       WHERE id = $1`,
      [projectId],
    );
    const conn = rows[0];

    const adminClient = new pg.Client({
      host: conn.db_host,
      port: conn.db_port,
      database: conn.db_name,
      user: conn.db_admin_user,
      password: conn.db_admin_password,
    });
    await adminClient.connect();
    try {
      const tablesRes = await adminClient.query(
        `SELECT table_name
         FROM information_schema.tables
         WHERE table_schema = 'auth'
         ORDER BY table_name`,
      );
      assert.deepEqual(
        tablesRes.rows.map((r) => r.table_name),
        ['refresh_tokens', 'roles', 'users'],
      );

      const rolesRes = await adminClient.query(
        'SELECT name FROM auth.roles ORDER BY name',
      );
      assert.deepEqual(
        rolesRes.rows.map((r) => r.name),
        ['admin', 'authenticated'],
      );
    } finally {
      await adminClient.end();
    }

    const roleClient = new pg.Client({
      host: conn.db_host,
      port: conn.db_port,
      database: conn.db_name,
      user: conn.db_role_name,
      password: conn.db_role_password,
    });
    await roleClient.connect();
    try {
      const superRes = await roleClient.query(
        'SELECT rolsuper FROM pg_roles WHERE rolname = current_user',
      );
      assert.equal(superRes.rows[0].rolsuper, false);

      const ownerRes = await roleClient.query(
        `SELECT pg_get_userbyid(nspowner) AS owner
         FROM pg_namespace
         WHERE nspname = 'public'`,
      );
      assert.equal(ownerRes.rows[0].owner, conn.db_role_name);

      await roleClient.query(`
        CREATE TABLE public.posts (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id UUID NOT NULL REFERENCES auth.users(id),
          title TEXT NOT NULL
        );
        ALTER TABLE public.posts ADD COLUMN body TEXT;
        DROP TABLE public.posts;
      `);

      await assert.rejects(
        () => roleClient.query('ALTER TABLE auth.users ADD COLUMN hacked TEXT'),
        { code: '42501' },
      );
      await assert.rejects(
        () => roleClient.query('DROP TABLE auth.users'),
        { code: '42501' },
      );
      await assert.rejects(
        () => roleClient.query('DROP SCHEMA auth CASCADE'),
        { code: '42501' },
      );
      await assert.rejects(
        () => roleClient.query('CREATE TABLE auth.rogue (id INT)'),
        { code: '42501' },
      );
      await assert.rejects(
        () => roleClient.query('SELECT id FROM auth.users'),
        { code: '42501' },
      );
    } finally {
      await roleClient.end();
    }
  });
});
