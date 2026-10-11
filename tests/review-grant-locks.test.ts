import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewFixture, accountContext, waitBlocked, waitExpired, evidence } from './support/review-grant/fixture.js';

test('grant revalidates after a real account row lock; expiry prevents the effect and COMMIT', { timeout: 120_000 }, async () => {
  const f = await reviewFixture('row-lock');
  const lock = await f.database.adminPool.connect();
  const runtime = await f.rawRuntime();
  try {
    const value = await f.bind(25);
    await lock.query('BEGIN');
    await lock.query('SELECT 1 FROM core_identity.accounts WHERE id=$1 FOR UPDATE', [value.owner.id]);
    await accountContext(runtime, value.owner.id);
    const pid = (await runtime.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const effect = runtime.query("UPDATE core_identity.accounts SET display_name='FICTIONAL forbidden late effect' WHERE id=$1", [value.owner.id])
      .then(() => ({ rejected: false, code: '' }), (error: Error) => ({ rejected: true, code: error.message }));
    await waitBlocked(f, pid);
    await waitExpired(f);
    await evidence('row-lock-observed', { rowLockWait: true, jwtExpiryObserved: true });
    await lock.query('ROLLBACK');
    const result = await effect;
    if (!result.rejected) await runtime.query('COMMIT');
    else await runtime.query('ROLLBACK');
    const unchanged = (await f.database.adminPool.query('SELECT display_name=$2 AS unchanged FROM core_identity.accounts WHERE id=$1', [value.owner.id, value.owner.display_name])).rows[0].unchanged;
    await evidence('row-lock-result', { rejected: result.rejected, code: result.code, accountUnchanged: unchanged });
    assert.equal(result.rejected, true, 'the pre-statement check must not authorize an effect after the row lock expires');
    assert.equal(result.code, 'EDGE_OFFLINE_GRANT_EXPIRED');
    assert.equal(unchanged, true, 'expiry must leave the account unchanged');
  } finally {
    await runtime.query('ROLLBACK').catch(() => {});
    await lock.query('ROLLBACK'); lock.release();
    await f.close();
  }
});
