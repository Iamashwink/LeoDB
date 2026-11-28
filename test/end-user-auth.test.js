import assert from 'node:assert/strict';
import test from 'node:test';
import { bootstrap } from '../backend/bootstrap.js';
import { verifyJwt } from '../backend/auth/jwt.js';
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

async function createDeveloperAndProject(
  baseUrl,
  { email = 'dev@example.com', projectName = 'Auth App' } = {},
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
  return { portal, project: projRes.json.project };
}

test('POST /auth/signup requires x-api-key, creates End User in Project auth.users, issues role-bearing JWT, and rejects duplicates', async () => {
  await withServer(async ({ baseUrl, pool }) => {
    const { project } = await createDeveloperAndProject(baseUrl);
    const api = createHttpClient(baseUrl);

    const missingKeyRes = await api.request('/auth/signup', {
      method: 'POST',
      body: { email: 'user@example.com', password: 'user-password-123' },
    });
    assert.equal(missingKeyRes.status, 401);

    const badInputRes = await api.request('/auth/signup', {
      method: 'POST',
      headers: { 'x-api-key': project.publicKey },
      body: { email: 'not-an-email', password: 'short' },
    });
    assert.equal(badInputRes.status, 400);

    // Client-supplied role must not escalate above default 'authenticated'
    const signupRes = await api.request('/auth/signup', {
      method: 'POST',
      headers: { 'x-api-key': project.publicKey },
      body: {
        email: 'EndUser@Example.com',
        password: 'user-password-123',
        role: 'admin',
        metadata: { displayName: 'Jane' },
      },
    });
    assert.equal(signupRes.status, 201);
    assert.ok(signupRes.json?.user?.id);
    assert.equal(signupRes.json.user.email, 'enduser@example.com');
    assert.equal(signupRes.json.user.role, 'authenticated');
    assert.deepEqual(signupRes.json.user.metadata, { displayName: 'Jane' });
    assert.equal(signupRes.json.user.passwordHash, undefined);
    assert.equal(signupRes.json.user.password_hash, undefined);
    assert.equal(signupRes.json.tokenType, 'Bearer');
    assert.ok(signupRes.json.expiresIn > 0);
    assert.ok(signupRes.json.accessToken);
    assert.ok(signupRes.json.refreshToken);

    const { rows: secretRows } = await pool.query(
      'SELECT jwt_secret FROM projects WHERE id = $1',
      [project.id],
    );
    const claims = verifyJwt(signupRes.json.accessToken, secretRows[0].jwt_secret, {
      expectedType: 'end_user',
      expectedAudience: project.id,
    });
    assert.ok(claims);
    assert.equal(claims.sub, signupRes.json.user.id);
    assert.equal(claims.role, 'authenticated');
    assert.equal(claims.email, 'enduser@example.com');

    // Duplicate email -> 409
    const dupRes = await api.request('/auth/signup', {
      method: 'POST',
      headers: { 'x-api-key': project.publicKey },
      body: { email: 'enduser@example.com', password: 'another-password-123' },
    });
    assert.equal(dupRes.status, 409);

    // Stopped project -> 503
    await pool.query(`UPDATE projects SET status = 'STOPPED' WHERE id = $1`, [project.id]);
    const stoppedRes = await api.request('/auth/signup', {
      method: 'POST',
      headers: { 'x-api-key': project.publicKey },
      body: { email: 'other@example.com', password: 'user-password-123' },
    });
    assert.equal(stoppedRes.status, 503);
  });
});

