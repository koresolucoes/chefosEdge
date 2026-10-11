import test from 'node:test';
import assert from 'node:assert/strict';
import { exec, node, assertFree } from './support/review-files/helpers.js';

test('new sibling clock pool failure must not permanently poison account server cleanup', { timeout: 150_000 }, async t => {
  await assertFree([55495, 4840, 4841, 4842, 4843, 4844]);
  const result = await exec(node, ['--experimental-test-module-mocks', '--disable-warning=ExperimentalWarning', '--import', 'tsx', 'tests/support/review-files/cleanup-probe.mjs', 'server-clockpool'], { windowsHide: true, timeout: 135_000, maxBuffer: 1024 * 1024 });
  const facts = JSON.parse(result.stdout.trim()); t.diagnostic(JSON.stringify(facts));
  assert.equal(facts.ready, true);
  assert.equal(facts.firstRejected, true, 'actual auxiliary pool end failure is injected');
  assert.equal(facts.afterFailureRunning, false, 'underlying native database still finishes its own shutdown');
  assert.equal(facts.afterFailureDataPreserved, true);
  assert.equal(facts.retryResolved, true, 'failed auxiliary pool promise must reset for a controlled retry');
  assert.equal(facts.clockEndCalls, 2, 'only the failed auxiliary pool is retried');
  assert.equal(facts.clockPoolClosedBeforeRescue, true);
  assert.equal(facts.fallbackRequired, false, 'no harness rescue of auxiliary pool');
  assert.equal(facts.cleanupConfirmed, true);
  assert.equal(facts.dataPreservedAfterStop, true);
  await assertFree([55495, 4840, 4841, 4842, 4843, 4844]);
});
