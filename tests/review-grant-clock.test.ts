import test from 'node:test';
import assert from 'node:assert/strict';
import { assertOfflineGrant } from '../src/cloud/grant.js';
import { reviewFixture, accountContext, evidence } from './support/review-grant/fixture.js';
import { installFixtureClock, fixtureClock } from './support/review-grant/clock.js';

test('observed expiry survives the rejected transaction; backwards fixture time cannot revive the grant', { timeout: 120_000 }, async () => {
  const f = await reviewFixture('expiry-latch');
  try {
    const value = await f.bind();
    await installFixtureClock(f, value.issued_at);
    await assertOfflineGrant(f.database.runtimePool);
    await fixtureClock(f, value.offline_until, 1);
    await assert.rejects(assertOfflineGrant(f.database.runtimePool), { code: 'EDGE_OFFLINE_GRANT_EXPIRED' });
    await fixtureClock(f, value.issued_at, 120);
    const result = await assertOfflineGrant(f.database.runtimePool).then(() => ({ rejected: false, code: '' }), error => ({ rejected: true, code: error.code as string }));
    await evidence('expiry-latch-result', { observedExpiryRejected: true, fixtureClockOnly: true, backwardsRejected: result.rejected, code: result.code });
    assert.equal(result.rejected, true, 'rollback of the rejected command must not erase the expiry observation');
    assert.equal(['EDGE_CLOCK_ROLLBACK', 'EDGE_OFFLINE_GRANT_EXPIRED'].includes(result.code), true);
    const durable = (await f.database.adminPool.query(`SELECT last_seen_at>$1::timestamptz AS retained,
      expired_request_id=$2::uuid AS latched FROM edge_account_private.clock_state`, [value.offline_until,value.request_id])).rows[0];
    assert.equal(durable.retained, true); assert.equal(durable.latched, true);
    await f.restart();
    await installFixtureClock(f, value.issued_at, 120);
    await assert.rejects(assertOfflineGrant(f.database.runtimePool), { code: 'EDGE_CLOCK_ROLLBACK' });
    await evidence('expiry-latch-native-durability', { expirationSampleRetained: durable.retained, expiredRequestLatched: durable.latched, backwardsAfterNativeRestartRejected: true });
  } finally { await f.close(); }
});

test('failed real Core constraint rolls back account/binding but not independent temporal observations', { timeout: 120_000 }, async () => {
  const f = await reviewFixture('failed-command');
  const runtime = await f.database.runtimePool.connect();
  try {
    const value = await f.bind();
    await installFixtureClock(f, value.issued_at);
    await assertOfflineGrant(f.database.runtimePool);
    await accountContext(runtime, value.owner.id);
    await fixtureClock(f, value.issued_at, 120.0007);
    // A real Core CHECK fails after the grant guard. PostgreSQL rolls back the guard's own binding update.
    await assert.rejects(runtime.query('UPDATE core_identity.accounts SET email_verified=false WHERE id=$1', [value.owner.id]), { code: '23514' });
    await runtime.query('ROLLBACK');
    const state = (await f.database.adminPool.query(`SELECT
      (SELECT email_verified FROM core_identity.accounts WHERE id=$1) AS account_kept,
      b.last_seen_at<$2::timestamptz+interval '120 seconds' AS binding_rolled_back,
      w.last_seen_at=$2::timestamptz+interval '120.0007 seconds' AS observation_retained,
      w.last_seen_at>date_trunc('milliseconds',w.last_seen_at) AS microseconds_retained
      FROM edge_account_private.binding b CROSS JOIN edge_account_private.clock_state w`, [value.owner.id,value.issued_at])).rows[0];
    assert.equal(state.account_kept, true); assert.equal(state.binding_rolled_back, true);
    assert.equal(state.observation_retained, true); assert.equal(state.microseconds_retained, true);
    await fixtureClock(f, value.issued_at, 120.0005);
    await assert.rejects(assertOfflineGrant(f.database.runtimePool), { code: 'EDGE_CLOCK_ROLLBACK' });
    await evidence('failed-command-result', { actualCoreConstraintFailed: true, accountKept: state.account_kept, bindingObservationRolledBack: state.binding_rolled_back, independentObservationRetained: state.observation_retained, microsecondsRetained: state.microseconds_retained, subMillisecondRollbackRejected: true });
  } finally {
    await runtime.query('ROLLBACK').catch(() => {}); runtime.release(); await f.close();
  }
});

test('independent observer retains the exact rejected SQL sample even when its own fixture clock is earlier', { timeout: 120_000 }, async () => {
  const f = await reviewFixture('sql-sample');
  const runtime = await f.database.runtimePool.connect();
  try {
    const value = await f.bind();
    await installFixtureClock(f, value.issued_at);
    await assertOfflineGrant(f.database.runtimePool);
    await accountContext(runtime, value.owner.id);
    // Only this SQL fixture transaction sees expiry; the Edge observer connection still sees +60s.
    await runtime.query("SELECT set_config('review_grant.fixture_clock',($1::timestamptz+interval '1.0007 seconds')::text,true)", [value.offline_until]);
    await assert.rejects(runtime.query('SELECT edge_account_private.require_grant()'), { message: 'EDGE_OFFLINE_GRANT_EXPIRED' });
    await runtime.query('ROLLBACK');
    const retained = (await f.database.adminPool.query(`SELECT last_seen_at=$1::timestamptz+interval '1.0007 seconds' AS precise,
      expired_request_id=$2::uuid AS latched FROM edge_account_private.clock_state`, [value.offline_until,value.request_id])).rows[0];
    assert.equal(retained.precise, true); assert.equal(retained.latched, true);
    await fixtureClock(f, value.issued_at, 120);
    await assert.rejects(assertOfflineGrant(f.database.runtimePool), { code: 'EDGE_CLOCK_ROLLBACK' });
    await evidence('sql-sample-result', { mainTransactionExpiryRejected: true, observerOwnClockEarlier: true, exactRejectedSqlSampleRetained: retained.precise, expiredRequestLatched: retained.latched, backwardsRejected: true });
  } finally {
    await runtime.query('ROLLBACK').catch(() => {}); runtime.release(); await f.close();
  }
});
