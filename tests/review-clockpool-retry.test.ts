import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { attachOfflineGrantClock } from '../src/cloud/runtime.js';
import type { AccountDatabase } from '../src/cloud/database.js';

// Logic-only supplemental coverage: real pg Pool instances, no database connection.
// The native server/PostgreSQL retry proof remains review-cleanup-clockpool.test.ts.
for (const mode of ['rejected-promise', 'synchronous-throw'] as const) {
  test(`clock pool ${mode}: concurrent shutdown shares failure, retry closes once, success stays memoized`, { timeout: 10_000 }, async t => {
    const runtimePool = new pg.Pool();
    const nativeEnd = pg.Pool.prototype.end as (this: pg.Pool) => Promise<void>;
    const failure = new Error(`REVIEW_CLOCK_POOL_${mode}`);
    let announceStarted!: () => void;
    const started = new Promise<void>(resolve => { announceStarted = resolve; });
    let rejectEnd: ((error: Error) => void) | undefined;
    const rejectedEnd = mode === 'rejected-promise'
      ? new Promise<void>((_resolve, reject) => { rejectEnd = reject; }) : undefined;
    let clockPool: pg.Pool | undefined;
    let clockEndCalls = 0;
    let underlyingStopCalls = 0;
    const database: AccountDatabase = {
      adminPool: runtimePool, migrationPool: runtimePool, runtimePool,
      connectionStrings: {
        admin: 'postgresql://127.0.0.1:55495/chefos_edge_test_account_clockpool_logic',
        migration: 'postgresql://127.0.0.1:55495/chefos_edge_test_account_clockpool_logic',
        runtime: 'postgresql://127.0.0.1:55495/chefos_edge_test_account_clockpool_logic',
      },
      async stop() { assert.equal(this, database); underlyingStopCalls++; },
    };
    t.mock.method(pg.Pool.prototype, 'end', function (this: pg.Pool) {
      assert.notEqual(this, runtimePool, 'only the auxiliary clock pool is fault-injected');
      clockPool ??= this;
      assert.equal(this, clockPool);
      clockEndCalls++;
      if (clockEndCalls === 1) {
        announceStarted();
        if (mode === 'synchronous-throw') throw failure;
        return rejectedEnd!;
      }
      return nativeEnd.call(this);
    });
    attachOfflineGrantClock(database);
    try {
      const first = Promise.allSettled([database.stop(), database.stop()]);
      await started;
      assert.equal(clockEndCalls, 1, 'concurrent callers share even a synchronous end failure');
      rejectEnd?.(failure);
      const firstResults = await first;
      assert.equal(firstResults.every(result => result.status === 'rejected' && result.reason === failure), true);
      assert.equal(underlyingStopCalls, 2, 'underlying stop remains in finally for each caller');
      await Promise.all([database.stop(), database.stop()]);
      assert.equal(clockEndCalls, 2, 'only the failed auxiliary end is retried, once');
      assert.equal(clockPool?.ended, true, 'retry reaches the native pg Pool end');
      assert.equal(underlyingStopCalls, 4);
      await database.stop();
      assert.equal(clockEndCalls, 2, 'successful clock end is not called again');
      assert.equal(underlyingStopCalls, 5, 'cached clock success never bypasses underlying stop');
      t.diagnostic(JSON.stringify({ mode, proof: 'logic-only-real-pg-Pool-no-connect', clockEndCalls, underlyingStopCalls, sharedFailure: true, nativePoolClosed: clockPool?.ended, successMemoized: true }));
    } finally {
      rejectEnd?.(failure);
      if (clockPool && !clockPool.ended) await nativeEnd.call(clockPool);
      await nativeEnd.call(runtimePool);
      t.mock.restoreAll();
    }
  });
}
