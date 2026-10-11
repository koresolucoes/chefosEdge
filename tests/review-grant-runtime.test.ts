import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createBoundCore, createInitialPairing } from '../src/cloud/runtime.js';
import { reviewFixture, accountContext, evidence } from './support/review-grant/fixture.js';

test('managed Core entrypoint uses real pairing without sessions/PIN reset/CLOCK_IN; runtime privilege boundary stays closed', { timeout: 120_000 }, async () => {
  const f = await reviewFixture('runtime');
  let app: Awaited<ReturnType<typeof createBoundCore>> | undefined;
  try {
    await f.bind();
    const origins = { management: 'https://localhost:4830', operational: 'https://localhost:4831' };
    app = await createBoundCore({ database: f.database, account: f.account, origins, assetsDirectory: join(f.directory,'media') });
    const pairing = await createInitialPairing(f.database,f.account,origins.operational);
    assert.equal(pairing.transport, 'WEB'); assert.equal(pairing.operational_profile, 'TIMECLOCK');
    assert.equal((await createInitialPairing(f.database,f.account,origins.operational)).pairing_id, pairing.pairing_id);
    assert.equal((await app.inject({ url: '/v1/identity/context' })).statusCode, 401, 'no forged human management');
    const role = (await f.database.runtimePool.query(`SELECT session_user='chefos_edge_runtime' AS runtime,
      NOT(rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls) AS restricted,
      NOT pg_has_role(current_user,'chefos_edge_account_owner','MEMBER') AS not_clock_owner,
      NOT has_function_privilege(current_user,'edge_account_private.observe_clock(timestamptz,uuid,boolean)','EXECUTE') AS no_clock_execute,
      NOT has_function_privilege(current_user,'edge_account_private.grant_now()','EXECUTE') AS no_clock_override,
      NOT has_table_privilege(current_user,'edge_account_private.clock_state','SELECT,INSERT,UPDATE,DELETE') AS no_clock_table
      FROM pg_roles WHERE rolname=current_user`)).rows[0];
    for (const safe of Object.values(role)) assert.equal(safe, true);
    for (const query of [
      'SELECT * FROM edge_account_private.clock_state',
      'UPDATE edge_account_private.clock_state SET last_seen_at=clock_timestamp()',
      'SELECT edge_account_private.observe_clock(NULL,NULL,false)',
      'SELECT * FROM edge_account_private.binding',
      'SELECT * FROM edge_account_private.receipts',
      'SELECT * FROM core_access_private.pins',
      'SET ROLE chefos_edge_account_owner',
    ]) await assert.rejects(f.database.runtimePool.query(query), { code: '42501' });
    const counts = (await f.database.adminPool.query(`SELECT
      (SELECT count(*)::int FROM core_access_private.sessions) AS sessions,
      (SELECT count(*)::int FROM core_attendance.punches) AS punches,
      (SELECT count(*)::int FROM core_devices.pairings) AS pairings`)).rows[0];
    assert.equal(counts.sessions, 0); assert.equal(counts.punches, 0); assert.equal(counts.pairings, 1);
    const callback = await new Promise<number>((resolve,reject) => f.database.runtimePool.query('SELECT $1::int AS n',[23],(error,result) => error ? reject(error) : resolve(result.rows[0].n)));
    assert.equal(callback, 23);
    const client = await f.database.runtimePool.connect();
    try {
      const results = await Promise.all([client.query({text:'SELECT $1::int AS n',values:[1]}),client.query('SELECT $1::int AS n',[2])]);
      assert.deepEqual(results.map(result => result.rows[0].n), [1,2]);
    } finally { client.release(); }
    await evidence('runtime-boundary', { officialPairingCreated: true, existingPairingReused: true, humanManagementUnauthorized: true,
      runtimeRestricted: true, runtimeNoClockPrivileges: true, callbackAndQueuedConfigQueriesSupported: true, sessions: counts.sessions, punches: counts.punches, pairings: counts.pairings });
  } finally { await app?.close(); await f.close(); }
});

test('clock observer outage stops COMMIT before forwarding; ROLLBACK is still available', { timeout: 120_000 }, async () => {
  const f = await reviewFixture('observer-outage');
  const runtime = await f.database.runtimePool.connect();
  try {
    const value = await f.bind();
    await accountContext(runtime, value.owner.id);
    await runtime.query("UPDATE core_identity.accounts SET display_name='FICTIONAL uncommitted outage effect' WHERE id=$1",[value.owner.id]);
    await f.database.adminPool.query('DROP FUNCTION edge_account_private.observe_clock(timestamptz,uuid,boolean)');
    await assert.rejects(runtime.query('COMMIT'), { code: 'EDGE_OFFLINE_GRANT_UNAVAILABLE' });
    await runtime.query('ROLLBACK');
    const unchanged = (await f.database.adminPool.query('SELECT display_name=$2 AS unchanged FROM core_identity.accounts WHERE id=$1',[value.owner.id,value.owner.display_name])).rows[0].unchanged;
    assert.equal(unchanged,true);
    await evidence('observer-outage', { commitRefusedBeforeForwarding: true, rollbackSucceeded: true, accountUnchanged: unchanged });
  } finally { await runtime.query('ROLLBACK').catch(() => {}); runtime.release(); await f.close(); }
});
