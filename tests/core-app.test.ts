import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openPilotDatabase } from '../src/runtime/pilot-database.js';
import { seedPilot } from '../src/runtime/pilot-seed.js';

const origins = { management: 'https://localhost:4412', operational: 'https://localhost:4413' };
test('local Core rejects non-local or ambiguous browser origins before composing its routes', async () => {
  const { createLocalCore } = await import(pathToFileURL(resolve('src/runtime/core-app.ts')).href);
  for (const invalid of [
    { management: 'https://gestao.chefos.online', operational: origins.operational },
    { management: origins.management, operational: origins.management },
    { management: 'http://localhost:4412', operational: origins.operational },
    { management: 'https://localhost:4412/path', operational: origins.operational },
    { management: 'https://127.0.0.1:4412', operational: origins.operational },
    { management: origins.management, operational: undefined },
  ]) {
    await assert.rejects(createLocalCore({ pool: {} as any, origins: invalid as any, assetsDirectory: resolve('.data/media') }), { message: 'EDGE_LOCAL_ORIGINS_REQUIRED' });
  }
});

test('local Core resolves a real operational actor through its restricted runtime without a cloud authenticator', { timeout: 120_000 }, async () => {
  const file = resolve('src/runtime/core-app.ts');
  assert.ok(await access(file).then(() => true, () => false), 'local Core composition is required');
  const { createLocalCore } = await import(pathToFileURL(file).href);
  await mkdir(resolve('.data'), { recursive: true });
  const directory = await mkdtemp(resolve('.data/core-http-test-'));
  let database: Awaited<ReturnType<typeof openPilotDatabase>> | undefined;
  let app: any;
  try {
    database = await openPilotDatabase({ dataDir: directory, port: 55437, databaseName: 'chefos_edge_test_http' });
    const manifest = await seedPilot(database);
    const accessState = JSON.parse(await readFile(join(directory, 'pilot-access.json'), 'utf8'));
    app = await createLocalCore({ pool: database.runtimePool, origins, assetsDirectory: join(directory, 'media') });
    const ready = await app.inject({ method: 'GET', url: '/health/ready' });
    assert.equal(ready.statusCode, 200);
    assert.equal(ready.json().status, 'ready');
    const proof = accessState.native.pdv;
    const result = await app.inject({ method: 'GET', url: `/v1/stores/${manifest.storeId}/pos/catalog`, headers: { 'x-device-id': proof.deviceId, 'x-device-token': proof.enrollmentSecret, 'x-operator-token': proof.operatorToken } });
    assert.equal(result.statusCode, 200, result.body);
    assert.equal(result.headers['cache-control'], 'no-store');
    assert.ok(result.body.includes(manifest.menuItemId));
    const identity = await app.inject({ method: 'GET', url: '/v1/identity/context' });
    assert.equal(identity.statusCode, 401);
    assert.equal(identity.json().error.code, 'EDGE_MANAGEMENT_DISABLED');
    const forged = await app.inject({ method: 'GET', url: '/v1/identity/context', headers: { authorization: 'Bearer TEST_NOT_AN_IDENTITY' } });
    assert.equal(forged.statusCode, 401);
    const unauthenticated = await app.inject({ method: 'GET', url: `/v1/stores/${manifest.storeId}/pos/catalog`, headers: { origin: origins.operational } });
    assert.equal(unauthenticated.statusCode, 401);
    const wrongOrigin = await app.inject({ method: 'GET', url: '/v1/operational/session', headers: { origin: origins.management, 'x-device-id': proof.deviceId, 'x-device-token': proof.enrollmentSecret, 'x-operator-token': proof.operatorToken } });
    assert.equal(wrongOrigin.statusCode, 403);
    const kds = accessState.native.kds;
    const forbidden = await app.inject({ method: 'GET', url: `/v1/stores/${manifest.storeId}/cashier/current`, headers: { 'x-device-id': kds.deviceId, 'x-device-token': kds.enrollmentSecret, 'x-operator-token': kds.operatorToken } });
    assert.equal(forbidden.statusCode, 403);
    assert.equal(forbidden.json().error.code, 'ACCESS_DENIED');
  } finally {
    await app?.close();
    await database?.stop();
    await rm(directory, { recursive: true, force: true });
  }
});
