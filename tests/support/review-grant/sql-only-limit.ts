import assert from 'node:assert/strict';
import { reviewFixture, evidence } from './fixture.js';
import { installFixtureClock, fixtureClock } from './clock.js';

// Characterization, NOT a security acceptance test. Unmanaged SQL has no independent transaction owner.
const f = await reviewFixture('sql-only-limit');
const runtime = await f.rawRuntime();
try {
  const value = await f.bind();
  await installFixtureClock(f,value.issued_at);
  await runtime.query('BEGIN'); await runtime.query('SELECT edge_account_private.require_grant()'); await runtime.query('COMMIT');
  await fixtureClock(f,value.offline_until,1);
  const rejected = await runtime.query('SELECT edge_account_private.require_grant()').then(() => false,error => error.message === 'EDGE_OFFLINE_GRANT_EXPIRED');
  assert.equal(rejected,true);
  const state = (await f.database.adminPool.query(`SELECT last_seen_at>$1::timestamptz AS retained,
    coalesce(expired_request_id=$2::uuid,false) AS latched FROM edge_account_private.clock_state`,[value.offline_until,value.request_id])).rows[0];
  await fixtureClock(f,value.issued_at,120);
  const reauthorized = await runtime.query('SELECT edge_account_private.require_grant() AS allowed').then(result => result.rows[0].allowed,error => { throw new Error('SQL_ONLY_LIMIT_CHARACTERIZATION_CHANGED_' + error.code); });
  assert.equal(state.retained,false); assert.equal(state.latched,false); assert.equal(reauthorized,true);
  const facts = { expiryRejected: true, expiredSampleDurableInSqlOnly: state.retained, expiredLatchInSqlOnly: state.latched,
    rawSqlReauthorizedAfterFixtureClockBackwards: reauthorized, clockOnlyFixture: true, runtimePrivilegesNotWidened: true,
    unmanagedSqlDurabilityBlocker: true,
    requiredArchitecture: 'Use the managed runtime pool: a separate restricted Edge clock transaction commits observations before forwarding and after SQL errors; an aborting PostgreSQL trigger cannot COMMIT its own autonomous observation.' };
  await evidence('sql-only-architecture-limit', facts);
  console.log(JSON.stringify(facts,null,2));
} finally { await runtime.query('ROLLBACK').catch(() => {}); await f.close(); }
