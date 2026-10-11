import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewFixture, accountContext, waitExpired, evidence } from './support/review-grant/fixture.js';
import { installFixtureClock, fixtureClock } from './support/review-grant/clock.js';

test('grant checked at real COMMIT rolls back an earlier valid account UPDATE', { timeout: 120_000 }, async () => {
  const f = await reviewFixture('commit');
  const runtime = await f.rawRuntime();
  try {
    const value = await f.bind(25);
    await accountContext(runtime, value.owner.id);
    await runtime.query("UPDATE core_identity.accounts SET display_name='FICTIONAL pending valid effect' WHERE id=$1", [value.owner.id]);
    const pending = (await runtime.query("SELECT display_name='FICTIONAL pending valid effect' AS changed FROM core_identity.accounts WHERE id=$1", [value.owner.id])).rows[0].changed;
    assert.equal(pending, true, 'the valid UPDATE must execute before expiry');
    await waitExpired(f);
    const result = await runtime.query('COMMIT').then(() => ({ rejected: false, code: '' }), (error: Error) => ({ rejected: true, code: error.message }));
    await runtime.query('ROLLBACK');
    const unchanged = (await f.database.adminPool.query('SELECT display_name=$2 AS unchanged FROM core_identity.accounts WHERE id=$1', [value.owner.id, value.owner.display_name])).rows[0].unchanged;
    await evidence('commit-result', { validEffectPending: pending, jwtExpiryObserved: true, commitRejected: result.rejected, code: result.code, accountUnchanged: unchanged });
    assert.equal(result.rejected, true, 'COMMIT must reject a grant that expired since the UPDATE');
    assert.equal(result.code, 'EDGE_OFFLINE_GRANT_EXPIRED');
    assert.equal(unchanged, true, 'the deferred check must roll back the whole transaction');
  } finally {
    await runtime.query('ROLLBACK').catch(() => {});
    await f.close();
  }
});

test('managed COMMIT revalidates grant even if the caller forced deferred checks early', { timeout: 120_000 }, async () => {
  const f = await reviewFixture('early-check');
  const runtime = await f.database.runtimePool.connect();
  try {
    const value = await f.bind();
    await installFixtureClock(f, value.issued_at);
    await accountContext(runtime, value.owner.id);
    await runtime.query("UPDATE core_identity.accounts SET display_name='FICTIONAL early checked effect' WHERE id=$1",[value.owner.id]);
    await runtime.query('SET CONSTRAINTS ALL IMMEDIATE');
    await fixtureClock(f, value.offline_until, 1);
    const result = await runtime.query('COMMIT').then(() => ({ rejected:false,code:'' }), error => ({ rejected:true,code:error.message as string }));
    await runtime.query('ROLLBACK');
    const unchanged = (await f.database.adminPool.query('SELECT display_name=$2 AS unchanged FROM core_identity.accounts WHERE id=$1',[value.owner.id,value.owner.display_name])).rows[0].unchanged;
    await evidence('early-check-result', { constraintsCheckedEarly:true, commitRejected:result.rejected,code:result.code,accountUnchanged:unchanged });
    assert.equal(result.rejected,true,'early SET CONSTRAINTS must not bypass the managed COMMIT guard');
    assert.equal(result.code,'EDGE_OFFLINE_GRANT_EXPIRED');
    assert.equal(unchanged,true);
  } finally { await runtime.query('ROLLBACK').catch(() => {});runtime.release();await f.close(); }
});
