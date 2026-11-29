import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import { bootstrap } from '../backend/bootstrap.js';
import { createHttpClient } from './helpers/http-client.js';
import { createIsolatedTestDatabase } from './helpers/test-db.js';
import { createTestProvisioner } from './helpers/test-provisioner.js';

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withServer(options, fn) {
  if (typeof options === 'function') {
    fn = options;
    options = {};
  }
  const testDb = await createIsolatedTestDatabase();
  const provisioner =
    options.provisioner ??
    createTestProvisioner({
      adminDatabaseUrl: testDb.adminDatabaseUrl,
    });
  const instance = await bootstrap({
    databaseUrl: testDb.databaseUrl,
    port: 0,
    provisioner,
    ...options.bootstrapOverrides,
  });

  try {
    await fn({ ...instance, provisioner, testDb });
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

test('background idle reaper moves inactive RUNNING Projects to PAUSED, evicts connection pools, and stops containers while keeping data intact', async () => {
  await withServer(
    {
      bootstrapOverrides: {
        projectIdleTimeoutMs: 120,
        projectIdleReapIntervalMs: 30,
      },
    },
    async ({ baseUrl, pool, provisioner, testDb }) => {
      const { portal, project } = await setupDeveloperProject(baseUrl, {
        email: 'idle-reaper@example.com',
        projectName: 'Idle Pause Project',
      });

      const tableRes = await portal.request(
        `/portal/projects/${project.id}/schema/tables`,
        {
          method: 'POST',
          body: {
            name: 'notes',
            columns: [
              {
                name: 'id',
                type: 'uuid',
                primaryKey: true,
                defaultValue: 'gen_random_uuid()',
              },
              { name: 'body', type: 'text', nullable: false },
            ],
          },
        },
      );
      assert.equal(tableRes.status, 201);

      const api = createHttpClient(baseUrl);
      const insertRes = await api.request('/rest/notes', {
        method: 'POST',
        headers: { 'x-api-key': project.publicKey },
        body: { body: 'persisted across pause' },
      });
      assert.equal(insertRes.status, 201);

      const { rows: connRows } = await pool.query(
        'SELECT db_name, db_role_name FROM projects WHERE id = $1',
        [project.id],
      );
      const { db_name: dbName, db_role_name: dbRoleName } = connRows[0];

      // Confirm pool connection exists before idle pause
      const adminClient = new pg.Client({ connectionString: testDb.adminDatabaseUrl });
      await adminClient.connect();
      try {
        const beforeConn = await adminClient.query(
          `SELECT COUNT(*)::int AS cnt
           FROM pg_stat_activity
           WHERE datname = $1 AND usename = $2`,
          [dbName, dbRoleName],
        );
        assert.ok(
          beforeConn.rows[0].cnt >= 1,
          'Expected active Project Database pool connection',
        );

        // Wait past idle timeout + reaper interval
        await delay(300);

        const getRes = await portal.request(`/portal/projects/${project.id}`);
        assert.equal(getRes.status, 200);
        assert.equal(getRes.json.project.status, 'PAUSED');

        const inspected = await provisioner.inspect(project.containerId);
        assert.equal(inspected.State.Running, false);
        assert.equal(inspected.State.Status, 'exited');

        // Confirm connection pool was evicted
        const afterConn = await adminClient.query(
          `SELECT COUNT(*)::int AS cnt
           FROM pg_stat_activity
           WHERE datname = $1 AND usename = $2`,
          [dbName, dbRoleName],
        );
        assert.equal(
          afterConn.rows[0].cnt,
          0,
          'Expected Project Database pool connections evicted',
        );

        // Confirm persistent data remains intact
        const dataCheckClient = new pg.Client({
          connectionString: testDb.adminDatabaseUrl.replace(/\/[^/]+$/, `/${dbName}`),
        });
        await dataCheckClient.connect();
        try {
          const rowsRes = await dataCheckClient.query('SELECT body FROM public.notes');
          assert.deepEqual(rowsRes.rows, [{ body: 'persisted across pause' }]);
        } finally {
          await dataCheckClient.end();
        }
      } finally {
        await adminClient.end();
      }
    },
  );
});

test('PAUSED Project validates x-api-key before waking, synchronizes concurrent arrivals on a single-flight wake lock, and wakes on portal schema/SQL actions', async () => {
  await withServer(
    {
      bootstrapOverrides: {
        projectIdleTimeoutMs: 120,
        projectIdleReapIntervalMs: 30,
      },
    },
    async ({ baseUrl, pool, provisioner }) => {
      const { portal, project } = await setupDeveloperProject(baseUrl, {
        email: 'wake-test@example.com',
        projectName: 'Auto Wake Project',
      });

      const tableRes = await portal.request(
        `/portal/projects/${project.id}/schema/tables`,
        {
          method: 'POST',
          body: {
            name: 'items',
            columns: [
              {
                name: 'id',
                type: 'uuid',
                primaryKey: true,
                defaultValue: 'gen_random_uuid()',
              },
              { name: 'title', type: 'text', nullable: false },
            ],
          },
        },
      );
      assert.equal(tableRes.status, 201);

      const api = createHttpClient(baseUrl);
      const seedRes = await api.request('/rest/items', {
        method: 'POST',
        headers: { 'x-api-key': project.publicKey },
        body: { title: 'before pause' },
      });
      assert.equal(seedRes.status, 201);

      // Wait for idle auto-pause
      await delay(300);
      const pausedCheck = await portal.request(`/portal/projects/${project.id}`);
      assert.equal(pausedCheck.json.project.status, 'PAUSED');
      const pausedActivityAt = new Date(pausedCheck.json.project.lastActivityAt).getTime();
      assert.equal(provisioner.getStartCount(project.containerId), 0);

      // Invalid x-api-key must return 401 WITHOUT waking the container
      const badKeyRest = await api.request('/rest/items', {
        headers: { 'x-api-key': `${project.publicKey.slice(0, -4)}dead` },
      });
      assert.equal(badKeyRest.status, 401);
      const badKeyAuth = await api.request('/auth/login', {
        method: 'POST',
        headers: { 'x-api-key': 'ldb_pk_nonexistent_0000' },
        body: { email: 'user@example.com', password: 'password123' },
      });
      assert.equal(badKeyAuth.status, 401);
      assert.equal(provisioner.getStartCount(project.containerId), 0);
      assert.equal(
        (await portal.request(`/portal/projects/${project.id}`)).json.project.status,
        'PAUSED',
      );

      // Concurrent valid requests synchronize on a single-flight wake lock
      provisioner.setStartDelay(80);
      const [r1, r2, r3, authRes] = await Promise.all([
        api.request('/rest/items', {
          headers: { 'x-api-key': project.publicKey },
        }),
        api.request('/rest/items', {
          method: 'POST',
          headers: { 'x-api-key': project.publicKey },
          body: { title: 'after wake' },
        }),
        api.request('/rest/items', {
          headers: { 'x-api-key': project.publicKey },
        }),
        api.request('/auth/signup', {
          method: 'POST',
          headers: { 'x-api-key': project.publicKey },
          body: { email: 'waker@example.com', password: 'password123' },
        }),
      ]);
      provisioner.setStartDelay(0);

      assert.equal(r1.status, 200);
      assert.equal(r2.status, 201);
      assert.equal(r3.status, 200);
      assert.equal(authRes.status, 201);
      assert.equal(
        provisioner.getStartCount(project.containerId),
        1,
        'Expected single-flight wake to call provisioner.start exactly once',
      );

      const awakeCheck = await portal.request(`/portal/projects/${project.id}`);
      assert.equal(awakeCheck.json.project.status, 'RUNNING');
      assert.ok(
        new Date(awakeCheck.json.project.lastActivityAt).getTime() > pausedActivityAt,
        'Expected wake to advance lastActivityAt',
      );

      // Let it auto-pause again, then wake via Portal SQL Editor
      await delay(300);
      assert.equal(
        (await portal.request(`/portal/projects/${project.id}`)).json.project.status,
        'PAUSED',
      );

      const sqlRes = await portal.request(`/portal/projects/${project.id}/sql`, {
        method: 'POST',
        body: { sql: 'SELECT COUNT(*)::int AS total FROM public.items' },
      });
      assert.equal(sqlRes.status, 200);
      assert.equal(sqlRes.json.rows[0].total, 2);
      assert.equal(provisioner.getStartCount(project.containerId), 2);
      assert.equal(
        (await portal.request(`/portal/projects/${project.id}`)).json.project.status,
        'RUNNING',
      );

      // Let it auto-pause once more, then wake via Portal Schema Builder
      await delay(300);
      assert.equal(
        (await portal.request(`/portal/projects/${project.id}`)).json.project.status,
        'PAUSED',
      );
      const schemaRes = await portal.request(`/portal/projects/${project.id}/schema`);
      assert.equal(schemaRes.status, 200);
      assert.equal(schemaRes.json.schema.tables.length, 1);
      assert.equal(provisioner.getStartCount(project.containerId), 3);

      // Check Control Plane Database last_activity_at was updated
      const { rows } = await pool.query(
        'SELECT status, last_activity_at FROM projects WHERE id = $1',
        [project.id],
      );
      assert.equal(rows[0].status, 'RUNNING');
      assert.ok(rows[0].last_activity_at);

      // Concurrent stop during wake must still serialize and stop the Project
      await delay(300);
      assert.equal(
        (await portal.request(`/portal/projects/${project.id}`)).json.project.status,
        'PAUSED',
      );
      provisioner.setStartDelay(120);
      const wakePromise = api.request('/rest/items', {
        headers: { 'x-api-key': project.publicKey },
      });
      await delay(15);
      const stopPromise = portal.request(`/portal/projects/${project.id}/stop`, {
        method: 'POST',
      });
      const [wakeDuringStopRes, stopDuringWakeRes] = await Promise.all([
        wakePromise,
        stopPromise,
      ]);
      provisioner.setStartDelay(0);
      assert.equal(wakeDuringStopRes.status, 200);
      assert.equal(stopDuringWakeRes.status, 200);
      assert.equal(stopDuringWakeRes.json.project.status, 'STOPPED');
      assert.equal((await provisioner.inspect(project.containerId)).State.Running, false);
    },
  );
});

test('Developer can manually stop (503, no auto-wake), start, and delete a Project with optional volume removal', async () => {
  await withServer(async ({ baseUrl, pool, provisioner, testDb }) => {
    const owner = await setupDeveloperProject(baseUrl, {
      email: 'manual-ops@example.com',
      projectName: 'Manual Ops Project',
    });
    const stranger = await setupDeveloperProject(baseUrl, {
      email: 'manual-stranger@example.com',
      projectName: 'Stranger Project',
    });
    const anon = createHttpClient(baseUrl);

    const { project, portal } = owner;

    // Auth & ownership guards on stop/start/delete
    assert.equal(
      (await anon.request(`/portal/projects/${project.id}/stop`, { method: 'POST' })).status,
      401,
    );
    assert.equal(
      (
        await stranger.portal.request(`/portal/projects/${project.id}/stop`, {
          method: 'POST',
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await stranger.portal.request(`/portal/projects/${project.id}/start`, {
          method: 'POST',
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await stranger.portal.request(`/portal/projects/${project.id}`, {
          method: 'DELETE',
        })
      ).status,
      404,
    );

    // Create a table, row, and service key to verify both Public and Service keys are blocked on STOPPED
    const tableRes = await portal.request(
      `/portal/projects/${project.id}/schema/tables`,
      {
        method: 'POST',
        body: {
          name: 'orders',
          columns: [
            {
              name: 'id',
              type: 'uuid',
              primaryKey: true,
              defaultValue: 'gen_random_uuid()',
            },
            { name: 'label', type: 'text', nullable: false },
          ],
        },
      },
    );
    assert.equal(tableRes.status, 201);

    const skRes = await portal.request(`/portal/projects/${project.id}/keys`, {
      method: 'POST',
      body: { name: 'Worker', fullAccess: true },
    });
    assert.equal(skRes.status, 201);
    const serviceKey = skRes.json.rawKey;

    const api = createHttpClient(baseUrl);
    assert.equal(
      (
        await api.request('/rest/orders', {
          method: 'POST',
          headers: { 'x-api-key': project.publicKey },
          body: { label: 'order-1' },
        })
      ).status,
      201,
    );

    // Manual Stop
    const stopRes = await portal.request(`/portal/projects/${project.id}/stop`, {
      method: 'POST',
    });
    assert.equal(stopRes.status, 200);
    assert.equal(stopRes.json.project.status, 'STOPPED');
    assert.equal((await provisioner.inspect(project.containerId)).State.Running, false);

    // Confirm pool evicted on stop
    const { rows: connRows } = await pool.query(
      'SELECT db_name, db_role_name FROM projects WHERE id = $1',
      [project.id],
    );
    const { db_name: dbName, db_role_name: dbRoleName } = connRows[0];
    const adminClient = new pg.Client({ connectionString: testDb.adminDatabaseUrl });
    await adminClient.connect();
    try {
      const connCount = await adminClient.query(
        `SELECT COUNT(*)::int AS cnt
         FROM pg_stat_activity
         WHERE datname = $1 AND usename = $2`,
        [dbName, dbRoleName],
      );
      assert.equal(connCount.rows[0].cnt, 0);
    } finally {
      await adminClient.end();
    }

    const startCountBeforeStoppedRequests = provisioner.getStartCount(project.containerId);

    // STOPPED rejects all data-plane and schema/SQL requests with 503 and never auto-wakes
    assert.equal(
      (
        await api.request('/rest/orders', {
          headers: { 'x-api-key': project.publicKey },
        })
      ).status,
      503,
    );
    assert.equal(
      (
        await api.request('/rest/orders', {
          headers: { 'x-api-key': serviceKey },
        })
      ).status,
      503,
    );
    assert.equal(
      (
        await api.request('/auth/signup', {
          method: 'POST',
          headers: { 'x-api-key': project.publicKey },
          body: { email: 'blocked@example.com', password: 'password123' },
        })
      ).status,
      503,
    );
    assert.equal(
      (await portal.request(`/portal/projects/${project.id}/schema`)).status,
      503,
    );
    assert.equal(
      (
        await portal.request(`/portal/projects/${project.id}/sql`, {
          method: 'POST',
          body: { sql: 'SELECT 1' },
        })
      ).status,
      503,
    );
    assert.equal(
      provisioner.getStartCount(project.containerId),
      startCountBeforeStoppedRequests,
      'STOPPED Project must never auto-wake',
    );

    // Manual Start restores RUNNING and serves requests again
    const startRes = await portal.request(`/portal/projects/${project.id}/start`, {
      method: 'POST',
    });
    assert.equal(startRes.status, 200);
    assert.equal(startRes.json.project.status, 'RUNNING');
    assert.equal((await provisioner.inspect(project.containerId)).State.Running, true);

    const afterStartRest = await api.request('/rest/orders', {
      headers: { 'x-api-key': project.publicKey },
    });
    assert.equal(afterStartRest.status, 200);
    assert.equal(afterStartRest.json.length, 1);
    assert.equal(afterStartRest.json[0].label, 'order-1');

    // Delete keeping persistent volume (default)
    const delKeepRes = await portal.request(`/portal/projects/${project.id}`, {
      method: 'DELETE',
    });
    assert.equal(delKeepRes.status, 200);
    assert.equal(delKeepRes.json.deleted, true);
    assert.equal(delKeepRes.json.volumeDeleted, false);
    assert.equal(await provisioner.inspect(project.containerId), null);
    assert.equal(provisioner.hasVolume(project.volumeName), true);
    assert.equal((await portal.request(`/portal/projects/${project.id}`)).status, 404);

    // Create another Project and delete WITH volume removal
    const secondCreate = await portal.request('/portal/projects', {
      method: 'POST',
      body: { name: 'Disposable Project' },
    });
    assert.equal(secondCreate.status, 201);
    const secondProject = secondCreate.json.project;

    const delPurgeRes = await portal.request(
      `/portal/projects/${secondProject.id}?deleteVolume=true`,
      { method: 'DELETE' },
    );
    assert.equal(delPurgeRes.status, 200);
    assert.equal(delPurgeRes.json.deleted, true);
    assert.equal(delPurgeRes.json.volumeDeleted, true);
    assert.equal(await provisioner.inspect(secondProject.containerId), null);
    assert.equal(provisioner.hasVolume(secondProject.volumeName), false);
    assert.equal(
      (await portal.request(`/portal/projects/${secondProject.id}`)).status,
      404,
    );
  });
});

test('exposes live container and database health status in the portal', async () => {
  await withServer(async ({ baseUrl, provisioner }) => {
    const owner = await setupDeveloperProject(baseUrl, {
      email: 'health-owner@example.com',
      projectName: 'Health Project',
    });
    const stranger = await setupDeveloperProject(baseUrl, {
      email: 'health-stranger@example.com',
      projectName: 'Other Health Project',
    });
    const anon = createHttpClient(baseUrl);
    const { portal, project } = owner;

    assert.equal(
      (await anon.request(`/portal/projects/${project.id}/health`)).status,
      401,
    );
    assert.equal(
      (await stranger.portal.request(`/portal/projects/${project.id}/health`)).status,
      404,
    );

    const runningHealth = await portal.request(`/portal/projects/${project.id}/health`);
    assert.equal(runningHealth.status, 200);
    assert.equal(runningHealth.json.health.projectId, project.id);
    assert.equal(runningHealth.json.health.projectStatus, 'RUNNING');
    assert.equal(runningHealth.json.health.running, true);
    assert.equal(runningHealth.json.health.containerStatus, 'running');
    assert.equal(runningHealth.json.health.databaseReachable, true);
    assert.equal(typeof runningHealth.json.health.latencyMs, 'number');
    assert.equal(runningHealth.json.health.error, null);

    // Stop and verify health reflects offline container
    await portal.request(`/portal/projects/${project.id}/stop`, { method: 'POST' });
    const stoppedHealth = await portal.request(`/portal/projects/${project.id}/health`);
    assert.equal(stoppedHealth.status, 200);
    assert.equal(stoppedHealth.json.health.projectStatus, 'STOPPED');
    assert.equal(stoppedHealth.json.health.running, false);
    assert.equal(stoppedHealth.json.health.containerStatus, 'exited');
    assert.equal(stoppedHealth.json.health.databaseReachable, false);

    // Start, then simulate unexpected container crash
    await portal.request(`/portal/projects/${project.id}/start`, { method: 'POST' });
    provisioner.simulateContainerExit(project.containerId, { exitCode: 137 });
    const crashedHealth = await portal.request(`/portal/projects/${project.id}/health`);
    assert.equal(crashedHealth.status, 200);
    assert.equal(crashedHealth.json.health.projectStatus, 'ERROR');
    assert.equal(crashedHealth.json.project?.status, 'ERROR');
    assert.equal(crashedHealth.json.health.running, false);
    assert.equal(crashedHealth.json.health.containerStatus, 'exited');
    assert.equal(crashedHealth.json.health.databaseReachable, false);
    assert.ok(crashedHealth.json.health.error);
    assert.equal(
      (await portal.request(`/portal/projects/${project.id}`)).json.project.status,
      'ERROR',
    );

    // Start again, then simulate clean external stop (e.g. Docker Desktop stop -> exitCode 0)
    await portal.request(`/portal/projects/${project.id}/start`, { method: 'POST' });
    provisioner.simulateContainerExit(project.containerId, { exitCode: 0 });

    const listAfterExternalStop = await portal.request('/portal/projects');
    assert.equal(listAfterExternalStop.status, 200);
    assert.equal(listAfterExternalStop.json.projects[0].status, 'PAUSED');

    const healthAfterExternalStop = await portal.request(
      `/portal/projects/${project.id}/health`,
    );
    assert.equal(healthAfterExternalStop.status, 200);
    assert.equal(healthAfterExternalStop.json.health.projectStatus, 'PAUSED');
    assert.equal(healthAfterExternalStop.json.project?.status, 'PAUSED');
    assert.equal(healthAfterExternalStop.json.health.running, false);
  });
});

test('reconciles Project Database container states via leodb.project_id labels on platform startup', async () => {
  const testDb = await createIsolatedTestDatabase();
  const provisioner = createTestProvisioner({
    adminDatabaseUrl: testDb.adminDatabaseUrl,
  });

  let instance1 = await bootstrap({
    databaseUrl: testDb.databaseUrl,
    port: 0,
    provisioner,
    projectIdleReapIntervalMs: 0,
  });

  let portal;
  let projStopped;
  let projPaused;
  let projCleanExit;
  let projCrashed;
  let projMissing;
  let projHealthy;

  try {
    portal = createHttpClient(instance1.baseUrl);
    const reg = await portal.request('/portal/auth/register', {
      method: 'POST',
      body: {
        name: 'Reconcile Dev',
        email: 'reconcile@example.com',
        password: 'super-secret-password',
      },
    });
    assert.equal(reg.status, 201);

    const createOne = async (name) => {
      const res = await portal.request('/portal/projects', {
        method: 'POST',
        body: { name },
      });
      assert.equal(res.status, 201);
      return res.json.project;
    };

    projStopped = await createOne('Stopped Drift');
    projPaused = await createOne('Paused Drift');
    projCleanExit = await createOne('Clean Exit');
    projCrashed = await createOne('Crashed Container');
    projMissing = await createOne('Missing Container');
    projHealthy = await createOne('Healthy Running');

    await portal.request(`/portal/projects/${projStopped.id}/stop`, { method: 'POST' });
    await instance1.pool.query(
      "UPDATE projects SET status = 'PAUSED' WHERE id = $1",
      [projPaused.id],
    );
    await provisioner.stop(projPaused.containerId);

    // Close instance1 before simulating host/container state drift
    await instance1.close();
    instance1 = null;

    // Simulate drifts while platform was offline:
    provisioner.simulateContainerStart(projStopped.containerId); // should be stopped by reconciliation
    provisioner.simulateContainerStart(projPaused.containerId); // should be stopped by reconciliation
    provisioner.simulateContainerExit(projCleanExit.containerId, { exitCode: 0 }); // -> PAUSED
    provisioner.simulateContainerExit(projCrashed.containerId, { exitCode: 137 }); // -> ERROR
    provisioner.simulateContainerRemove(projMissing.containerId); // -> ERROR

    // Boot instance2 against same DB and provisioner
    const instance2 = await bootstrap({
      databaseUrl: testDb.databaseUrl,
      port: 0,
      provisioner,
      projectIdleReapIntervalMs: 0,
    });

    try {
      const portal2 = createHttpClient(instance2.baseUrl);
      const loginRes = await portal2.request('/portal/auth/login', {
        method: 'POST',
        body: {
          email: 'reconcile@example.com',
          password: 'super-secret-password',
        },
      });
      assert.equal(loginRes.status, 200);

      const fetchStatus = async (id) =>
        (await portal2.request(`/portal/projects/${id}`)).json.project;

      const stoppedAfter = await fetchStatus(projStopped.id);
      assert.equal(stoppedAfter.status, 'STOPPED');
      assert.equal((await provisioner.inspect(projStopped.containerId)).State.Running, false);

      const pausedAfter = await fetchStatus(projPaused.id);
      assert.equal(pausedAfter.status, 'PAUSED');
      assert.equal((await provisioner.inspect(projPaused.containerId)).State.Running, false);

      const cleanExitAfter = await fetchStatus(projCleanExit.id);
      assert.equal(cleanExitAfter.status, 'PAUSED');

      const crashedAfter = await fetchStatus(projCrashed.id);
      assert.equal(crashedAfter.status, 'ERROR');
      assert.match(crashedAfter.errorMessage || '', /137|exited/i);

      const missingAfter = await fetchStatus(projMissing.id);
      assert.equal(missingAfter.status, 'ERROR');
      assert.match(missingAfter.errorMessage || '', /missing/i);

      const healthyAfter = await fetchStatus(projHealthy.id);
      assert.equal(healthyAfter.status, 'RUNNING');
    } finally {
      await instance2.close();
    }
  } finally {
    await instance1?.close().catch(() => {});
    await provisioner.cleanup();
    await testDb.drop();
  }
});



