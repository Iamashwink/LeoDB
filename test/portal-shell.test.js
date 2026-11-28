import assert from 'node:assert/strict';
import test from 'node:test';
import { bootstrap } from '../backend/bootstrap.js';
import { createIsolatedTestDatabase } from './helpers/test-db.js';

test('serves built React and Tailwind management portal shell at GET / without masking unknown /portal/* API routes', async () => {
  const testDb = await createIsolatedTestDatabase();
  const instance = await bootstrap({
    databaseUrl: testDb.databaseUrl,
    port: 0,
  });

  try {
    const homeRes = await fetch(`${instance.baseUrl}/`);
    assert.equal(homeRes.status, 200);
    assert.match(homeRes.headers.get('content-type') || '', /text\/html/);

    const html = await homeRes.text();
    assert.match(html, /<div id="root"><\/div>/);
    assert.match(html, /LeoDB/);
    assert.match(html, /\/assets\/.*\.js/);
    assert.match(html, /\/assets\/.*\.css/);

    const missingApiRes = await fetch(`${instance.baseUrl}/portal/nonexistent`);
    assert.equal(missingApiRes.status, 404);
  } finally {
    await instance.close();
    await testDb.drop();
  }
});
