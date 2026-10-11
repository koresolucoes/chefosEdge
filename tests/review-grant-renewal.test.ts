import test from 'node:test';
import assert from 'node:assert/strict';
import { importAccountBundle } from '../src/cloud/database.js';
import { reviewFixture, accountContext, until, evidence } from './support/review-grant/fixture.js';

test('legitimate grant renewal samples SQL time after a concurrent runtime effect releases binding', { timeout: 120_000 }, async () => {
  const f = await reviewFixture('renewal');
  const runtime = await f.database.runtimePool.connect();
  try {
    const original = await f.bind();
    const request = await f.account.createRequest(), renewed = structuredClone(original);
    Object.assign(renewed, { request_id: request.request_id, nonce: request.nonce, issued_at: new Date().toISOString(), import_until: request.expires_at, offline_until: new Date(Date.now() + 7200_000).toISOString() });
    const bundle = await f.seal(request, renewed);
    await accountContext(runtime, original.owner.id);
    await runtime.query('SELECT edge_account_private.require_grant()');
    const pid = (await runtime.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const imported = importAccountBundle(f.database, f.account, bundle).then(() => ({ committed: true, code: '' }), error => ({ committed: false, code: error.code as string }));
    await until(async () => (await f.database.adminPool.query('SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS blocked', [pid])).rows[0].blocked, 'REVIEW_GRANT_RENEWAL_LOCK_WAIT_NOT_OBSERVED');
    await runtime.query("UPDATE core_identity.accounts SET display_name='FICTIONAL concurrent owner activity' WHERE id=$1", [original.owner.id]);
    await runtime.query('COMMIT');
    const result = await imported;
    const facts = (await f.database.adminPool.query(`SELECT
      (SELECT count(*)::int FROM edge_account_private.receipts) AS receipts,
      (SELECT request_id=$1 FROM edge_account_private.binding) AS renewed,
      (SELECT display_name='FICTIONAL concurrent owner activity' FROM core_identity.accounts WHERE id=$2) AS activity_kept,
      (SELECT count(*)::int FROM core_workforce.employees) AS employees`, [request.request_id, original.owner.id])).rows[0];
    await evidence('renewal-result', { bindingLockWait: true, concurrentActivityKept: facts.activity_kept, renewed: facts.renewed, committed: result.committed, code: result.code, receipts: facts.receipts, employees: facts.employees });
    assert.equal(result.committed, true, 'a forward-moving clock after binding lock wait must not be rejected as rollback');
    assert.equal(facts.renewed, true);
    assert.equal(facts.receipts, 2);
    assert.equal(facts.activity_kept, true);
    assert.equal(facts.employees, 1, 'grant renewal does not re-materialize employees');
  } finally {
    await runtime.query('ROLLBACK').catch(() => {}); runtime.release();
    await f.close();
  }
});
