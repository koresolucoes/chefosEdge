import type { ReviewFixture } from './fixture.js';

/** Explicit SQL fixture clock only. Never alters OS time, binding, or a durable watermark. */
export async function installFixtureClock(f: ReviewFixture, base: string, offsetSeconds = 60) {
  await f.database.adminPool.query(`
    CREATE TABLE IF NOT EXISTS edge_account_private.review_fixture_clock(singleton boolean PRIMARY KEY CHECK(singleton),observed timestamptz NOT NULL);
    ALTER TABLE edge_account_private.review_fixture_clock OWNER TO chefos_edge_account_owner;
    REVOKE ALL ON edge_account_private.review_fixture_clock FROM PUBLIC,chefos_core_runtime,chefos_edge_runtime;
    CREATE OR REPLACE FUNCTION edge_account_private.grant_now() RETURNS timestamptz
    LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
      SELECT coalesce(nullif(current_setting('review_grant.fixture_clock',true),'')::timestamptz,
        (SELECT observed FROM edge_account_private.review_fixture_clock WHERE singleton)) $$;
    ALTER FUNCTION edge_account_private.grant_now() OWNER TO chefos_edge_account_owner;
    REVOKE ALL ON FUNCTION edge_account_private.grant_now() FROM PUBLIC,chefos_core_runtime,chefos_edge_runtime;
  `);
  // Baseline has no clock seam: replace only the wall-clock expression in the DB fixture function.
  // Production source is untouched; GREEN uses the same Edge-owned seam without this rewrite.
  const definition = (await f.database.adminPool.query("SELECT pg_get_functiondef('edge_account_private.check_grant()'::regprocedure) AS definition")).rows[0].definition as string;
  if (definition.includes('clock_timestamp()')) await f.database.adminPool.query(definition.replaceAll('clock_timestamp()', 'edge_account_private.grant_now()'));
  await f.database.adminPool.query("INSERT INTO edge_account_private.review_fixture_clock VALUES(true,$1::timestamptz+$2*interval '1 second') ON CONFLICT(singleton) DO UPDATE SET observed=excluded.observed", [base, offsetSeconds]);
}
export async function fixtureClock(f: ReviewFixture, base: string, offsetSeconds: number) {
  await f.database.adminPool.query("UPDATE edge_account_private.review_fixture_clock SET observed=$1::timestamptz+$2*interval '1 second' WHERE singleton", [base, offsetSeconds]);
}
