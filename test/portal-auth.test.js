import assert from 'node:assert/strict';
import test from 'node:test';
import { bootstrap } from '../backend/bootstrap.js';
import { createHttpClient } from './helpers/http-client.js';
import { createIsolatedTestDatabase } from './helpers/test-db.js';

async function withServer(fn) {
  const testDb = await createIsolatedTestDatabase();
  const instance = await bootstrap({
    databaseUrl: testDb.databaseUrl,
    port: 0,
  });

  try {
    await fn(instance);
  } finally {
    await instance.close();
    await testDb.drop();
  }
}

test('rejects unauthenticated GET /portal/auth/me with 401', async () => {
  await withServer(async ({ baseUrl }) => {
    const client = createHttpClient(baseUrl);
    const res = await client.request('/portal/auth/me');
    assert.equal(res.status, 401);
  });
});

test('Developer registers, receives HttpOnly session cookie, fetches profile via /portal/auth/me, and rejects duplicate email', async () => {
  await withServer(async ({ baseUrl }) => {
    const client = createHttpClient(baseUrl);

    const regRes = await client.request('/portal/auth/register', {
      method: 'POST',
      body: {
        name: 'Ada Lovelace',
        email: 'Ada@Example.com',
        password: 'super-secret-password',
      },
    });

    assert.equal(regRes.status, 201);
    assert.ok(regRes.json?.developer?.id);
    assert.equal(regRes.json.developer.email, 'ada@example.com');
    assert.equal(regRes.json.developer.name, 'Ada Lovelace');
    assert.equal(regRes.json.developer.password, undefined);
    assert.equal(regRes.json.developer.passwordHash, undefined);
    assert.equal(regRes.json.developer.password_hash, undefined);

    const setCookie = regRes.headers.getSetCookie?.() || [];
    assert.ok(
      setCookie.some((c) => c.startsWith('leodb_session=') && /httponly/i.test(c)),
      'Expected HttpOnly leodb_session cookie',
    );

    const meRes = await client.request('/portal/auth/me');
    assert.equal(meRes.status, 200);
    assert.equal(meRes.json.developer.id, regRes.json.developer.id);
    assert.equal(meRes.json.developer.email, 'ada@example.com');
    assert.equal(meRes.json.developer.name, 'Ada Lovelace');

    // Duplicate email (case-insensitive) must return 409
    const dupClient = createHttpClient(baseUrl);
    const dupRes = await dupClient.request('/portal/auth/register', {
      method: 'POST',
      body: {
        name: 'Ada 2',
        email: 'ada@example.com',
        password: 'another-password',
      },
    });
    assert.equal(dupRes.status, 409);

    // Invalid input must return 400
    const badRes = await dupClient.request('/portal/auth/register', {
      method: 'POST',
      body: {
        name: '',
        email: 'not-an-email',
        password: 'short',
      },
    });
    assert.equal(badRes.status, 400);
  });
});

test('Developer signs in, rejects bad credentials with 401, and logout revokes session even if cookie is replayed', async () => {
  await withServer(async ({ baseUrl }) => {
    const regClient = createHttpClient(baseUrl);
    const regRes = await regClient.request('/portal/auth/register', {
      method: 'POST',
      body: {
        name: 'Grace Hopper',
        email: 'grace@example.com',
        password: 'compiler-password-123',
      },
    });
    assert.equal(regRes.status, 201);

    const loginClient = createHttpClient(baseUrl);

    // Wrong password -> 401
    const badPassRes = await loginClient.request('/portal/auth/login', {
      method: 'POST',
      body: {
        email: 'grace@example.com',
        password: 'wrong-password',
      },
    });
    assert.equal(badPassRes.status, 401);

    // Unknown email -> 401
    const unknownRes = await loginClient.request('/portal/auth/login', {
      method: 'POST',
      body: {
        email: 'nobody@example.com',
        password: 'compiler-password-123',
      },
    });
    assert.equal(unknownRes.status, 401);

    // Valid login -> 200 + session cookie
    const loginRes = await loginClient.request('/portal/auth/login', {
      method: 'POST',
      body: {
        email: 'GRACE@example.com',
        password: 'compiler-password-123',
      },
    });
    assert.equal(loginRes.status, 200);
    assert.equal(loginRes.json.developer.email, 'grace@example.com');
    assert.equal(loginRes.json.developer.name, 'Grace Hopper');
    assert.equal(loginRes.json.developer.passwordHash, undefined);

    const rawSetCookie = (loginRes.headers.getSetCookie?.() || []).find((c) =>
      c.startsWith('leodb_session='),
    );
    assert.ok(rawSetCookie, 'Expected leodb_session cookie on login');
    const rawCookiePair = rawSetCookie.split(';')[0];

    const meRes = await loginClient.request('/portal/auth/me');
    assert.equal(meRes.status, 200);
    assert.equal(meRes.json.developer.id, regRes.json.developer.id);

    // Logout -> revokes DB session and clears cookie
    const logoutRes = await loginClient.request('/portal/auth/logout', {
      method: 'POST',
    });
    assert.equal(logoutRes.status, 204);

    const meAfterLogout = await loginClient.request('/portal/auth/me');
    assert.equal(meAfterLogout.status, 401);

    // Replaying the old cookie header must still fail with 401
    const replayRes = await fetch(`${baseUrl}/portal/auth/me`, {
      headers: { cookie: rawCookiePair },
    });
    assert.equal(replayRes.status, 401);

    // Forged cookie must fail with 401
    const forgedRes = await fetch(`${baseUrl}/portal/auth/me`, {
      headers: { cookie: 'leodb_session=forged-token-value' },
    });
    assert.equal(forgedRes.status, 401);

    // Malformed percent-encoded cookie must fail with 401, not 500
    const malformedCookieRes = await fetch(`${baseUrl}/portal/auth/me`, {
      headers: { cookie: 'leodb_session=%E0%A4%A' },
    });
    assert.equal(malformedCookieRes.status, 401);

    // Malformed JSON body must return 400 JSON, not HTML 500
    const badJsonRes = await fetch(`${baseUrl}/portal/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"email":',
    });
    assert.equal(badJsonRes.status, 400);
    const badJsonBody = await badJsonRes.json();
    assert.equal(badJsonBody.error, 'Invalid JSON body');
  });
});

test('rejects expired Developer sessions with 401', async () => {
  const testDb = await createIsolatedTestDatabase();
  const instance = await bootstrap({
    databaseUrl: testDb.databaseUrl,
    port: 0,
    sessionTtlHours: 1 / 36000, // ~100ms
  });

  try {
    const client = createHttpClient(instance.baseUrl);
    const regRes = await client.request('/portal/auth/register', {
      method: 'POST',
      body: {
        name: 'Tim Berners-Lee',
        email: 'tim@example.com',
        password: 'www-password-123',
      },
    });
    assert.equal(regRes.status, 201);

    await new Promise((resolve) => setTimeout(resolve, 180));

    const meRes = await client.request('/portal/auth/me');
    assert.equal(meRes.status, 401);
  } finally {
    await instance.close();
    await testDb.drop();
  }
});
