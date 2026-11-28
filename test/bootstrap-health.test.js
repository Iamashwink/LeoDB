import assert from 'node:assert/strict';
import test from 'node:test';
import { bootstrap } from '../backend/bootstrap.js';
import { createIsolatedTestDatabase } from './helpers/test-db.js';

test('boots against empty Control Plane Database, applies schema idempotently, and serves /health', async () => {
  const testDb = await createIsolatedTestDatabase();
  let instance1;
  let instance2;

  try {
    instance1 = await bootstrap({
      databaseUrl: testDb.databaseUrl,
      port: 0,
    });

    const healthRes = await fetch(`${instance1.baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const healthBody = await healthRes.json();
    assert.deepEqual(healthBody, {
      status: 'ok',
      database: 'ok',
    });

    await instance1.close();
    instance1 = null;

    // Re-booting against the same already-migrated Control Plane Database must be idempotent.
    instance2 = await bootstrap({
      databaseUrl: testDb.databaseUrl,
      port: 0,
    });

    const healthRes2 = await fetch(`${instance2.baseUrl}/health`);
    assert.equal(healthRes2.status, 200);

    // Closing the Control Plane Database pool simulates DB unreachability for /health.
    await instance2.pool.end();
    const unhealthyRes = await fetch(`${instance2.baseUrl}/health`);
    assert.equal(unhealthyRes.status, 503);
    assert.deepEqual(await unhealthyRes.json(), {
      status: 'error',
      database: 'unreachable',
    });
  } finally {
    await instance1?.close().catch(() => {});
    await instance2?.close().catch(() => {});
    await testDb.drop();
  }
});