test('POST /auth/login authenticates End User within their Project and isolates accounts across Projects', async () => {
  await withServer(async ({ baseUrl, pool }) => {
    const { portal } = await createDeveloperAndProject(baseUrl, {
      projectName: 'Project Alpha',
    });
    const projBRes = await portal.request('/portal/projects', {
      method: 'POST',
      body: { name: 'Project Beta' },
    });
    assert.equal(projBRes.status, 201);

    const alphaProjects = await portal.request('/portal/projects');
    const projectA = alphaProjects.json.projects.find((p) => p.name === 'Project Alpha');
    const projectB = projBRes.json.project;

    const api = createHttpClient(baseUrl);
    const signupA = await api.request('/auth/signup', {
      method: 'POST',
      headers: { 'x-api-key': projectA.publicKey },
      body: { email: 'alice@app.io', password: 'alpha-password-123' },
    });
    assert.equal(signupA.status, 201);

    // Invalid input -> 400
    const badLogin = await api.request('/auth/login', {
      method: 'POST',
      headers: { 'x-api-key': projectA.publicKey },
      body: { email: 'not-email', password: '' },
    });
    assert.equal(badLogin.status, 400);

    // Wrong password -> 401
    const wrongPass = await api.request('/auth/login', {
      method: 'POST',
      headers: { 'x-api-key': projectA.publicKey },
      body: { email: 'alice@app.io', password: 'wrong-password' },
    });
    assert.equal(wrongPass.status, 401);

    // Unknown email in Project A -> 401
    const unknownUser = await api.request('/auth/login', {
      method: 'POST',
      headers: { 'x-api-key': projectA.publicKey },
      body: { email: 'nobody@app.io', password: 'alpha-password-123' },
    });
    assert.equal(unknownUser.status, 401);

    // Project A user cannot log into Project B -> 401
    const crossProjectLogin = await api.request('/auth/login', {
      method: 'POST',
      headers: { 'x-api-key': projectB.publicKey },
      body: { email: 'alice@app.io', password: 'alpha-password-123' },
    });
    assert.equal(crossProjectLogin.status, 401);

    // Valid login in Project A (case-insensitive email) -> 200
    const loginA = await api.request('/auth/login', {
      method: 'POST',
      headers: { 'x-api-key': projectA.publicKey },
      body: { email: 'ALICE@app.io', password: 'alpha-password-123' },
    });
    assert.equal(loginA.status, 200);
    assert.equal(loginA.json.user.id, signupA.json.user.id);
    assert.equal(loginA.json.user.email, 'alice@app.io');
    assert.equal(loginA.json.user.passwordHash, undefined);
    assert.ok(loginA.json.accessToken);
    assert.ok(loginA.json.refreshToken);

    // Signing same email in Project B creates an isolated account with distinct user ID & JWT secret
    const signupB = await api.request('/auth/signup', {
      method: 'POST',
      headers: { 'x-api-key': projectB.publicKey },
      body: { email: 'alice@app.io', password: 'beta-password-123' },
    });
    assert.equal(signupB.status, 201);
    assert.notEqual(signupB.json.user.id, signupA.json.user.id);

    const { rows: secrets } = await pool.query(
      'SELECT id, jwt_secret FROM projects WHERE id = ANY($1::uuid[])',
      [[projectA.id, projectB.id]],
    );
    const secretA = secrets.find((r) => r.id === projectA.id).jwt_secret;
    const secretB = secrets.find((r) => r.id === projectB.id).jwt_secret;
    assert.equal(
      verifyJwt(loginA.json.accessToken, secretB, { expectedType: 'end_user' }),
      null,
    );
    assert.equal(
      verifyJwt(loginA.json.accessToken, secretA, {
        expectedType: 'end_user',
        expectedAudience: projectB.id,
      }),
      null,
    );
  });
});

