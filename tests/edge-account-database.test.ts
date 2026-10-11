import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fictionalIssuer, fictionalSnapshot, sealFixture } from './support/edge-account/envelopes.js';
import { reserveAccountDirectory } from '../src/cloud/account.js';

test('PostgreSQL17 atomic account import preserves UUIDs, roles and exact scrypt hash; runtime remains unprivileged', { timeout: 120_000 }, async () => {
  await mkdir(resolve('.data'), { recursive: true });
  const dir = await mkdtemp(resolve('.data/edge-account-pg-'));
  let database: any;
  try {
    const module = await import(pathToFileURL(resolve('src/cloud/database.ts')).href);
    const issuer = await fictionalIssuer();
    const account = await reserveAccountDirectory({ dataDir: dir, trust: issuer.trust });
    const request = await account.createRequest();
    const { snapshot } = await fictionalSnapshot(request, issuer.trust.storeId);
    database = await module.openAccountDatabase({ account, port: 55492, databaseName: 'chefos_edge_test_account' });
    assert.match((await database.adminPool.query('SHOW server_version')).rows[0].server_version, /^17\./);
    assert.equal((await database.adminPool.query('SELECT count(*)::int AS n FROM core_migrations.applied')).rows[0].n, 46);
    const summary = await module.importAccountBundle(database, account, await sealFixture(issuer, request, snapshot));
    assert.equal(summary.store_id, snapshot.store.id); assert.equal(summary.employee_count, 1); assert.equal(summary.role_count, 1);
    const role = (await database.adminPool.query('SELECT id,store_id,name,permissions,denied_permissions,revision FROM core_workforce.roles')).rows[0];
    assert.deepEqual(role, snapshot.roles[0]);
    const employee = (await database.adminPool.query('SELECT id,person_id,store_id,role_id,name,matricula,status,revision FROM core_workforce.employees')).rows[0];
    for (const k of Object.keys(employee)) assert.equal(employee[k], (snapshot.employees[0] as any)[k]);
    assert.deepEqual((await database.adminPool.query('SELECT pin_hash,version FROM core_access_private.pins')).rows[0], { pin_hash: snapshot.employees[0].pin.hash, version: snapshot.employees[0].pin.version });
    assert.equal((await database.adminPool.query('SELECT count(*)::int AS n FROM core_attendance.punches')).rows[0].n, 0);
    assert.equal((await database.adminPool.query('SELECT count(*)::int AS n FROM core_access_private.sessions')).rows[0].n, 0);
    assert.equal(JSON.stringify(summary).includes('scrypt:'), false);
    await assert.rejects(database.runtimePool.query('SELECT * FROM core_access_private.pins'), { code: '42501' });
    await assert.rejects(database.runtimePool.query('SELECT * FROM edge_account_private.receipts'), { code: '42501' });
    await assert.rejects(database.runtimePool.query('SET ROLE chefos_edge_admin'), { code: '42501' });
    await database.stop(); database = await module.openAccountDatabase({ account, port: 55492, databaseName: 'chefos_edge_test_account' });
    assert.equal((await module.readAccountStatus(database, account)).store_id, snapshot.store.id);
    assert.equal((await database.adminPool.query('SELECT count(*)::int AS n FROM core_workforce.employees')).rows[0].n, 1);
  } finally { await database?.stop(); await rm(dir, { recursive: true, force: true }); }
});
