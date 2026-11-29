import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { bootstrap } from '../backend/bootstrap.js';
import { createDockerProvisioner } from '../backend/provisioner/docker.js';
import { createHttpClient } from './helpers/http-client.js';
import { createIsolatedTestDatabase } from './helpers/test-db.js';

test('Docker Engine smoke test: provisions real 1:1 Project Database container, volume, internal network, auth schema, and scoped role', async () => {
  const testDb = await createIsolatedTestDatabase();
  const smokeNetwork = `leodb-smoke-${crypto.randomBytes(4).toString('hex')}`;
  const dockerProvisioner = createDockerProvisioner({
    networkName: smokeNetwork,
  });

  let instance = await bootstrap({
    databaseUrl: testDb.databaseUrl,
    port: 0,
    dockerNetworkName: smokeNetwork,
    projectIdleTimeoutMs: 1200,
    projectIdleReapIntervalMs: 150,
  });

  let instance2 = null;
  let createdProject = null;

  try {
    const client = createHttpClient(instance.baseUrl);
    const regRes = await client.request('/portal/auth/register', {
      method: 'POST',
      body: {
        name: 'Smoke Tester',
        email: 'smoke@example.com',
        password: 'smoke-test-password',
      },
    });
    assert.equal(regRes.status, 201);

    const createRes = await client.request('/portal/projects', {
      method: 'POST',
      body: { name: 'Docker Smoke App' },
    });
    assert.equal(createRes.status, 201);

    createdProject = createRes.json.project;
    assert.equal(createdProject.status, 'RUNNING');
    assert.ok(createdProject.containerId);
    assert.match(createdProject.publicKey, /^ldb_pk_/);

    const inspected = await dockerProvisioner.inspect(createdProject.containerId);
    assert.ok(inspected, 'Expected real container to exist in Docker Engine');
    assert.equal(inspected.State.Running, true);
    assert.equal(inspected.Config.Labels['leodb.project_id'], createdProject.id);

    const portBindings = inspected.HostConfig?.PortBindings || {};
    assert.deepEqual(portBindings, {}, 'Expected no public host ports bound by default');
    const publishedPorts = inspected.NetworkSettings?.Ports?.['5432/tcp'] ?? null;
    assert.equal(publishedPorts, null, 'Expected 5432/tcp not published on host');

    const volumeMount = (inspected.Mounts || []).find(
      (m) => m.Type === 'volume' && m.Name === createdProject.volumeName,
    );
    assert.ok(volumeMount, 'Expected persistent Docker volume attached');
    assert.equal(volumeMount.Destination, '/var/lib/postgresql/data');

    assert.ok(
      inspected.NetworkSettings?.Networks?.[smokeNetwork],
      'Expected container attached to internal Docker network',
    );

    const networkInfo = await dockerProvisioner.inspectNetwork(smokeNetwork);
    assert.equal(networkInfo?.Internal, true, 'Expected Docker network to be internal-only');

    const { rows } = await instance.pool.query(
      `SELECT db_name, db_admin_user, db_role_name, db_role_password
       FROM projects WHERE id = $1`,
      [createdProject.id],
    );
    const conn = rows[0];

    const tablesExec = await dockerProvisioner.exec(createdProject.containerId, [
      'psql',
      '-tAc',
      "SELECT table_name FROM information_schema.tables WHERE table_schema='auth' ORDER BY table_name",
      '-U',
      conn.db_admin_user,
      '-d',
      conn.db_name,
    ]);
    assert.equal(tablesExec.exitCode, 0, tablesExec.stderr);
    assert.deepEqual(
      tablesExec.stdout.trim().split(/\s+/).filter(Boolean),
      ['refresh_tokens', 'roles', 'users'],
    );

    const roleCheckExec = await dockerProvisioner.exec(createdProject.containerId, [
      'env',
      `PGPASSWORD=${conn.db_role_password}`,
      'psql',
      '-h',
      '127.0.0.1',
      '-v',
      'ON_ERROR_STOP=1',
      '-U',
      conn.db_role_name,
      '-d',
      conn.db_name,
      '-c',
      'CREATE TABLE public.smoke_items (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID NOT NULL REFERENCES auth.users(id)); DROP TABLE public.smoke_items;',
    ]);
    assert.equal(roleCheckExec.exitCode, 0, roleCheckExec.stderr);

    const denyAuthDropExec = await dockerProvisioner.exec(createdProject.containerId, [
      'env',
      `PGPASSWORD=${conn.db_role_password}`,
      'psql',
      '-h',
      '127.0.0.1',
      '-v',
      'ON_ERROR_STOP=1',
      '-U',
      conn.db_role_name,
      '-d',
      conn.db_name,
      '-c',
      'DROP SCHEMA auth CASCADE;',
    ]);
    assert.notEqual(denyAuthDropExec.exitCode, 0);

    // Parameterized queries & transactions work against internal-only Docker Project Database via exec TCP tunnel
    const tableRes = await client.request(
      `/portal/projects/${createdProject.id}/schema/tables`,
      {
        method: 'POST',
        body: {
          name: 'tasks',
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
      },
    );
    assert.equal(tableRes.status, 201);

    for (const method of ['GET', 'POST']) {
      const ruleRes = await client.request(
        `/portal/projects/${createdProject.id}/rules/tasks/${method}`,
        {
          method: 'PUT',
          body: { mode: 'protected', ownershipColumn: 'user_id' },
        },
      );
      assert.equal(ruleRes.status, 200);
    }

    const api = createHttpClient(instance.baseUrl);
    const signupRes = await api.request('/auth/signup', {
      method: 'POST',
      headers: { 'x-api-key': createdProject.publicKey },
      body: { email: 'docker-user@example.com', password: 'docker-password-123' },
    });
    assert.equal(signupRes.status, 201);

    const restHeaders = {
      'x-api-key': createdProject.publicKey,
      authorization: `Bearer ${signupRes.json.accessToken}`,
    };
    const insertRes = await api.request('/rest/tasks', {
      method: 'POST',
      headers: restHeaders,
      body: { title: 'Tunnel Verified' },
    });
    assert.equal(insertRes.status, 201);
    assert.equal(insertRes.json[0].user_id, signupRes.json.user.id);

    const selectRes = await api.request('/rest/tasks?select=title,user_id', {
      headers: restHeaders,
    });
    assert.equal(selectRes.status, 200);
    assert.deepEqual(selectRes.json, [
      { title: 'Tunnel Verified', user_id: signupRes.json.user.id },
    ]);

    // Health monitoring on live Docker container
    const healthRes = await client.request(`/portal/projects/${createdProject.id}/health`);
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.json.health.running, true);
    assert.equal(healthRes.json.health.databaseReachable, true);

    // Wait for real idle auto-pause -> container stops while volume & data stay intact
    let pausedProject = null;
    for (let attempt = 0; attempt < 25; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 150));
      const checkRes = await client.request(`/portal/projects/${createdProject.id}`);
      if (checkRes.json?.project?.status === 'PAUSED') {
        pausedProject = checkRes.json.project;
        break;
      }
    }
    assert.ok(pausedProject, 'Expected real Docker Project to auto-pause');
    const pausedInspect = await dockerProvisioner.inspect(createdProject.containerId);
    assert.equal(pausedInspect.State.Running, false);

    // Invalid x-api-key must return 401 without starting the Docker container
    const badWakeRes = await api.request('/rest/tasks', {
      headers: { 'x-api-key': `${createdProject.publicKey.slice(0, -4)}0000` },
    });
    assert.equal(badWakeRes.status, 401);
    assert.equal((await dockerProvisioner.inspect(createdProject.containerId)).State.Running, false);

    // Valid request auto-wakes real Docker container and returns persisted data
    const wakeSelectRes = await api.request('/rest/tasks?select=title', {
      headers: restHeaders,
    });
    assert.equal(wakeSelectRes.status, 200);
    assert.deepEqual(wakeSelectRes.json, [{ title: 'Tunnel Verified' }]);
    assert.equal((await dockerProvisioner.inspect(createdProject.containerId)).State.Running, true);

    // Manual Stop -> 503 and stays offline
    const stopRes = await client.request(`/portal/projects/${createdProject.id}/stop`, {
      method: 'POST',
    });
    assert.equal(stopRes.status, 200);
    assert.equal(stopRes.json.project.status, 'STOPPED');
    assert.equal((await dockerProvisioner.inspect(createdProject.containerId)).State.Running, false);
    assert.equal(
      (await api.request('/rest/tasks', { headers: restHeaders })).status,
      503,
    );
    assert.equal((await dockerProvisioner.inspect(createdProject.containerId)).State.Running, false);

    // Startup label reconciliation against real Docker Engine
    await instance.close();
    instance = null;
    await dockerProvisioner.start(createdProject.containerId);
    assert.equal((await dockerProvisioner.inspect(createdProject.containerId)).State.Running, true);

    instance2 = await bootstrap({
      databaseUrl: testDb.databaseUrl,
      port: 0,
      dockerNetworkName: smokeNetwork,
      projectIdleReapIntervalMs: 0,
    });
    assert.equal(
      (await dockerProvisioner.inspect(createdProject.containerId)).State.Running,
      false,
      'Expected startup reconciliation via leodb.project_id to enforce STOPPED container state',
    );

    const client2 = createHttpClient(instance2.baseUrl);
    await client2.request('/portal/auth/login', {
      method: 'POST',
      body: { email: 'smoke@example.com', password: 'smoke-test-password' },
    });

    // Delete with volume removal
    assert.ok(
      await dockerProvisioner.inspectVolume(createdProject.volumeName),
      'Expected persistent Docker volume to exist before deletion',
    );
    const delRes = await client2.request(
      `/portal/projects/${createdProject.id}?deleteVolume=true`,
      { method: 'DELETE' },
    );
    assert.equal(delRes.status, 200);
    assert.equal(delRes.json.deleted, true);
    assert.equal(delRes.json.volumeDeleted, true);
    assert.equal(await dockerProvisioner.inspect(createdProject.containerId), null);
    assert.equal(
      await dockerProvisioner.inspectVolume(createdProject.volumeName),
      null,
      'Expected persistent Docker volume to be removed when deleteVolume=true',
    );
  } finally {
    if (createdProject?.containerId) {
      await dockerProvisioner.remove(createdProject.containerId, {
        removeVolume: true,
        volumeName: createdProject.volumeName,
      }).catch(() => {});
    }
    await dockerProvisioner.removeNetwork(smokeNetwork).catch(() => {});
    await instance?.close().catch(() => {});
    await instance2?.close().catch(() => {});
    await testDb.drop();
  }
});
