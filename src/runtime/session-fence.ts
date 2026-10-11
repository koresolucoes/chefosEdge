import { createHash } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';

export interface OrderCommandFenceInput {
  storeId: string;
  employeeId: string;
  sessionId: string;
  deviceHash: string;
  requestKey: string;
  body: unknown;
}

export class EdgeCommandFenceError extends Error {
  readonly statusCode: number;
  constructor(readonly code: 'EDGE_COMMAND_SESSION_CHANGED' | 'EDGE_COMMAND_PAYLOAD_CHANGED' | 'EDGE_COMMAND_INVALID' | 'EDGE_COMMAND_FENCE_UNAVAILABLE') {
    super(code);
    this.name = 'EdgeCommandFenceError';
    this.statusCode = code === 'EDGE_COMMAND_INVALID' ? 400 : code === 'EDGE_COMMAND_FENCE_UNAVAILABLE' ? 503 : 409;
  }
}

/** Edge-owned migration. This authority is never granted to the runtime login. */
export async function installSessionFence(adminPool: pg.Pool): Promise<void> {
  const client = await adminPool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(30103003)');
    await client.query(`
      DO $migration$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='chefos_edge_fence_owner') THEN
          CREATE ROLE chefos_edge_fence_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
        END IF;
        IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname='chefos_edge_fence_owner'
          AND (r.rolcanlogin OR r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls
            OR EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member=r.oid OR m.roleid=r.oid))) THEN
          RAISE EXCEPTION 'EDGE_FENCE_OWNER_UNSAFE';
        END IF;
      END
      $migration$;
      CREATE SCHEMA IF NOT EXISTS edge_command_private AUTHORIZATION chefos_edge_fence_owner;
      DO $ownership$
      DECLARE owner_id oid;
      BEGIN
        SELECT oid INTO STRICT owner_id FROM pg_catalog.pg_roles WHERE rolname='chefos_edge_fence_owner';
        IF (SELECT nspowner FROM pg_catalog.pg_namespace WHERE nspname='edge_command_private') IS DISTINCT FROM owner_id THEN
          RAISE EXCEPTION 'EDGE_FENCE_SCHEMA_UNSAFE';
        END IF;
        IF EXISTS (SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
          WHERE n.nspname='edge_command_private' AND c.relname='order_fence' AND (c.relowner<>owner_id OR c.relkind<>'r'))
          OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc WHERE oid=pg_catalog.to_regprocedure('edge_command_private.claim_order(uuid,uuid,uuid,uuid,text,text)') AND proowner<>owner_id) THEN
          RAISE EXCEPTION 'EDGE_FENCE_OBJECT_UNSAFE';
        END IF;
      END
      $ownership$;
      REVOKE ALL ON SCHEMA edge_command_private FROM PUBLIC, chefos_edge_runtime;
      GRANT USAGE ON SCHEMA edge_command_private TO chefos_edge_runtime;
      CREATE TABLE IF NOT EXISTS edge_command_private.order_fence (
        store_id uuid NOT NULL,
        request_key uuid NOT NULL,
        employee_id uuid NOT NULL,
        session_id uuid NOT NULL,
        device_hash text NOT NULL CHECK (device_hash ~ '^[0-9a-f]{64}$'),
        body_hash text NOT NULL CHECK (body_hash ~ '^[0-9a-f]{64}$'),
        claimed_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
        PRIMARY KEY (store_id, request_key)
      );
      ALTER TABLE edge_command_private.order_fence OWNER TO chefos_edge_fence_owner;
      REVOKE ALL ON TABLE edge_command_private.order_fence FROM PUBLIC, chefos_edge_runtime;
      CREATE OR REPLACE FUNCTION edge_command_private.claim_order(
        p_store uuid, p_key uuid, p_employee uuid, p_session uuid, p_device text, p_body text
      ) RETURNS text
      LANGUAGE plpgsql SECURITY DEFINER
      SET search_path = pg_catalog
      AS $claim$
      DECLARE prior edge_command_private.order_fence%ROWTYPE;
      BEGIN
        INSERT INTO edge_command_private.order_fence(store_id,request_key,employee_id,session_id,device_hash,body_hash)
        VALUES (p_store,p_key,p_employee,p_session,p_device,p_body)
        ON CONFLICT (store_id,request_key) DO NOTHING;
        SELECT * INTO STRICT prior FROM edge_command_private.order_fence
          WHERE store_id=p_store AND request_key=p_key;
        IF prior.session_id <> p_session OR prior.employee_id <> p_employee OR prior.device_hash <> p_device
          THEN RETURN 'session_changed'; END IF;
        IF prior.body_hash <> p_body THEN RETURN 'payload_changed'; END IF;
        RETURN 'accepted';
      END
      $claim$;
      ALTER FUNCTION edge_command_private.claim_order(uuid,uuid,uuid,uuid,text,text) OWNER TO chefos_edge_fence_owner;
      REVOKE ALL ON FUNCTION edge_command_private.claim_order(uuid,uuid,uuid,uuid,text,text) FROM PUBLIC;
      GRANT EXECUTE ON FUNCTION edge_command_private.claim_order(uuid,uuid,uuid,uuid,text,text) TO chefos_edge_runtime;
    `);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

function canonicalJson(value: unknown, ancestors = new Set<object>()): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (typeof value !== 'object' || ancestors.has(value) || Object.getOwnPropertySymbols(value).length) {
    throw new EdgeCommandFenceError('EDGE_COMMAND_INVALID');
  }
  const array = Array.isArray(value);
  const prototype = Object.getPrototypeOf(value);
  if (!array && prototype !== null && prototype !== Object.prototype) throw new EdgeCommandFenceError('EDGE_COMMAND_INVALID');
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const keys = Object.keys(value);
  if (Object.keys(descriptors).length !== keys.length + (array ? 1 : 0) || (array && keys.length !== value.length)
    || keys.some(key => !('value' in descriptors[key]))) throw new EdgeCommandFenceError('EDGE_COMMAND_INVALID');
  ancestors.add(value);
  try {
    if (array) return '[' + value.map((_, index) => canonicalJson(descriptors[index].value, ancestors)).join(',') + ']';
    return '{' + keys.sort().map(key => JSON.stringify(key) + ':' + canonicalJson(descriptors[key].value, ancestors)).join(',') + '}';
  } finally {
    ancestors.delete(value);
  }
}