test('POST /auth/refresh rotates refresh tokens, rejects expired tokens, and revokes active tokens on replay', async () => {
  await withServer(async ({ baseUrl }) => {
    const { portal, project: projectA } = await createDeveloperAndProject(baseUrl, {
      projectName: 'Refresh App A',
    });
    const projBRes = await portal.request('/portal/projects', {
      method: 'POST',
      body: { name: 'Refresh App B' },
    });
    const projectB = projBRes.json.project;

    const api = createHttpClient(baseUrl);
    const signupRes = await api.request('/auth/signup', {
      method: 'POST',
      headers: { 'x-api-key': projectA.publicKey },
      body: { email: 'rotator@example.com', password: 'rotate-password-123' },
    });
    assert.equal(signupRes.status, 201);
    const rt1 = signupRes.json.refreshToken;

    // Missing or invalid input -> 400
    const badRes = await api.request('/auth/refresh', {
      method: 'POST',
      headers: { 'x-api-key': projectA.publicKey },
      body: {},
    });
    assert.equal(badRes.status, 400);

    // Unknown token -> 401
    const unknownRes = await api.request('/auth/refresh', {
      method: 'POST',
      headers: { 'x-api-key': projectA.publicKey },
      body: { refreshToken: 'nonexistent-token-value' },
    });
    assert.equal(unknownRes.status, 401);

    // Cross-project refresh token -> 401
    const crossProjRes = await api.request('/auth/refresh', {
      method: 'POST',
      headers: { 'x-api-key': projectB.publicKey },
      body: { refreshToken: rt1 },
    });
    assert.equal(crossProjRes.status, 401);

    // Valid rotation: rt1 -> rt2
    const refresh1 = await api.request('/auth/refresh', {
      method: 'POST',
      headers: { 'x-api-key': projectA.publicKey },
      body: { refreshToken: rt1 },
    });
    assert.equal(refresh1.status, 200);
    assert.equal(refresh1.json.user.id, signupRes.json.user.id);
    assert.ok(refresh1.json.accessToken);
    assert.ok(refresh1.json.refreshToken);
    const rt2 = refresh1.json.refreshToken;
    assert.notEqual(rt2, rt1);

    // Replay of already-rotated rt1 -> 401 AND revokes active rt2
    const replayRes = await api.request('/auth/refresh', {
      method: 'POST',
      headers: { 'x-api-key': projectA.publicKey },
      body: { refreshToken: rt1 },
    });
    assert.equal(replayRes.status, 401);

    const revokedRt2Res = await api.request('/auth/refresh', {
      method: 'POST',
      headers: { 'x-api-key': projectA.publicKey },
      body: { refreshToken: rt2 },
    });
    assert.equal(revokedRt2Res.status, 401);
  });
});

test('rejects expired End User JWTs and expired refresh tokens', async () => {
  await withServer(
    async ({ baseUrl, pool }) => {
      const { project } = await createDeveloperAndProject(baseUrl);
      const api = createHttpClient(baseUrl);

      const signupRes = await api.request('/auth/signup', {
        method: 'POST',
        headers: { 'x-api-key': project.publicKey },
        body: { email: 'expiry@example.com', password: 'expiry-password-123' },
      });
      assert.equal(signupRes.status, 201);

      await new Promise((resolve) => setTimeout(resolve, 180));

      const { rows } = await pool.query('SELECT jwt_secret FROM projects WHERE id = $1', [
        project.id,
      ]);
      assert.equal(
        verifyJwt(signupRes.json.accessToken, rows[0].jwt_secret, {
          expectedType: 'end_user',
          expectedAudience: project.id,
        }),
        null,
      );

      const expiredRefreshRes = await api.request('/auth/refresh', {
        method: 'POST',
        headers: { 'x-api-key': project.publicKey },
        body: { refreshToken: signupRes.json.refreshToken },
      });
      assert.equal(expiredRefreshRes.status, 401);
    },
    {
      endUserJwtTtlSeconds: 0.1,
      endUserRefreshTtlHours: 1 / 36000,
    },
  );
});

test('retrying an expired refresh token rejects with 401 without revoking other active sessions', async () => {
  await withServer(async ({ baseUrl, pool, projectDb }) => {
    const { project } = await createDeveloperAndProject(baseUrl);
    const api = createHttpClient(baseUrl);

    const signupRes = await api.request('/auth/signup', {
      method: 'POST',
      headers: { 'x-api-key': project.publicKey },
      body: { email: 'multi@example.com', password: 'multi-password-123' },
    });
    assert.equal(signupRes.status, 201);

    const loginRes = await api.request('/auth/login', {
      method: 'POST',
      headers: { 'x-api-key': project.publicKey },
      body: { email: 'multi@example.com', password: 'multi-password-123' },
    });
    assert.equal(loginRes.status, 200);

    const { rows: projRows } = await pool.query(
      `SELECT id, db_host, db_port, db_name, db_admin_user, db_admin_password, db_role_name, db_role_password
       FROM projects WHERE id = $1`,
      [project.id],
    );
    const { hashRefreshToken } = await import('../backend/services/end-user-auth.js');
    await projectDb.query(
      projRows[0],
      `UPDATE auth.refresh_tokens SET expires_at = NOW() - INTERVAL '1 minute' WHERE token_hash = $1`,
      [hashRefreshToken(signupRes.json.refreshToken)],
      { asAdmin: true },
    );

    const firstExpired = await api.request('/auth/refresh', {
      method: 'POST',
      headers: { 'x-api-key': project.publicKey },
      body: { refreshToken: signupRes.json.refreshToken },
    });
    assert.equal(firstExpired.status, 401);

    const retryExpired = await api.request('/auth/refresh', {
      method: 'POST',
      headers: { 'x-api-key': project.publicKey },
      body: { refreshToken: signupRes.json.refreshToken },
    });
    assert.equal(retryExpired.status, 401);

    const activeSessionRefresh = await api.request('/auth/refresh', {
      method: 'POST',
      headers: { 'x-api-key': project.publicKey },
      body: { refreshToken: loginRes.json.refreshToken },
    });
    assert.equal(activeSessionRefresh.status, 200);
  });
});

