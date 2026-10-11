import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { openPilotDatabase } from '../src/runtime/pilot-database.js';
import { seedPilot } from '../src/runtime/pilot-seed.js';
import { installSessionFence } from '../src/runtime/session-fence.js';
import { createLocalCore } from '../src/runtime/core-app.js';

const origins = { management: 'https://localhost:4492', operational: 'https://localhost:4493' };
test('HTTP Core fences order replay after real re-login before another sale or CREATE receipt', { timeout: 150_000 }, async () => {
  await mkdir(resolve('.data'), { recursive: true });
  const directory = await mkdtemp(resolve('.data/http-fence-test-'));
  let database: Awaited<ReturnType<typeof openPilotDatabase>> | undefined;
  let app: Awaited<ReturnType<typeof createLocalCore>> | undefined;
  try {
    database = await openPilotDatabase({ dataDir: directory, port: 55440, databaseName: 'chefos_edge_test_http_fence' });
    await installSessionFence(database.adminPool);
    const manifest = await seedPilot(database);
    const access = JSON.parse(await readFile(join(directory, 'pilot-access.json'), 'utf8'));
    const proof = access.native.pdv;
    const headers = { 'x-device-id': proof.deviceId, 'x-device-token': proof.enrollmentSecret, 'x-operator-token': proof.operatorToken };
    app = await createLocalCore({ pool: database.runtimePool, origins, assetsDirectory: join(directory, 'media') });
    const url = `/v1/stores/${manifest.storeId}/orders`;
    const open = await app.inject({ method: 'POST', url: `/v1/stores/${manifest.storeId}/cashier/open`, headers: { ...headers, 'idempotency-key': randomUUID() }, payload: { opening_cents: '1000' } });
    assert.equal(open.statusCode, 201, open.body);
    const payload = { type: 'QUICK_SALE', lines: [{ menu_version_id: manifest.menuVersionId, menu_item_id: manifest.menuItemId, quantity: '1' }] };
    const key = randomUUID();
    const unauthenticated = await app.inject({ method: 'POST', url, headers: { origin: origins.operational, 'idempotency-key': randomUUID() }, payload });
    assert.equal(unauthenticated.statusCode, 401);
    const kitchen = access.native.kds;
    const denied = await app.inject({ method: 'POST', url, headers: { 'x-device-id': kitchen.deviceId, 'x-device-token': kitchen.enrollmentSecret, 'x-operator-token': kitchen.operatorToken, 'idempotency-key': randomUUID() }, payload });
    assert.equal(denied.statusCode, 403);
    assert.equal((await database.adminPool.query('SELECT count(*)::int AS n FROM edge_command_private.order_fence')).rows[0].n, 0, 'denied callers must not reserve a sale key');
    const sale = await app.inject({ method: 'POST', url, headers: { ...headers, 'idempotency-key': key }, payload });
    assert.equal(sale.statusCode, 201, sale.body);
    const retry = await app.inject({ method: 'POST', url, headers: { ...headers, 'idempotency-key': key }, payload });
    assert.equal(retry.statusCode, 201, retry.body);
    assert.equal(retry.json().id, sale.json().id);
    const login = await app.inject({ method: 'POST', url: '/v1/operational/login', headers: { 'x-device-id': proof.deviceId, 'x-device-token': proof.enrollmentSecret }, payload: { employee_id: manifest.employees.pdv.id, pin: access.employees.pdv.pin } });
    assert.equal(login.statusCode, 200, 'real Core login must succeed');
    const freshHeaders = { ...headers, 'x-operator-token': login.json().operator_token, 'idempotency-key': key };
    const blocked = await app.inject({ method: 'POST', url, headers: freshHeaders, payload });
    assert.equal(blocked.statusCode, 409, 'a new login must not delegate the original sale key');
    assert.equal(blocked.json().error.code, 'EDGE_COMMAND_SESSION_CHANGED');
    const orders = await database.adminPool.query('SELECT count(*)::int AS n FROM core_orders.orders WHERE store_id=$1', [manifest.storeId]);
    const receipts = await database.adminPool.query("SELECT count(*)::int AS n FROM core_orders.command_requests WHERE store_id=$1 AND command='CREATE_ORDER'", [manifest.storeId]);
    assert.equal(orders.rows[0].n, 1); assert.equal(receipts.rows[0].n, 1);
  } finally {
    await app?.close(); await database?.stop(); await rm(directory, { recursive: true, force: true });
  }
});
