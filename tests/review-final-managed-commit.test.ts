import test from 'node:test';
import assert from 'node:assert/strict';
import { managedFixture, accountContext, installFixtureClock, expireFixtureClock, evidence } from './support/review-final-managed/fixture.mjs';

const variants = [
  ['canonical', 'COMMIT'],
  ['end-transaction', 'END TRANSACTION;'],
  ['trailing-comment', 'COMMIT /* final managed */'],
  ['leading-comment', '/* final managed */ COMMIT'],
  ['line-comment', '-- final managed\nCOMMIT'],
  ['chain', 'COMMIT AND CHAIN'],
  ['no-chain', 'COMMIT WORK AND NO CHAIN'],
  ['multi-sql', 'COMMIT; SELECT 1'],
  ['end-comment', 'END /* final managed */ WORK'],
  ['preceded-sql', 'SELECT 1; COMMIT'],
];
for (const [label, sql] of variants) {
  test('managed expired transaction cannot persist through ' + label, { timeout: 120000 }, async () => {
    const f = await managedFixture('commit-' + label);
    try {
      const value = await f.bind();
      await installFixtureClock(f, value.issued_at);
      const runtime = await f.connect();
      await accountContext(runtime, value.owner.id);
      await runtime.query("UPDATE core_identity.accounts SET display_name='FICTIONAL final pending effect' WHERE id=$1", [value.owner.id]);
      const pending = (await runtime.query("SELECT display_name='FICTIONAL final pending effect' AS changed FROM core_identity.accounts WHERE id=$1", [value.owner.id])).rows[0].changed;
      assert.equal(pending, true, 'valid real UPDATE must run before expiry');
      await runtime.query('SET CONSTRAINTS ALL IMMEDIATE');
      await expireFixtureClock(f, value.offline_until);
      const expired = (await f.database.adminPool.query("SELECT edge_account_private.grant_now()>=date_trunc('second',offline_until) AS expired FROM edge_account_private.binding")).rows[0].expired;
      assert.equal(expired, true, 'only the own fixture clock expires this grant');
      const result = await runtime.query(sql).then(() => ({ rejected: false, code: 'NONE' }), error => ({ rejected: true, code: error.message }));
      await runtime.query('ROLLBACK');
      const persisted = (await f.database.adminPool.query("SELECT display_name='FICTIONAL final pending effect' AS persisted,display_name=$2 AS unchanged FROM core_identity.accounts WHERE id=$1", [value.owner.id, value.owner.display_name])).rows[0];
      await evidence('commit-' + label + '-result', { validUpdatePending: pending, constraintsCheckedEarly: true, fixtureOnlyExpiry: expired, commitRejected: result.rejected, code: result.code, effectPersisted: persisted.persisted, accountUnchanged: persisted.unchanged, managedRuntimePool: true, realPostgreSQL: true, httpExploitClaimed: false });
      assert.equal(persisted.unchanged, true, 'expired managed confirmation must not persist the Core account UPDATE');
      assert.equal(result.rejected, true, 'accepted confirmation must revalidate or explicitly refuse before forwarding');
      assert.equal(['EDGE_OFFLINE_GRANT_EXPIRED', 'EDGE_GRANT_QUERY_UNSUPPORTED'].includes(result.code), true);
    } finally { await f.close(); }
  });
}
