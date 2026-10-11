import type pg from 'pg';
import { EdgeAccountError } from './contracts.js';

/** Durable Edge grant state only. Its NOLOGIN definer has NO authority over Core's private tables. */
export async function installOfflineGrantGuard(adminPool: pg.Pool): Promise<void> {
  const c=await adminPool.connect();
  try {
    await c.query('BEGIN'); await c.query('SELECT pg_advisory_xact_lock(30103009)');
    await c.query(`
      GRANT USAGE ON SCHEMA edge_account_private TO chefos_edge_runtime;
      CREATE TABLE IF NOT EXISTS edge_account_private.clock_state(
        singleton boolean PRIMARY KEY CHECK(singleton), last_seen_at timestamptz NOT NULL,
        expired_request_id uuid
      );
      ALTER TABLE edge_account_private.clock_state OWNER TO chefos_edge_account_owner;
      REVOKE ALL ON edge_account_private.clock_state FROM PUBLIC,chefos_core_runtime,chefos_edge_runtime;
      INSERT INTO edge_account_private.clock_state VALUES(true,'-infinity',NULL) ON CONFLICT DO NOTHING;
      CREATE OR REPLACE FUNCTION edge_account_private.grant_now() RETURNS timestamptz
        LANGUAGE sql VOLATILE SET search_path=pg_catalog AS $now$ SELECT clock_timestamp() $now$;
      ALTER FUNCTION edge_account_private.grant_now() OWNER TO chefos_edge_account_owner;
      REVOKE ALL ON FUNCTION edge_account_private.grant_now() FROM PUBLIC,chefos_core_runtime,chefos_edge_runtime;
      CREATE OR REPLACE FUNCTION edge_account_private.observe_clock(p_observed timestamptz DEFAULT NULL,p_request uuid DEFAULT NULL,p_expired boolean DEFAULT false) RETURNS void
      LANGUAGE plpgsql SET search_path=pg_catalog AS $observe$
      DECLARE b edge_account_private.binding%ROWTYPE; observed timestamptz;
      BEGIN
        -- Never lock binding here: the independent business transaction may already hold it.
        PERFORM 1 FROM edge_account_private.clock_state WHERE singleton FOR UPDATE;
        SELECT * INTO b FROM edge_account_private.binding WHERE singleton;
        IF b.store_id IS NULL THEN RETURN; END IF;
        observed:=edge_account_private.grant_now();
        UPDATE edge_account_private.clock_state SET last_seen_at=greatest(last_seen_at,observed,p_observed),
          expired_request_id=CASE WHEN observed>=date_trunc('second',b.offline_until)
            OR (p_expired AND p_request=b.request_id) THEN b.request_id ELSE expired_request_id END WHERE singleton;
      END $observe$;
      ALTER FUNCTION edge_account_private.observe_clock(timestamptz,uuid,boolean) OWNER TO chefos_edge_account_owner;
      REVOKE ALL ON FUNCTION edge_account_private.observe_clock(timestamptz,uuid,boolean) FROM PUBLIC,chefos_core_runtime,chefos_edge_runtime;
      CREATE OR REPLACE FUNCTION edge_account_private.check_grant() RETURNS timestamptz
      LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $check$
      DECLARE b edge_account_private.binding%ROWTYPE; watermark edge_account_private.clock_state%ROWTYPE;
        observed timestamptz; failure text;
      BEGIN
        SELECT * INTO b FROM edge_account_private.binding WHERE singleton FOR UPDATE;
        SELECT * INTO watermark FROM edge_account_private.clock_state WHERE singleton;
        observed:=edge_account_private.grant_now();
        IF b.store_id IS NULL THEN failure:='EDGE_ACCOUNT_NOT_BOUND';
        ELSIF observed<greatest(b.last_seen_at,watermark.last_seen_at) THEN failure:='EDGE_CLOCK_ROLLBACK';
        ELSIF observed>=date_trunc('second',b.offline_until) OR coalesce(watermark.expired_request_id=b.request_id,false) THEN failure:='EDGE_OFFLINE_GRANT_EXPIRED';
        ELSIF b.offline_until>b.issued_at+interval '8 hours' OR observed<b.issued_at THEN failure:='EDGE_OFFLINE_GRANT_INVALID'; END IF;
        IF failure IS NOT NULL THEN
          -- The Edge-owned observer can retain this exact SQL sample even after PostgreSQL aborts the command.
          RAISE EXCEPTION '%',failure USING DETAIL=json_build_object('edge_grant_observed',observed,'request_id',b.request_id,
            'expired',observed>=date_trunc('second',b.offline_until) OR coalesce(watermark.expired_request_id=b.request_id,false))::text;
        END IF;
        RETURN observed;
      END $check$;
      ALTER FUNCTION edge_account_private.check_grant() OWNER TO chefos_edge_account_owner;
      REVOKE ALL ON FUNCTION edge_account_private.check_grant() FROM PUBLIC,chefos_core_runtime,chefos_edge_runtime;
      CREATE OR REPLACE FUNCTION edge_account_private.require_grant() RETURNS boolean
      LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $grant$
      BEGIN
        UPDATE edge_account_private.binding SET last_seen_at=edge_account_private.check_grant() WHERE singleton;
        IF NOT FOUND THEN RAISE EXCEPTION 'EDGE_ACCOUNT_NOT_BOUND'; END IF;
        RETURN true;
      END $grant$;
      ALTER FUNCTION edge_account_private.require_grant() OWNER TO chefos_edge_account_owner;
      REVOKE ALL ON FUNCTION edge_account_private.require_grant() FROM PUBLIC,chefos_core_runtime;
      GRANT EXECUTE ON FUNCTION edge_account_private.require_grant() TO chefos_edge_runtime;
      CREATE OR REPLACE FUNCTION edge_account_private.guard_runtime_effect() RETURNS trigger
      LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $effect$
      BEGIN
        IF session_user='chefos_edge_runtime' THEN PERFORM edge_account_private.require_grant(); END IF;
        IF TG_LEVEL='ROW' THEN
          IF TG_OP='DELETE' THEN RETURN OLD; END IF;
          RETURN NEW;
        END IF;
        RETURN NULL;
      END $effect$;
      ALTER FUNCTION edge_account_private.guard_runtime_effect() OWNER TO chefos_edge_account_owner;
      REVOKE ALL ON FUNCTION edge_account_private.guard_runtime_effect() FROM PUBLIC,chefos_core_runtime,chefos_edge_runtime;
      CREATE OR REPLACE FUNCTION edge_account_private.guard_runtime_commit() RETURNS trigger
      LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $commit$
      BEGIN
        -- Read-only: calling require_grant here would enqueue another deferred event forever.
        IF session_user='chefos_edge_runtime' THEN PERFORM edge_account_private.check_grant(); END IF;
        RETURN NULL;
      END $commit$;
      ALTER FUNCTION edge_account_private.guard_runtime_commit() OWNER TO chefos_edge_account_owner;
      REVOKE ALL ON FUNCTION edge_account_private.guard_runtime_commit() FROM PUBLIC,chefos_core_runtime,chefos_edge_runtime;
      DROP TRIGGER IF EXISTS edge_require_offline_grant_commit ON edge_account_private.binding;
      CREATE CONSTRAINT TRIGGER edge_require_offline_grant_commit AFTER UPDATE ON edge_account_private.binding
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION edge_account_private.guard_runtime_commit();
      DO $triggers$ DECLARE t record; BEGIN
        FOR t IN SELECT n.nspname,c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
          WHERE starts_with(n.nspname,'core_') AND n.nspname<>'core_migrations' AND c.relkind IN ('r','p') LOOP
          EXECUTE format('DROP TRIGGER IF EXISTS edge_require_offline_grant ON %I.%I',t.nspname,t.relname);
          EXECUTE format('CREATE TRIGGER edge_require_offline_grant BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON %I.%I FOR EACH STATEMENT EXECUTE FUNCTION edge_account_private.guard_runtime_effect()',t.nspname,t.relname);
          -- Row triggers run after tuple locks; the statement check covers zero-row writes/TRUNCATE too.
          EXECUTE format('DROP TRIGGER IF EXISTS edge_require_offline_grant_row ON %I.%I',t.nspname,t.relname);
          EXECUTE format('CREATE TRIGGER edge_require_offline_grant_row BEFORE INSERT OR UPDATE OR DELETE ON %I.%I FOR EACH ROW EXECUTE FUNCTION edge_account_private.guard_runtime_effect()',t.nspname,t.relname);
          EXECUTE format('DROP TRIGGER IF EXISTS edge_require_offline_grant_after ON %I.%I',t.nspname,t.relname);
          EXECUTE format('CREATE TRIGGER edge_require_offline_grant_after AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON %I.%I FOR EACH STATEMENT EXECUTE FUNCTION edge_account_private.guard_runtime_effect()',t.nspname,t.relname);
        END LOOP;
      END $triggers$;
    `);
    await c.query('COMMIT');
  } catch(e) {await c.query('ROLLBACK');throw e;} finally {c.release();}
}
/** Independent, fsynced Edge clock transaction; no Core access and no runtime GRANT is needed. */
export async function observeOfflineGrantClock(clockPool: pg.Pool, rejected?: unknown): Promise<void> {
  let observed: string | null = null, requestId: string | null = null, expired = false;
  const error = rejected as { message?: string; detail?: string } | undefined;
  if (error?.message && /^EDGE_(CLOCK_ROLLBACK|OFFLINE_GRANT_EXPIRED|OFFLINE_GRANT_INVALID)$/.test(error.message) && error.detail) {
    try {
      const detail = JSON.parse(error.detail);
      if (typeof detail.edge_grant_observed === 'string' && Number.isFinite(Date.parse(detail.edge_grant_observed))
        && typeof detail.request_id === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(detail.request_id)
        && typeof detail.expired === 'boolean') {
        // Preserve the timestamp string: converting through Date would discard PostgreSQL microseconds.
        observed = detail.edge_grant_observed; requestId = detail.request_id; expired = detail.expired;
      }
    } catch { /* An unrelated SQL error supplies no trusted temporal observation. */ }
  }
  const c = await clockPool.connect();
  try {
    await c.query('BEGIN');
    await c.query("SET LOCAL ROLE chefos_edge_account_owner; SET LOCAL synchronous_commit='on'; SET LOCAL statement_timeout='5s'");
    await c.query('SELECT edge_account_private.observe_clock($1::timestamptz,$2::uuid,$3::boolean)', [observed, requestId, expired]);
    await c.query('COMMIT');
  } catch {
    await c.query('ROLLBACK').catch(() => {});
    throw new EdgeAccountError('EDGE_OFFLINE_GRANT_UNAVAILABLE', 403);
  } finally { c.release(); }
}
/** Runs before HTTP commands; SQL row/statement and deferred guards protect actual effects/COMMIT. */
export async function assertOfflineGrant(runtimePool: pg.Pool): Promise<void> {
  const c=await runtimePool.connect();
  try {
    await c.query('BEGIN');await c.query("SET LOCAL synchronous_commit='on'");
    await c.query('SELECT edge_account_private.require_grant()');await c.query('COMMIT');
  } catch(e) {
    await c.query('ROLLBACK');
    const code=(e as Error).message;
    throw new EdgeAccountError(/^EDGE_[A-Z_]+$/.test(code)?code:'EDGE_OFFLINE_GRANT_UNAVAILABLE',403);
  } finally {c.release();}
}