/** Claim before delegation; the Core remains the only order/idempotency authority. */
export async function fenceOrderCommand(runtimePool: pg.Pool, input: OrderCommandFenceInput): Promise<void> {
  if (!input || ![input.storeId, input.requestKey, input.employeeId, input.sessionId].every(value => z.uuid().safeParse(value).success)
    || typeof input.deviceHash !== 'string' || !/^[0-9a-f]{64}$/.test(input.deviceHash)) throw new EdgeCommandFenceError('EDGE_COMMAND_INVALID');
  const hash = createHash('sha256').update(canonicalJson(input.body)).digest('hex');
  let client: pg.PoolClient | undefined;
  let discard = false;
  try {
    client = await runtimePool.connect();
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    await client.query("SET LOCAL synchronous_commit='on'");
    const result = await client.query('SELECT edge_command_private.claim_order($1,$2,$3,$4,$5,$6) AS status', [
      input.storeId, input.requestKey, input.employeeId, input.sessionId, input.deviceHash, hash,
    ]);
    const status = result.rows[0]?.status;
    if (status === 'session_changed') throw new EdgeCommandFenceError('EDGE_COMMAND_SESSION_CHANGED');
    if (status === 'payload_changed') throw new EdgeCommandFenceError('EDGE_COMMAND_PAYLOAD_CHANGED');
    if (status !== 'accepted') throw new EdgeCommandFenceError('EDGE_COMMAND_FENCE_UNAVAILABLE');
    await client.query('COMMIT');
  } catch (error) {
    await client?.query('ROLLBACK').catch(() => { discard = true; });
    if (error instanceof EdgeCommandFenceError) throw error;
    throw new EdgeCommandFenceError('EDGE_COMMAND_FENCE_UNAVAILABLE');
  } finally {
    client?.release(discard);
  }
}
