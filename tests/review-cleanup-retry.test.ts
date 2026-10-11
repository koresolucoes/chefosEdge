import test from 'node:test';
import assert from 'node:assert/strict';
import { exec, node, assertFree } from './support/review-files/helpers.js';

for (const mode of ['success', 'pool', 'pgctl', 'pgctl-success-without-stop', 'server-app', 'server-pool']) {
  test(`native shutdown ${mode}: failed resources remain retryable until process exit is confirmed`, { timeout: 150_000 }, async t => {
    await assertFree([55495, ...(mode.startsWith('server-') ? [4840, 4841, 4842, 4843, 4844] : [])]);
    const result = await exec(node, ['--experimental-test-module-mocks', '--disable-warning=ExperimentalWarning', '--import', 'tsx', 'tests/support/review-files/cleanup-probe.mjs', mode], { windowsHide: true, timeout: 135_000, maxBuffer: 1024 * 1024 });
    const facts = JSON.parse(result.stdout.trim());
    t.diagnostic(JSON.stringify(facts));
    assert.equal(facts.ready, true, 'real PostgreSQL is ready');
    if (mode === 'success') {
      assert.equal(facts.firstRejected, false);
      assert.equal(facts.afterFailureRunning, false);
    } else {
      assert.equal(facts.firstRejected, true, 'concurrent callers see the same failed cleanup attempt');
      assert.equal(facts.afterFailureRunning, mode !== 'server-app', 'Pool/pg_ctl failure leaves own PostgreSQL running; failed app callback is independently retried');
    }
    assert.equal(facts.afterFailureDataPreserved, true);
    assert.equal(facts.retryResolved, true, 'retry is not a memoized rejection');
    assert.equal(facts.retryStopped, true, 'retry confirms pg_ctl status, own PID exit and free port');
    assert.equal(facts.fallbackRequired, false, 'production helper completes cleanup without test rescue');
    assert.equal(facts.callbackCounts.adminPool, 1, 'successful pools are not ended again');
    assert.equal(facts.callbackCounts.migrationPool, 1);
    assert.equal(facts.callbackCounts.runtimePool, mode === 'pool' || mode === 'server-pool' ? 2 : 1, 'failed pool is retried exactly once');
    assert.equal(facts.cleanupConfirmed, true);
    assert.equal(facts.fixtureLocksRemoved, true);
    assert.equal(facts.dataPreservedAfterStop, true, 'shutdown preserves settings and cluster marker');
    if (mode === 'server-app') assert.equal(facts.appCloseCalls, 2, 'failed app callback is retained, successful DB callback is not replayed');
    await assertFree([55495, ...(mode.startsWith('server-') ? [4840, 4841, 4842, 4843, 4844] : [])]);
  });
}