test('End User JWTs are rejected (401/403) on all management portal endpoints', async () => {
  await withServer(async ({ baseUrl }) => {
    const { portal, project } = await createDeveloperAndProject(baseUrl);
    const api = createHttpClient(baseUrl);

    const signupRes = await api.request('/auth/signup', {
      method: 'POST',
      headers: { 'x-api-key': project.publicKey },
      body: { email: 'enduser@example.com', password: 'enduser-password-123' },
    });
    assert.equal(signupRes.status, 201);
    const endUserJwt = signupRes.json.accessToken;

    const bearerHeaders = { authorization: `Bearer ${endUserJwt}` };
    const portalTargets = [
      { method: 'GET', path: '/portal/auth/me' },
      { method: 'POST', path: '/portal/auth/register', body: { name: 'X', email: 'x@x.com', password: 'password123' } },
      { method: 'POST', path: '/portal/auth/login', body: { email: 'dev@example.com', password: 'super-secret-password' } },
      { method: 'POST', path: '/portal/auth/logout' },
      { method: 'GET', path: '/portal/projects' },
      { method: 'POST', path: '/portal/projects', body: { name: 'Hijack' } },
      { method: 'GET', path: `/portal/projects/${project.id}` },
      { method: 'GET', path: `/portal/projects/${project.id}/schema` },
      { method: 'GET', path: `/portal/projects/${project.id}/auth/users` },
      { method: 'GET', path: `/portal/projects/${project.id}/auth/roles` },
    ];

    for (const target of portalTargets) {
      // Sent as Authorization: Bearer <jwt>
      const bearerRes = await fetch(`${baseUrl}${target.path}`, {
        method: target.method,
        headers: {
          ...bearerHeaders,
          ...(target.body ? { 'content-type': 'application/json' } : {}),
        },
        body: target.body ? JSON.stringify(target.body) : undefined,
      });
      assert.ok(
        bearerRes.status === 401 || bearerRes.status === 403,
        `Expected 401/403 for Bearer End User JWT on ${target.method} ${target.path}, got ${bearerRes.status}`,
      );

      // Even alongside a valid Developer cookie, Bearer End User JWT must be rejected
      const mixedRes = await portal.request(target.path, {
        method: target.method,
        headers: bearerHeaders,
        body: target.body,
      });
      assert.ok(
        mixedRes.status === 401 || mixedRes.status === 403,
        `Expected 401/403 when Bearer End User JWT accompanies cookie on ${target.method} ${target.path}, got ${mixedRes.status}`,
      );
    }

    // Sent in leodb_session cookie on protected portal endpoints -> 401
    const cookieRes = await fetch(`${baseUrl}/portal/projects`, {
      headers: { cookie: `leodb_session=${endUserJwt}` },
    });
    assert.equal(cookieRes.status, 401);
  });
});

