import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { createDockerProvisioner } from '../backend/provisioner/docker.js';
import { createHttpClient } from './helpers/http-client.js';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(import.meta.dirname, '..');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function runCompose(composeProject, envOverrides, args) {
  return execFileAsync(
    'docker',
    ['compose', '-p', composeProject, ...args],
    {
      cwd: REPO_ROOT,
      env: { ...process.env, ...envOverrides },
      maxBuffer: 10 * 1024 * 1024,
    },
  );
}

test('Docker Compose self-hosting smoke test: single compose up boots stack, provisions isolated Project Database, persists across wake/stop/restart, and cleans up volumes', async () => {
  const suffix = crypto.randomBytes(4).toString('hex');
  const composeProject = `leodb-smoke-${suffix}`;
  const smokeNetwork = `leodb-compose-net-${suffix}`;
  const hostPort = await getFreePort();
  const baseUrl = `http://127.0.0.1:${hostPort}`;
  const dockerProvisioner = createDockerProvisioner({
    networkName: smokeNetwork,
  });

  const composeEnv = {
    LEODB_BIND_HOST: '127.0.0.1',
    LEODB_PORT: String(hostPort),
    DOCKER_NETWORK_NAME: smokeNetwork,
    PROJECT_IDLE_TIMEOUT_MS: '1500',
    PROJECT_IDLE_REAP_INTERVAL_MS: '200',
  };

  let createdProject = null;

  try {
    await runCompose(composeProject, composeEnv, ['up', '-d', '--build', '--wait']);

    // Verify /health and built React portal served from the containerized server
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    assert.deepEqual(await healthRes.json(), { status: 'ok', database: 'ok' });

    const portalRes = await fetch(`${baseUrl}/`);
    assert.equal(portalRes.status, 200);
    const portalHtml = await portalRes.text();
    assert.match(portalHtml, /<div id="root"><\/div>/);

    // Control Plane Database must mount persistent volume and not publish a public PostgreSQL port by default
    const { stdout: cpDbIdOut } = await runCompose(composeProject, composeEnv, [
      'ps',
      '-q',
      'control-plane-db',
    ]);
    const cpDbContainerId = cpDbIdOut.trim();
    assert.ok(cpDbContainerId, 'Expected control-plane-db container ID');
    const cpDbInspect = await dockerProvisioner.inspect(cpDbContainerId);
    assert.deepEqual(cpDbInspect.HostConfig?.PortBindings || {}, {});
    assert.equal(cpDbInspect.NetworkSettings?.Ports?.['5432/tcp'] ?? null, null);
    const cpDbVolumeMount = (cpDbInspect.Mounts || []).find(
      (m) => m.Type === 'volume' && m.Destination === '/var/lib/postgresql/data',
    );
    assert.ok(cpDbVolumeMount, 'Expected Control Plane Database persistent volume mount');

    // Register Developer and create a Project
    const portalClient = createHttpClient(baseUrl);
    const regRes = await portalClient.request('/portal/auth/register', {
      method: 'POST',
      body: {
        name: 'Compose Operator',
        email: 'compose-operator@example.com',
        password: 'compose-secret-password',
      },
    });
    assert.equal(regRes.status, 201);

    const createRes = await portalClient.request('/portal/projects', {
      method: 'POST',
      body: { name: 'Compose Smoke Project' },
    });
    assert.equal(createRes.status, 201);
    createdProject = createRes.json.project;
    assert.equal(createdProject.status, 'RUNNING');
    assert.ok(createdProject.containerId);
    assert.match(createdProject.publicKey, /^ldb_pk_/);

    // Verify Project Database container isolation & internal networking
    const projInspect = await dockerProvisioner.inspect(createdProject.containerId);
    assert.ok(projInspect);
    assert.equal(projInspect.State.Running, true);
    assert.deepEqual(projInspect.HostConfig?.PortBindings || {}, {});
    assert.equal(projInspect.NetworkSettings?.Ports?.['5432/tcp'] ?? null, null);
    assert.ok(projInspect.NetworkSettings?.Networks?.[smokeNetwork]);

    const networkInfo = await dockerProvisioner.inspectNetwork(smokeNetwork);
    assert.equal(networkInfo?.Internal, true);

    const { stdout: leodbIdOut } = await runCompose(composeProject, composeEnv, [
      'ps',
      '-q',
      'leodb',
    ]);
    const leodbInspect = await dockerProvisioner.inspect(leodbIdOut.trim());
    assert.ok(
      leodbInspect?.NetworkSettings?.Networks?.[smokeNetwork],
      'Expected containerized leodb server to attach to internal Project network',
    );

    // Create schema table & protected access rules
    const tableRes = await portalClient.request(
      `/portal/projects/${createdProject.id}/schema/tables`,
      {
        method: 'POST',
        body: {
          name: 'notes',
          columns: [
            { name: 'id', type: 'uuid', primaryKey: true, defaultValue: 'gen_random_uuid()' },
            {
              name: 'user_id',
              type: 'uuid',
              nullable: false,
              references: { schema: 'auth', table: 'users', column: 'id', onDelete: 'CASCADE' },
            },
            { name: 'body', type: 'text', nullable: false },
          ],
        },
      },
    );
    assert.equal(tableRes.status, 201);

    for (const method of ['GET', 'POST', 'PATCH', 'DELETE']) {
      const ruleRes = await portalClient.request(
        `/portal/projects/${createdProject.id}/rules/notes/${method}`,
        {
          method: 'PUT',
          body: { mode: 'protected', ownershipColumn: 'user_id' },
        },
      );
      assert.equal(ruleRes.status, 200);
    }

    // End User signup, login, and Dynamic REST CRUD
    const dataClient = createHttpClient(baseUrl);
    const signupRes = await dataClient.request('/auth/signup', {
      method: 'POST',
      headers: { 'x-api-key': createdProject.publicKey },
      body: { email: 'compose-enduser@example.com', password: 'enduser-password-123' },
    });
    assert.equal(signupRes.status, 201);

    const loginRes = await dataClient.request('/auth/login', {
      method: 'POST',
      headers: { 'x-api-key': createdProject.publicKey },
      body: { email: 'compose-enduser@example.com', password: 'enduser-password-123' },
    });
    assert.equal(loginRes.status, 200);

    const restHeaders = {
      'x-api-key': createdProject.publicKey,
      authorization: `Bearer ${loginRes.json.accessToken}`,
    };

    const insertRes = await dataClient.request('/rest/notes', {
      method: 'POST',
      headers: restHeaders,
      body: { body: 'Persisted in Compose' },
    });
    assert.equal(insertRes.status, 201);
    const noteId = insertRes.json[0].id;
    assert.equal(insertRes.json[0].user_id, loginRes.json.user.id);

    const patchRes = await dataClient.request(`/rest/notes?id=eq.${noteId}`, {
      method: 'PATCH',
      headers: restHeaders,
      body: { body: 'Updated over Compose' },
    });
    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.json[0].body, 'Updated over Compose');

    // Wait for idle auto-pause -> container stops
    let paused = false;
    for (let attempt = 0; attempt < 25; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      const checkRes = await portalClient.request(`/portal/projects/${createdProject.id}`);
      if (checkRes.json?.project?.status === 'PAUSED') {
        paused = true;
        break;
      }
    }
    assert.equal(paused, true, 'Expected Project to auto-pause in Compose stack');
    assert.equal((await dockerProvisioner.inspect(createdProject.containerId)).State.Running, false);

    // Valid REST call auto-wakes container and returns persisted data
    const wakeRes = await dataClient.request('/rest/notes?select=body', {
      headers: restHeaders,
    });
    assert.equal(wakeRes.status, 200);
    assert.deepEqual(wakeRes.json, [{ body: 'Updated over Compose' }]);
    assert.equal((await dockerProvisioner.inspect(createdProject.containerId)).State.Running, true);

    // Manual STOP -> 503 and stays offline
    const stopRes = await portalClient.request(`/portal/projects/${createdProject.id}/stop`, {
      method: 'POST',
    });
    assert.equal(stopRes.status, 200);
    assert.equal(stopRes.json.project.status, 'STOPPED');
    assert.equal((await dataClient.request('/rest/notes', { headers: restHeaders })).status, 503);

    // Start the container externally, recreate both control-plane containers, and verify persistence + reconciliation
    await dockerProvisioner.start(createdProject.containerId);
    assert.equal((await dockerProvisioner.inspect(createdProject.containerId)).State.Running, true);

    await runCompose(composeProject, composeEnv, [
      'up',
      '-d',
      '--force-recreate',
      '--wait',
    ]);

    assert.equal(
      (await dockerProvisioner.inspect(createdProject.containerId)).State.Running,
      false,
      'Expected recreated LeoDB container to reconcile STOPPED Project container offline on startup',
    );

    // Manual START -> RUNNING and persisted data still intact
    const startRes = await portalClient.request(`/portal/projects/${createdProject.id}/start`, {
      method: 'POST',
    });
    assert.equal(startRes.status, 200);
    assert.equal(startRes.json.project.status, 'RUNNING');

    const afterRestartRes = await dataClient.request('/rest/notes?select=body', {
      headers: restHeaders,
    });
    assert.equal(afterRestartRes.status, 200);
    assert.deepEqual(afterRestartRes.json, [{ body: 'Updated over Compose' }]);

    // Delete Project with volume cleanup removes container and persistent volume
    const delRes = await portalClient.request(
      `/portal/projects/${createdProject.id}?deleteVolume=true`,
      { method: 'DELETE' },
    );
    assert.equal(delRes.status, 200);
    assert.equal(delRes.json.deleted, true);
    assert.equal(delRes.json.volumeDeleted, true);
    assert.equal(await dockerProvisioner.inspect(createdProject.containerId), null);
    assert.equal(await dockerProvisioner.inspectVolume(createdProject.volumeName), null);
    createdProject = null;
  } finally {
    if (createdProject?.containerId) {
      await dockerProvisioner
        .remove(createdProject.containerId, {
          removeVolume: true,
          volumeName: createdProject.volumeName,
        })
        .catch(() => {});
    }
    await runCompose(composeProject, composeEnv, [
      'down',
      '-v',
      '--remove-orphans',
    ]).catch(() => {});
    await dockerProvisioner.removeNetwork(smokeNetwork).catch(() => {});
  }
});
