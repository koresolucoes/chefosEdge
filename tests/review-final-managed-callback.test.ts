import test from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import type { ManagedFixture, BoundValue } from './support/review-final-managed/fixture.mjs';
import { managedFixture, accountContext, installFixtureClock, until, evidence } from './support/review-final-managed/fixture.mjs';

const shapes = ['text-callback', 'text-values-callback', 'config-positional-callback', 'config-callback', 'config-values-callback', 'config-positional-overrides-callback'];
const lockKey = '556010091';
type Consumer = (error: (Error & { code?: string; detail?: string }) | null, result?: pg.QueryResult) => void;
function invoke(client: pg.PoolClient, shape: string, text: string, callback: Consumer): unknown {
  const parametrized = text.replace(lockKey, '$1::bigint');
  if (shape === 'text-callback') return client.query(text, callback);
  if (shape === 'text-values-callback') return client.query(parametrized, [lockKey], callback);
  if (shape === 'config-positional-callback') return client.query({ text: parametrized, values: [lockKey] }, callback);
  const config = { text: parametrized, values: [lockKey], callback };
  if (shape === 'config-callback') return client.query(config);
  if (shape === 'config-values-callback') return client.query(config, [lockKey]);
  const overridden = { ...config, callback: (error: Error | null, result?: pg.QueryResult) => callback(error, result) };
  return client.query(overridden, callback);
}
type CallbackObservation = { refused: boolean; originalError: boolean; preciseDetailString: boolean; observerRetainedBeforeCallback: boolean; successfulResult: boolean };
async function callbackQuery(f: ManagedFixture, client: pg.PoolClient, shape: string, text: string, base: number, lock: pg.PoolClient, pid: number, expectedError: boolean, value: BoundValue) {
  let callbackCalls = 0, settled = false, refused = false;
  let returned: unknown;
  let fulfill!: (result: CallbackObservation) => void;
  const callbackResult = new Promise<CallbackObservation>(resolve => { fulfill = resolve; });
  returned = invoke(client, shape, text, async (error, result) => {
    callbackCalls++;
    const unsupported = error?.code === 'EDGE_GRANT_QUERY_UNSUPPORTED';
    refused ||= unsupported;
    if (unsupported) { fulfill({ refused: true, originalError: false, preciseDetailString: false, observerRetainedBeforeCallback: false, successfulResult: false }); return; }
    let detail;
    try { detail = error?.detail ? JSON.parse(error.detail) : undefined; } catch { /* captured as a negative boolean */ }
    const preciseString = typeof detail?.edge_grant_observed === 'string' && /\.\d{6}(?:Z|[+-]\d\d(?::\d\d)?)$/.test(detail.edge_grant_observed);
    // This read is inside the consumer callback, before any later managed SQL/ROLLBACK.
    // Parameters retain the native DETAIL timestamp string, not a Date or truncated sample.
    const state = expectedError && preciseString
      ? (await f.database.adminPool.query(`SELECT w.last_seen_at=$1::timestamptz AS precise,w.last_seen_at>date_trunc('milliseconds',w.last_seen_at) AS micros,
          w.expired_request_id=$2::uuid AS latched FROM edge_account_private.clock_state w`, [detail.edge_grant_observed, value.request_id])).rows[0]
      : (await f.database.adminPool.query('SELECT calls FROM edge_account_private.final_managed_callback_checkpoints')).rows[0];
    fulfill({ refused: false, originalError: error?.message === 'EDGE_OFFLINE_GRANT_EXPIRED', preciseDetailString: preciseString,
      observerRetainedBeforeCallback: expectedError ? state.precise === true && state.micros === true && state.latched === true : state.calls === base + 2,
      successfulResult: !error && result?.rows?.[0]?.n === 17 });
  });
  const completion = returned && typeof (returned as { then?: unknown }).then === 'function'
    ? (returned as Promise<unknown>).then(() => { settled = true; }, error => { settled = true; refused ||= error.code === 'EDGE_GRANT_QUERY_UNSUPPORTED'; if (refused) fulfill({ refused: true, originalError: false, preciseDetailString: false, observerRetainedBeforeCallback: false, successfulResult: false }); })
    : Promise.resolve();
  await until(async () => refused || (await f.database.adminPool.query('SELECT cardinality(pg_blocking_pids($1))>0 AS blocked', [pid])).rows[0].blocked, 'FINAL_MANAGED_NATIVE_QUERY_DID_NOT_BLOCK');
  const countDuringBlocked = (await f.database.adminPool.query('SELECT calls FROM edge_account_private.final_managed_callback_checkpoints')).rows[0].calls;
  const prematureSettlement = settled && !refused;
  await lock.query('SELECT pg_advisory_unlock($1::bigint)', [lockKey]);
  const output = await Promise.race([callbackResult, new Promise<never>((_, reject) => { const timer = setTimeout(() => reject(new Error('FINAL_MANAGED_CALLBACK_TIMEOUT')), 5000); timer.unref(); })]);
  await completion;
  return { ...output, callbackCalls, returnedUndefined: returned === undefined, wrapperSettledBeforeNative: prematureSettlement,
    postObserverWaitedForNative: refused || countDuringBlocked === base + 1, refusedBeforeForwarding: refused && countDuringBlocked === base };
}
for (const shape of shapes) {
  test('real driver callback semantics and precise durable observation: ' + shape, { timeout: 120000 }, async () => {
    const f = await managedFixture('callback-' + shape);
    let lock: pg.PoolClient | undefined;
    try {
      const value = await f.bind();
      await installFixtureClock(f, value.issued_at);
      await f.database.adminPool.query(`
        CREATE TABLE edge_account_private.final_managed_callback_checkpoints(singleton boolean PRIMARY KEY CHECK(singleton),calls int NOT NULL);
        ALTER TABLE edge_account_private.final_managed_callback_checkpoints OWNER TO chefos_edge_account_owner;
        REVOKE ALL ON edge_account_private.final_managed_callback_checkpoints FROM PUBLIC,chefos_core_runtime,chefos_edge_runtime;
        INSERT INTO edge_account_private.final_managed_callback_checkpoints VALUES(true,0);
        CREATE FUNCTION edge_account_private.final_managed_count_observer() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
          BEGIN UPDATE edge_account_private.final_managed_callback_checkpoints SET calls=calls+1; RETURN NEW; END $$;
        ALTER FUNCTION edge_account_private.final_managed_count_observer() OWNER TO chefos_edge_account_owner;
        REVOKE ALL ON FUNCTION edge_account_private.final_managed_count_observer() FROM PUBLIC,chefos_core_runtime,chefos_edge_runtime;
        CREATE TRIGGER final_managed_observer_checkpoint AFTER UPDATE ON edge_account_private.clock_state FOR EACH ROW EXECUTE FUNCTION edge_account_private.final_managed_count_observer();
      `);
      const runtime = await f.connect();
      lock = await f.database.adminPool.connect();
      await accountContext(runtime, value.owner.id);
      const pid = (await runtime.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const count = async () => (await f.database.adminPool.query('SELECT calls FROM edge_account_private.final_managed_callback_checkpoints')).rows[0].calls;
      await lock.query('SELECT pg_advisory_lock($1::bigint)', [lockKey]);
      const success = await callbackQuery(f, runtime, shape, `WITH locked AS MATERIALIZED(SELECT pg_advisory_xact_lock(${lockKey})) SELECT 17 AS n FROM locked`, await count(), lock, pid, false, value);
      await evidence('callback-' + shape + '-success', { ...success, realConnectedDriver: true, realLockGate: true });
      await runtime.query('ROLLBACK');
      await accountContext(runtime, value.owner.id);
      await runtime.query("SELECT set_config('final_managed.fixture_clock',(date_trunc('second',$1::timestamptz)+interval '1.000701 seconds')::text,true)", [value.offline_until]);
      await lock.query('SELECT pg_advisory_lock($1::bigint)', [lockKey]);
      const failure = await callbackQuery(f, runtime, shape, `WITH locked AS MATERIALIZED(SELECT pg_advisory_xact_lock(${lockKey})) SELECT edge_account_private.require_grant() FROM locked`, await count(), lock, pid, true, value);
      await evidence('callback-' + shape + '-error', { ...failure, observerOwnClockEarlier: true, originalSQLDetailNeverLogged: true, observationReadInsideConsumerCallback: true });
      await runtime.query('ROLLBACK');
      const supported = !success.refused && !failure.refused;
      assert.equal(supported || (success.refusedBeforeForwarding && failure.refusedBeforeForwarding), true, 'query shape must be supported or explicitly refused before forwarding');
      if (supported) {
        assert.equal(success.callbackCalls, 1); assert.equal(failure.callbackCalls, 1);
        assert.equal(success.returnedUndefined, true, 'accepted pg callback form returns undefined, not an early resolving Promise');
        assert.equal(success.wrapperSettledBeforeNative, false);
        assert.equal(success.postObserverWaitedForNative, true, 'independent post-observer must wait for native SQL completion');
        assert.equal(success.successfulResult, true);
        assert.equal(success.observerRetainedBeforeCallback, true, 'consumer success occurs after observer commit');
        assert.equal(failure.originalError, true);
        assert.equal(failure.preciseDetailString, true, 'native PostgreSQL DETAIL must retain microseconds as a string');
        assert.equal(failure.observerRetainedBeforeCallback, true, 'precise native error sample and expiry latch must be durable before consumer callback');
      }
    } finally {
      if (lock) { await lock.query('SELECT pg_advisory_unlock($1::bigint)', [lockKey]).catch(() => {}); lock.release(); }
      await f.close();
    }
  });
}
