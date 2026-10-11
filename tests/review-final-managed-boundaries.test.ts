import test from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import { pathToFileURL } from 'node:url';
import { managedFixture, accountContext, installFixtureClock, expireFixtureClock, evidence, root } from './support/review-final-managed/fixture.mjs';

// Existing supported canonical confirmations, not added transaction syntax.
for (const [label, sql] of [['commit-work','COMMIT WORK;'],['commit-transaction','COMMIT TRANSACTION'],['end','END'],['end-work','END WORK;']]) {
  test('remaining canonical managed confirmation revalidates at expiry: ' + label, { timeout: 120000 }, async () => {
    const f = await managedFixture('canonical-' + label);
    try {
      const value = await f.bind();
      await installFixtureClock(f, value.issued_at);
      const client = await f.connect();
      await accountContext(client, value.owner.id);
      await client.query("UPDATE core_identity.accounts SET display_name='FICTIONAL canonical pending' WHERE id=$1", [value.owner.id]);
      const pending = (await client.query("SELECT display_name='FICTIONAL canonical pending' AS pending FROM core_identity.accounts WHERE id=$1", [value.owner.id])).rows[0].pending;
      await client.query('SET CONSTRAINTS ALL IMMEDIATE');
      await expireFixtureClock(f, value.offline_until);
      const result = await client.query(sql).then(() => ({ rejected: false, code: 'NONE' }), error => ({ rejected: true, code: error.message }));
      await client.query('ROLLBACK');
      const unchanged = (await f.database.adminPool.query('SELECT display_name=$2 AS unchanged FROM core_identity.accounts WHERE id=$1', [value.owner.id,value.owner.display_name])).rows[0].unchanged;
      await evidence('canonical-' + label + '-result', { validUpdatePending: pending, deferredChecksForcedEarly: true, rejected: result.rejected, code: result.code, accountUnchanged: unchanged });
      assert.equal(pending, true); assert.equal(result.rejected, true); assert.equal(result.code, 'EDGE_OFFLINE_GRANT_EXPIRED'); assert.equal(unchanged, true);
    } finally { await f.close(); }
  });
}

test('unchanged real Core withActor still commits valid effects and rolls back actual constraint errors through managed pool', { timeout: 120000 }, async () => {
  const f = await managedFixture('core-actor');
  try {
    const value = await f.bind();
    await installFixtureClock(f, value.issued_at);
    const { withActor }: { withActor<T>(pool: pg.Pool, actor: string, action: (client: pg.PoolClient) => Promise<T>): Promise<T> }
      = await import(pathToFileURL(root + '/.runtime/core/src/db/actor-transaction.ts').href);
    const pending = await withActor(f.database.runtimePool, value.owner.id, async client => {
      await client.query("UPDATE core_identity.accounts SET display_name='FICTIONAL real Core actor' WHERE id=$1", [value.owner.id]);
      return (await client.query("SELECT display_name='FICTIONAL real Core actor' AS changed FROM core_identity.accounts WHERE id=$1", [value.owner.id])).rows[0].changed;
    });
    const persisted = (await f.database.adminPool.query("SELECT display_name='FICTIONAL real Core actor' AS changed FROM core_identity.accounts WHERE id=$1", [value.owner.id])).rows[0].changed;
    await assert.rejects(withActor(f.database.runtimePool, value.owner.id, async client => {
      await client.query('UPDATE core_identity.accounts SET email_verified=false WHERE id=$1', [value.owner.id]);
    }), { code: '23514' });
    const verified = (await f.database.adminPool.query('SELECT email_verified FROM core_identity.accounts WHERE id=$1', [value.owner.id])).rows[0].email_verified;
    await evidence('real-core-actor-result', { readonlyBaselineCoreCommand: true, pending, persisted, realConstraintRejected: true, failedEffectRolledBack: verified, noHTTP: true });
    assert.equal(pending, true); assert.equal(persisted, true); assert.equal(verified, true);
  } finally { await f.close(); }
});
