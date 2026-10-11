import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { managedFixture, installFixtureClock, until, evidence } from './support/review-final-managed/fixture.mjs';

// Run against MANAGED_BASELINE=1 only for the immutable original-source RED adapter;
// regular execution always uses openAccountDatabase's actual current managed runtimePool.
test('managed dispatch preserves queue completion and refuses unsupported shapes before forwarding', { timeout: 120000 }, async t => {
  const f = await managedFixture('dispatch');
  const lock = await f.database.adminPool.connect();
  const key = '556010092';
  try {
    const value = await f.bind();
    await installFixtureClock(f, value.issued_at);
    const client = await f.connect();
    const pid: number = (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    await f.database.adminPool.query(`
      CREATE TABLE edge_account_private.final_managed_queue_observer(singleton boolean PRIMARY KEY CHECK(singleton),calls int NOT NULL);
      ALTER TABLE edge_account_private.final_managed_queue_observer OWNER TO chefos_edge_account_owner;
      REVOKE ALL ON edge_account_private.final_managed_queue_observer FROM PUBLIC,chefos_core_runtime,chefos_edge_runtime;
      INSERT INTO edge_account_private.final_managed_queue_observer VALUES(true,0);
      CREATE FUNCTION edge_account_private.final_managed_queue_counter() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
        BEGIN UPDATE edge_account_private.final_managed_queue_observer SET calls=calls+1; RETURN NEW; END $$;
      ALTER FUNCTION edge_account_private.final_managed_queue_counter() OWNER TO chefos_edge_account_owner;
      REVOKE ALL ON FUNCTION edge_account_private.final_managed_queue_counter() FROM PUBLIC,chefos_core_runtime,chefos_edge_runtime;
      CREATE TRIGGER final_managed_queue_counter AFTER UPDATE ON edge_account_private.clock_state FOR EACH ROW EXECUTE FUNCTION edge_account_private.final_managed_queue_counter();
    `);
    await t.test('accepted Promise config preserves native parameters, rowMode, prepared name and CASE END', async () => {
      const row = await client.query({ text: 'SELECT CASE WHEN true THEN $1::text ELSE NULL END AS n', values: ['data; COMMIT /* literal parameter */'], rowMode: 'array', name: 'final-managed-safe-parameters' });
      assert.deepEqual(row.rows[0], ['data; COMMIT /* literal parameter */']);
      const reused = await client.query({ text: 'SELECT CASE WHEN true THEN $1::text ELSE NULL END AS n', values: ['another safe value'], rowMode: 'array', name: 'final-managed-safe-parameters' });
      assert.deepEqual(reused.rows[0], ['another safe value']);
    });
    await t.test('queued config callback does not advance observers before native completion', async () => {
      await client.query('BEGIN');
      await lock.query('SELECT pg_advisory_lock($1::bigint)', [key]);
      const count = async () => (await f.database.adminPool.query('SELECT calls FROM edge_account_private.final_managed_queue_observer')).rows[0].calls as number;
      const base = await count(), events: string[] = [];
      let complete!: (r: pg.QueryResult | undefined) => void;
      const first = new Promise<pg.QueryResult | undefined>(resolve => { complete = resolve; });
      let firstError: Error | null = null;
      const config = { text: 'WITH locked AS MATERIALIZED(SELECT pg_advisory_xact_lock($1::bigint)) SELECT 1 AS n FROM locked', values: [key], callback: (error: Error | null, result?: pg.QueryResult) => { firstError = error; events.push('first'); complete(result); } };
      const returned: unknown = client.query(config);
      if (returned && typeof (returned as { then?: unknown }).then === 'function') void (returned as Promise<unknown>).catch(() => {});
      const second = client.query({ text: 'SELECT 2 AS n' }).then(result => { events.push('second'); return result; });
      await until(async () => (await f.database.adminPool.query('SELECT cardinality(pg_blocking_pids($1))>0 AS blocked', [pid])).rows[0].blocked, 'FINAL_MANAGED_QUEUE_NATIVE_NOT_BLOCKED');
      // Baseline has already run the first post-observer and the second pre-observer at this gate.
      // SQL polling, not a sleep, waits until any prematurely queued query is visible in the real driver's queue.
      await new Promise(resolve => setImmediate(resolve));
      if (returned && typeof (returned as { then?: unknown }).then === 'function') await (returned as Promise<unknown>);
      const observedDuringBlock = await count();
      await lock.query('SELECT pg_advisory_unlock($1::bigint)', [key]);
      const firstResult = await first, secondResult = await second;
      const finalCount = await count();
      await client.query('ROLLBACK');
      await evidence('queue-result', { realLockWait: true, noPrematurePostOrNextObserver: observedDuringBlock === base + 1, allObservationsCompleted: finalCount === base + 4, callbackFirst: events.join(',') === 'first,second', nativeRowsCorrect: firstResult?.rows[0].n === 1 && secondResult.rows[0].n === 2 });
      assert.equal(firstError, null); assert.equal(observedDuringBlock, base + 1, 'tail must wait for native callback query and post-observer before dispatching the next observer');
      assert.equal(finalCount, base + 4); assert.deepEqual(events, ['first','second']);
      assert.equal(firstResult?.rows[0].n, 1); assert.equal(secondResult.rows[0].n, 2);
    });
    await t.test('queued rollback waits for the original SQL error and precise independent observer before the callback', async () => {
      await client.query('BEGIN');
      await client.query("SELECT set_config('final_managed.fixture_clock',(date_trunc('second',$1::timestamptz)+interval '1.000701 seconds')::text,true)", [value.offline_until]);
      await lock.query('SELECT pg_advisory_lock($1::bigint)', [key]);
      const count = async () => (await f.database.adminPool.query('SELECT calls FROM edge_account_private.final_managed_queue_observer')).rows[0].calls as number;
      const base = await count(), events: string[] = [];
      let complete!: (facts: { originalError: boolean; detailStringMicros: boolean; preciseObserverRetained: boolean }) => void;
      const observed = new Promise<{ originalError: boolean; detailStringMicros: boolean; preciseObserverRetained: boolean }>(resolve => { complete = resolve; });
      const config = { text: 'WITH locked AS MATERIALIZED(SELECT pg_advisory_xact_lock($1::bigint)) SELECT edge_account_private.require_grant() FROM locked', values: [key], callback: async (error: (Error & { detail?: string }) | null) => {
        events.push('callback');
        const detail = error?.detail ? JSON.parse(error.detail) : {};
        const precise = typeof detail.edge_grant_observed === 'string' && /\.\d{6}(?:Z|[+-]\d\d(?::\d\d)?)$/.test(detail.edge_grant_observed);
        const state = (await f.database.adminPool.query('SELECT last_seen_at=$1::timestamptz AND expired_request_id=$2::uuid AS retained FROM edge_account_private.clock_state', [precise ? detail.edge_grant_observed : null,value.request_id])).rows[0];
        complete({ originalError: error?.message === 'EDGE_OFFLINE_GRANT_EXPIRED', detailStringMicros: precise, preciseObserverRetained: state.retained === true });
      } };
      const returned: unknown = client.query(config);
      if (returned && typeof (returned as { then?: unknown }).then === 'function') void (returned as Promise<unknown>).catch(() => {});
      const rollback = client.query('ROLLBACK').then(() => { events.push('rollback'); });
      await until(async () => (await f.database.adminPool.query('SELECT cardinality(pg_blocking_pids($1))>0 AS blocked', [pid])).rows[0].blocked, 'FINAL_MANAGED_ERROR_QUEUE_NOT_BLOCKED');
      if (returned && typeof (returned as { then?: unknown }).then === 'function') await (returned as Promise<unknown>);
      const during = await count();
      await lock.query('SELECT pg_advisory_unlock($1::bigint)', [key]);
      const facts = await observed;
      await rollback;
      const after = await count();
      await evidence('queue-error-result', { ...facts, noPrematureObserver: during === base + 1, callbackBeforeRollbackCompletion: events.join(',') === 'callback,rollback', exactObserverCount: after === base + 2 });
      assert.equal(during, base + 1); assert.equal(after, base + 2);
      assert.equal(facts.originalError, true); assert.equal(facts.detailStringMicros, true); assert.equal(facts.preciseObserverRetained, true);
      assert.deepEqual(events, ['callback','rollback']);
    });
    await t.test('comments, multi SQL and chained/two-phase boundaries are explicitly refused with no native setting effect', async () => {
      const initial: string = (await client.query('SHOW application_name')).rows[0].application_name;
      const variants = [
        "/* managed unsupported */ SELECT set_config('application_name','final-forbidden',false)",
        "SELECT set_config('application_name','final-forbidden',false); COMMIT",
        'COMMIT AND CHAIN', 'END WORK AND NO CHAIN', "PREPARE TRANSACTION 'final_managed_only'", "COMMIT PREPARED 'final_managed_only'",
      ];
      let refused = 0;
      for (const text of variants) {
        const result = await client.query(text).then(() => false, error => error.code === 'EDGE_GRANT_QUERY_UNSUPPORTED');
        if (result) refused++;
      }
      const unchanged = (await client.query('SHOW application_name')).rows[0].application_name === initial;
      await evidence('unsupported-sql-result', { expected: variants.length, refused, nativeSettingUnchanged: unchanged, beforeForwarding: unchanged && refused === variants.length });
      assert.equal(refused, variants.length); assert.equal(unchanged, true);
    });
    await t.test('native custom Query is explicitly refused before its callback or submit can bypass observation', async () => {
      const initial: string = (await client.query('SHOW application_name')).rows[0].application_name;
      let consume!: (error: (Error & { code?: string }) | null) => void;
      const completion = new Promise<(Error & { code?: string }) | null>(resolve => { consume = resolve; });
      const customConfig = { text: "SELECT set_config('application_name','final-custom-forbidden',false)", callback: (error: (Error & { code?: string }) | null) => consume(error) };
      const custom = new pg.Query(customConfig);
      const returned: unknown = client.query(custom);
      if (returned && typeof (returned as { then?: unknown }).then === 'function') void (returned as Promise<unknown>).catch(() => {});
      const error = await completion;
      const unchanged = (await client.query('SHOW application_name')).rows[0].application_name === initial;
      await evidence('custom-query-result', { nativeCustomQuery: true, explicitlyRefused: error?.code === 'EDGE_GRANT_QUERY_UNSUPPORTED', nativeSettingUnchanged: unchanged });
      assert.equal(error?.code, 'EDGE_GRANT_QUERY_UNSUPPORTED'); assert.equal(unchanged, true);
    });
    await t.test('observer outage fails callback before dispatch while canonical ROLLBACK remains usable', async () => {
      const initial: string = (await client.query('SHOW application_name')).rows[0].application_name;
      await f.database.adminPool.query('DROP FUNCTION edge_account_private.observe_clock(timestamptz,uuid,boolean)');
      const error = await new Promise<(Error & { code?: string }) | null>(resolve => {
        const config = { text: "SELECT set_config('application_name','final-outage-forbidden',false)", callback: (error: (Error & { code?: string }) | null) => resolve(error) };
        const returned: unknown = client.query(config);
        if (returned && typeof (returned as { then?: unknown }).then === 'function') void (returned as Promise<unknown>).catch(error => resolve(error));
      });
      await client.query('ROLLBACK');
      const unchanged = (await f.database.adminPool.query('SELECT application_name=$2 AS unchanged FROM pg_stat_activity WHERE pid=$1', [pid,initial])).rows[0].unchanged;
      await evidence('observer-outage-callback-result', { unavailable: error?.code === 'EDGE_OFFLINE_GRANT_UNAVAILABLE', nativeSettingUnchanged: unchanged, rollbackCompleted: true });
      assert.equal(error?.code, 'EDGE_OFFLINE_GRANT_UNAVAILABLE'); assert.equal(unchanged, true);
    });
  } finally {
    await lock.query('SELECT pg_advisory_unlock($1::bigint)', [key]).catch(() => {}); lock.release();
    await f.close();
  }
});