test('Developer can view End Users, manage roles, and updated roles appear in newly issued/refreshed JWTs', async () => {
  await withServer(async ({ baseUrl, pool }) => {
    const { portal, project } = await createDeveloperAndProject(baseUrl, {
      email: 'owner@example.com',
      projectName: 'Role App',
    });
    const otherDev = await createDeveloperAndProject(baseUrl, {
      email: 'stranger@example.com',
      projectName: 'Other App',
    });

    const api = createHttpClient(baseUrl);
    const signupRes = await api.request('/auth/signup', {
      method: 'POST',
      headers: { 'x-api-key': project.publicKey },
      body: { email: 'member@example.com', password: 'member-password-123' },
    });
    assert.equal(signupRes.status, 201);
    const userId = signupRes.json.user.id;
    const refreshToken1 = signupRes.json.refreshToken;

    // Cross-developer access -> 404
    const strangerUsers = await otherDev.portal.request(
      `/portal/projects/${project.id}/auth/users`,
    );
    assert.equal(strangerUsers.status, 404);

    // List roles (default: admin, authenticated)
    const rolesRes = await portal.request(`/portal/projects/${project.id}/auth/roles`);
    assert.equal(rolesRes.status, 200);
    assert.deepEqual(
      rolesRes.json.roles.map((r) => r.name),
      ['admin', 'authenticated'],
    );

    // Create custom role
    const createRoleRes = await portal.request(
      `/portal/projects/${project.id}/auth/roles`,
      {
        method: 'POST',
        body: { name: 'moderator', description: 'Can moderate posts' },
      },
    );
    assert.equal(createRoleRes.status, 201);
    assert.equal(createRoleRes.json.role.name, 'moderator');

    // Duplicate role -> 409
    const dupRoleRes = await portal.request(
      `/portal/projects/${project.id}/auth/roles`,
      {
        method: 'POST',
        body: { name: 'moderator' },
      },
    );
    assert.equal(dupRoleRes.status, 409);

    // List End Users (no password_hash leaked)
    const usersRes = await portal.request(`/portal/projects/${project.id}/auth/users`);
    assert.equal(usersRes.status, 200);
    assert.equal(usersRes.json.totalCount, 1);
    assert.equal(usersRes.json.users.length, 1);
    assert.equal(usersRes.json.users[0].id, userId);
    assert.equal(usersRes.json.users[0].email, 'member@example.com');
    assert.equal(usersRes.json.users[0].role, 'authenticated');
    assert.equal(usersRes.json.users[0].passwordHash, undefined);
    assert.equal(usersRes.json.users[0].password_hash, undefined);

    // Invalid role update -> 400
    const badRoleUpdate = await portal.request(
      `/portal/projects/${project.id}/auth/users/${userId}/role`,
      {
        method: 'PATCH',
        body: { role: 'nonexistent_role' },
      },
    );
    assert.equal(badRoleUpdate.status, 400);

    // Update End User role to 'moderator' -> 200
    const updateRoleRes = await portal.request(
      `/portal/projects/${project.id}/auth/users/${userId}/role`,
      {
        method: 'PATCH',
        body: { role: 'moderator' },
      },
    );
    assert.equal(updateRoleRes.status, 200);
    assert.equal(updateRoleRes.json.user.role, 'moderator');

    const { rows: secretRows } = await pool.query(
      'SELECT jwt_secret FROM projects WHERE id = $1',
      [project.id],
    );
    const jwtSecret = secretRows[0].jwt_secret;

    // Refreshing token issues JWT with updated 'moderator' role
    const refreshRes = await api.request('/auth/refresh', {
      method: 'POST',
      headers: { 'x-api-key': project.publicKey },
      body: { refreshToken: refreshToken1 },
    });
    assert.equal(refreshRes.status, 200);
    assert.equal(refreshRes.json.user.role, 'moderator');
    const refreshedClaims = verifyJwt(refreshRes.json.accessToken, jwtSecret, {
      expectedType: 'end_user',
      expectedAudience: project.id,
    });
    assert.equal(refreshedClaims.role, 'moderator');
    assert.equal(refreshedClaims.sub, userId);

    // Update to 'admin' and verify /auth/login JWT carries 'admin'
    const adminUpdateRes = await portal.request(
      `/portal/projects/${project.id}/auth/users/${userId}/role`,
      {
        method: 'PATCH',
        body: { role: 'admin' },
      },
    );
    assert.equal(adminUpdateRes.status, 200);

    const loginRes = await api.request('/auth/login', {
      method: 'POST',
      headers: { 'x-api-key': project.publicKey },
      body: { email: 'member@example.com', password: 'member-password-123' },
    });
    assert.equal(loginRes.status, 200);
    const loginClaims = verifyJwt(loginRes.json.accessToken, jwtSecret, {
      expectedType: 'end_user',
      expectedAudience: project.id,
    });
    assert.equal(loginClaims.role, 'admin');
  });
});
