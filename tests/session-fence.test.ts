import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { openPilotDatabase } from '../src/runtime/pilot-database.js';
import { seedPilot } from '../src/runtime/pilot-seed.js';
import type { PilotDatabase } from '../src/runtime/pilot-types.js';

let database: PilotDatabase;
let directory: string;
const fixtureOptions = () => ({ dataDir: directory, port: 55435, databaseName: 'chefos_edge_test_fence' });

before(async () => {
  const root = resolve('.data/test-separate');
  await mkdir(root, { recursive: true });
  directory = await mkdtemp(join(root, 'session-fence-'));
  database = await openPilotDatabase(fixtureOptions());
}, { timeout: 120_000 });

after(async () => {
  await database?.stop();
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function installedFence() {
  const file = resolve('src/runtime/session-fence.ts');
  assert.ok(await access(file).then(() => true, () => false), 'session-fence implementation is required');
  const fence: typeof import('../src/runtime/session-fence.js') = await import(pathToFileURL(file).href);
  await fence.installSessionFence(database.adminPool);
  return fence;
}

function command() {
  return {
    storeId: randomUUID(), employeeId: randomUUID(), sessionId: randomUUID(),
    deviceHash: 'a'.repeat(64), requestKey: randomUUID(),
    body: { type: 'QUICK_SALE', notes: 'FENCE_BODY_SENTINEL', lines: [] },
  };
}

async function record(input: ReturnType<typeof command>) {
  return (await database.adminPool.query('SELECT * FROM edge_command_private.order_fence WHERE store_id=$1 AND request_key=$2', [input.storeId, input.requestKey])).rows[0];
}

test('first claim is committed before Core and retains only metadata', async () => {
  const { fenceOrderCommand } = await installedFence();
  const input = command();
  assert.equal(await fenceOrderCommand(database.runtimePool, input), undefined);
  const row = await record(input);
  assert.equal(row.store_id, input.storeId);
  assert.equal(row.request_key, input.requestKey);
  assert.equal(row.employee_id, input.employeeId);
  assert.equal(row.session_id, input.sessionId);
  assert.equal(row.device_hash, input.deviceHash);
  assert.match(row.body_hash, /^[0-9a-f]{64}$/);
  assert.ok(row.claimed_at instanceof Date);
  assert.deepEqual(Object.keys(row).sort(), ['store_id', 'request_key', 'employee_id', 'session_id', 'device_hash', 'body_hash', 'claimed_at'].sort());
  assert.ok(!JSON.stringify(row).includes('FENCE_BODY_SENTINEL'), 'the journal must not retain the body');
});

test('same session retry is accepted without changing the original claim', async () => {
  const { fenceOrderCommand } = await installedFence();
  const input = command();
  await fenceOrderCommand(database.runtimePool, input);
  const original = await record(input);
  await fenceOrderCommand(database.runtimePool, input);
  assert.deepEqual(await record(input), original);
});

test('real Core re-login is fenced before a second sale can be created', { timeout: 120_000 }, async () => {
  const { fenceOrderCommand } = await installedFence();
  const manifest = await seedPilot(database);
  // Private fixture credentials stay in memory: never asserted or printed.
  const privateAccess = JSON.parse(await readFile(join(directory, 'pilot-access.json'), 'utf8'));
  const fixture = privateAccess.native.pdv;
  const load = (file: string) => import(pathToFileURL(resolve('.runtime/core/src', file)).href);
  const [{ businessActor }, { AccessRepository }, { Database }, { OrderRepository }, { createOrderInput }] = await Promise.all([
    load('modules/operational-access/http/business-actor.ts'), load('modules/operational-access/repository/access-repository.ts'),
    load('db/database.ts'), load('modules/orders/repository/order-repository.ts'), load('modules/orders/domain/contracts.ts'),
  ]);
  const sessions = new AccessRepository(database.runtimePool);
  const orders = new OrderRepository(database.runtimePool);
  const db = new Database(database.runtimePool);
  const resolveActor = (operatorToken: string) => businessActor({ headers: {
    'x-device-id': fixture.deviceId, 'x-device-token': fixture.enrollmentSecret, 'x-operator-token': operatorToken,
  } }, { authenticate: async () => { throw new Error('cloud authentication is forbidden in this fixture'); } }, db, manifest.storeId);
  const firstActor = await resolveActor(fixture.operatorToken);
  assert.equal(firstActor.kind, 'OPERATOR');
  await orders.openCashier(firstActor, manifest.storeId, { opening_cents: '0' }, randomUUID());
  const body = { type: 'QUICK_SALE', lines: [{ menu_version_id: manifest.menuVersionId, menu_item_id: manifest.menuItemId, quantity: '1' }] };
  const requestKey = randomUUID();
  let forwarded = 0;
  const create = async (actor: any) => {
    await fenceOrderCommand(database.runtimePool, { ...actor, requestKey, body });
    forwarded++;
    return orders.create(actor, manifest.storeId, createOrderInput.parse(body), requestKey);
  };
  const sale = await create(firstActor);
  assert.equal((await create(firstActor)).id, sale.id, 'Core retains real same-session idempotency');
  const relogin = await sessions.login(fixture.enrollmentSecret, 'NATIVE', manifest.employees.pdv.id, privateAccess.employees.pdv.pin, '127.0.0.1');
  const secondActor = await resolveActor(relogin.token);
  assert.notEqual(secondActor.sessionId, firstActor.sessionId);
  assert.equal(secondActor.employeeId, firstActor.employeeId);
  assert.equal(secondActor.deviceHash, firstActor.deviceHash);
  await assert.rejects(create(secondActor), { statusCode: 409, code: 'EDGE_COMMAND_SESSION_CHANGED' });
  assert.equal(forwarded, 2, 'session rejection occurs before delegating to Core');
  assert.equal((await database.adminPool.query('SELECT count(*)::int AS n FROM core_orders.orders WHERE store_id=$1', [manifest.storeId])).rows[0].n, 1);
  assert.equal((await database.adminPool.query("SELECT count(*)::int AS n FROM core_orders.command_requests WHERE store_id=$1 AND request_key=$2 AND command='CREATE_ORDER'", [manifest.storeId, requestKey])).rows[0].n, 1);
});

test('employee change is rejected before delegation even with the same session', async () => {
  const { fenceOrderCommand } = await installedFence();
  const input = command();
  await fenceOrderCommand(database.runtimePool, input);
  const original = await record(input);
  let delegated = false;
  await assert.rejects(async () => {
    await fenceOrderCommand(database.runtimePool, { ...input, employeeId: randomUUID() });
    delegated = true;
  }, { statusCode: 409, code: 'EDGE_COMMAND_SESSION_CHANGED' });
  assert.equal(delegated, false);
  assert.deepEqual(await record(input), original);
});

test('device change is rejected before delegation even with the same session', async () => {
  const { fenceOrderCommand } = await installedFence();
  const input = command();
  await fenceOrderCommand(database.runtimePool, input);
  const original = await record(input);
  let delegated = false;
  await assert.rejects(async () => {
    await fenceOrderCommand(database.runtimePool, { ...input, deviceHash: 'b'.repeat(64) });
    delegated = true;
  }, { statusCode: 409, code: 'EDGE_COMMAND_SESSION_CHANGED' });
  assert.equal(delegated, false);
  assert.deepEqual(await record(input), original);
});

test('payload change conflicts without overwriting the original fingerprint', async () => {
  const { fenceOrderCommand } = await installedFence();
  const input = command();
  await fenceOrderCommand(database.runtimePool, input);
  const original = await record(input);
  let delegated = false;
  await assert.rejects(async () => {
    await fenceOrderCommand(database.runtimePool, { ...input, body: { ...input.body, notes: 'CHANGED_BODY' } });
    delegated = true;
  }, { statusCode: 409, code: 'EDGE_COMMAND_PAYLOAD_CHANGED' });
  assert.equal(delegated, false);
  assert.deepEqual(await record(input), original);
});

test('canonical JSON ignores object key order but preserves array order', async () => {
  const { fenceOrderCommand } = await installedFence();
  const identity = command();
  const body = { type: 'QUICK_SALE', lines: [{ quantity: '1', nested: { z: [true, null, 'á'], a: 2 } }, { quantity: '2' }] };
  const input = { ...identity, body };
  await fenceOrderCommand(database.runtimePool, input);
  const original = await record(identity);
  await fenceOrderCommand(database.runtimePool, { ...input, body: { lines: [{ nested: { a: 2, z: [true, null, 'á'] }, quantity: '1' }, { quantity: '2' }], type: 'QUICK_SALE' } });
  assert.deepEqual(await record(identity), original);
  await assert.rejects(fenceOrderCommand(database.runtimePool, { ...input, body: { ...body, lines: [...body.lines].reverse() } }), { statusCode: 409, code: 'EDGE_COMMAND_PAYLOAD_CHANGED' });
});

test('non-JSON payloads fail closed without claiming a key', async () => {
  const { fenceOrderCommand } = await installedFence();
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  const getter = Object.defineProperty({}, 'value', { enumerable: true, get: () => 'unstable' });
  const invalid = [undefined, { missing: undefined }, NaN, Infinity, new Date(), 1n, () => 1, cyclic, Array(1), { [Symbol('hidden')]: 'value' }, getter];
  for (const body of invalid) {
    const input = command();
    await assert.rejects(fenceOrderCommand(database.runtimePool, { ...input, body }), { statusCode: 400, code: 'EDGE_COMMAND_INVALID' });
    assert.equal(await record(input), undefined);
  }
});

test('malformed identity and request keys are rejected instead of normalized', async () => {
  const { fenceOrderCommand } = await installedFence();
  const invalid = [
    { requestKey: 'not-a-uuid' }, { requestKey: ' ' + randomUUID() },
    { storeId: 'not-a-uuid' }, { employeeId: 'not-a-uuid' }, { sessionId: 'not-a-uuid' },
    { deviceHash: 'raw-device-secret' }, { deviceHash: 'A'.repeat(64) },
  ];
  for (const change of invalid) {
    const input = command();
    await assert.rejects(fenceOrderCommand(database.runtimePool, { ...input, ...change }), { statusCode: 400, code: 'EDGE_COMMAND_INVALID' });
    assert.equal(await record(input), undefined);
  }
});

test('claim forces synchronous commit without leaking session settings', async () => {
  const { fenceOrderCommand } = await installedFence();
  const runtime = new pg.Pool({ connectionString: database.connectionStrings.runtime, max: 1, connectionTimeoutMillis: 5000 });
  runtime.on('error', () => {});
  await database.adminPool.query(`
    CREATE FUNCTION edge_command_private.test_require_sync() RETURNS trigger LANGUAGE plpgsql AS $test$
    BEGIN
      IF current_setting('synchronous_commit') <> 'on' THEN RAISE EXCEPTION 'claim is not synchronous' USING ERRCODE='23514'; END IF;
      RETURN NEW;
    END $test$;
    CREATE TRIGGER test_require_sync BEFORE INSERT ON edge_command_private.order_fence
      FOR EACH ROW EXECUTE FUNCTION edge_command_private.test_require_sync();
  `);
  try {
    await runtime.query("SET synchronous_commit='off'");
    const input = command();
    await fenceOrderCommand(runtime, input);
    assert.equal((await runtime.query('SHOW synchronous_commit')).rows[0].synchronous_commit, 'off');
    assert.ok(await record(input), 'claim is visible from a separate connection before delegation');
  } finally {
    await runtime.end();
    await database.adminPool.query('DROP TRIGGER test_require_sync ON edge_command_private.order_fence; DROP FUNCTION edge_command_private.test_require_sync()');
  }
});

test('database denial fails closed before delegation with a sanitized error', async () => {
  const { fenceOrderCommand } = await installedFence();
  await database.adminPool.query('REVOKE EXECUTE ON FUNCTION edge_command_private.claim_order(uuid,uuid,uuid,uuid,text,text) FROM chefos_edge_runtime');
  const input = command();
  let delegated = false;
  try {
    await assert.rejects(async () => {
      await fenceOrderCommand(database.runtimePool, input);
      delegated = true;
    }, { statusCode: 503, code: 'EDGE_COMMAND_FENCE_UNAVAILABLE', message: 'EDGE_COMMAND_FENCE_UNAVAILABLE' });
    assert.equal(delegated, false);
    assert.equal(await record(input), undefined);
  } finally {
    await database.adminPool.query('GRANT EXECUTE ON FUNCTION edge_command_private.claim_order(uuid,uuid,uuid,uuid,text,text) TO chefos_edge_runtime');
  }
});

test('unknown database claim result cannot silently allow delegation', async () => {
  const { fenceOrderCommand, installSessionFence } = await installedFence();
  await database.adminPool.query(`CREATE OR REPLACE FUNCTION edge_command_private.claim_order(p_store uuid,p_key uuid,p_employee uuid,p_session uuid,p_device text,p_body text)
    RETURNS text LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS 'SELECT NULL::text'`);
  const input = command();
  try {
    await assert.rejects(fenceOrderCommand(database.runtimePool, input), { statusCode: 503, code: 'EDGE_COMMAND_FENCE_UNAVAILABLE' });
    assert.equal(await record(input), undefined);
  } finally {
    await installSessionFence(database.adminPool);
  }
});

test('installation refuses an unsafe SECURITY DEFINER owner', async () => {
  const { installSessionFence, fenceOrderCommand } = await installedFence();
  const input = command();
  await fenceOrderCommand(database.runtimePool, input);
  const original = await record(input);
  const unsafe = [
    ['ALTER ROLE chefos_edge_fence_owner BYPASSRLS', 'ALTER ROLE chefos_edge_fence_owner NOBYPASSRLS'],
    ['ALTER ROLE chefos_edge_fence_owner LOGIN', 'ALTER ROLE chefos_edge_fence_owner NOLOGIN'],
    ['GRANT chefos_core_runtime TO chefos_edge_fence_owner', 'REVOKE chefos_core_runtime FROM chefos_edge_fence_owner'],
  ];
  for (const [change, restore] of unsafe) {
    await database.adminPool.query(change);
    try {
      await assert.rejects(installSessionFence(database.adminPool), { message: 'EDGE_FENCE_OWNER_UNSAFE' });
      assert.deepEqual(await record(input), original);
    } finally {
      await database.adminPool.query(restore);
    }
  }
  await installSessionFence(database.adminPool);
});

test('reinstallation removes runtime CREATE from the private namespace', async () => {
  const { installSessionFence } = await installedFence();
  await database.adminPool.query('GRANT CREATE ON SCHEMA edge_command_private TO chefos_edge_runtime');
  try {
    await installSessionFence(database.adminPool);
    assert.equal((await database.runtimePool.query("SELECT has_schema_privilege(current_user,'edge_command_private','CREATE') AS allowed")).rows[0].allowed, false);
  } finally {
    await database.adminPool.query('REVOKE CREATE ON SCHEMA edge_command_private FROM chefos_edge_runtime');
  }
});

test('installation refuses foreign-owned Edge objects instead of adopting them', async () => {
  const { installSessionFence, fenceOrderCommand } = await installedFence();
  const input = command();
  await fenceOrderCommand(database.runtimePool, input);
  const original = await record(input);
  const objects = [
    ['SCHEMA edge_command_private', 'EDGE_FENCE_SCHEMA_UNSAFE'],
    ['TABLE edge_command_private.order_fence', 'EDGE_FENCE_OBJECT_UNSAFE'],
    ['FUNCTION edge_command_private.claim_order(uuid,uuid,uuid,uuid,text,text)', 'EDGE_FENCE_OBJECT_UNSAFE'],
  ];
  for (const [object, message] of objects) {
    await database.adminPool.query('ALTER ' + object + ' OWNER TO chefos_edge_runtime');
    try {
      await assert.rejects(installSessionFence(database.adminPool), { message });
      assert.deepEqual(await record(input), original);
    } finally {
      await database.adminPool.query('ALTER ' + object + ' OWNER TO chefos_edge_fence_owner');
    }
  }
  await installSessionFence(database.adminPool);
});

// Characterize the already-driven migration/claim against real PostgreSQL,
// including its durable state, concurrent conflicts and privilege boundary.
test('runtime may claim but cannot read mutate reset or replace the journal', async () => {
  const { fenceOrderCommand, installSessionFence } = await installedFence();
  const input = command();
  await fenceOrderCommand(database.runtimePool, input);
  const original = await record(input);
  const role = (await database.runtimePool.query(`SELECT session_user,current_user,rolsuper,rolbypassrls,rolcreatedb,rolcreaterole,rolreplication,
    pg_has_role(current_user,'chefos_edge_fence_owner','MEMBER') AS owner_member FROM pg_roles WHERE rolname=current_user`)).rows[0];
  assert.equal(role.session_user, 'chefos_edge_runtime');
  assert.equal(role.current_user, role.session_user);
  for (const flag of ['rolsuper', 'rolbypassrls', 'rolcreatedb', 'rolcreaterole', 'rolreplication', 'owner_member']) assert.equal(role[flag], false);
  const forbidden = [
    'SELECT * FROM edge_command_private.order_fence',
    `INSERT INTO edge_command_private.order_fence(store_id,request_key,employee_id,session_id,device_hash,body_hash)
      VALUES(gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),repeat('a',64),repeat('b',64))`,
    'UPDATE edge_command_private.order_fence SET session_id=gen_random_uuid()',
    'DELETE FROM edge_command_private.order_fence',
    'TRUNCATE edge_command_private.order_fence',
    'ALTER TABLE edge_command_private.order_fence ADD COLUMN forbidden text',
    'DROP TABLE edge_command_private.order_fence',
    'CREATE TABLE edge_command_private.forbidden(value text)',
    'DROP FUNCTION edge_command_private.claim_order(uuid,uuid,uuid,uuid,text,text)',
    'DROP SCHEMA edge_command_private CASCADE',
    'SET ROLE chefos_edge_fence_owner',
    'SELECT * FROM core_access_private.sessions',
  ];
  for (const sql of forbidden) await assert.rejects(database.runtimePool.query(sql), { code: '42501' });
  await assert.rejects(installSessionFence(database.runtimePool), { code: '42501' });
  assert.deepEqual(await record(input), original);
  const owner = (await database.adminPool.query(`SELECT rolcanlogin,rolsuper,rolbypassrls,rolcreatedb,rolcreaterole,rolreplication,
    pg_has_role(rolname,'chefos_core_runtime','MEMBER') AS core_member,
    has_table_privilege(rolname,'core_orders.orders','SELECT') AS core_orders_select
    FROM pg_roles WHERE rolname='chefos_edge_fence_owner'`)).rows[0];
  for (const flag of Object.keys(owner)) assert.equal(owner[flag], false);
  const fn = (await database.adminPool.query(`SELECT prosecdef,proconfig,r.rolname AS owner,
    NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') AS no_public_execute
    FROM pg_proc p JOIN pg_roles r ON r.oid=p.proowner WHERE p.oid='edge_command_private.claim_order(uuid,uuid,uuid,uuid,text,text)'::regprocedure`)).rows[0];
  assert.deepEqual(fn, { prosecdef: true, proconfig: ['search_path=pg_catalog'], owner: 'chefos_edge_fence_owner', no_public_execute: true });
});

test('caller search_path and temporary names cannot spoof the claim', async () => {
  const { fenceOrderCommand } = await installedFence();
  const runtime = new pg.Pool({ connectionString: database.connectionStrings.runtime, max: 1, connectionTimeoutMillis: 5000 });
  runtime.on('error', () => {});
  try {
    await runtime.query('CREATE TEMP TABLE order_fence(session_id uuid); SET search_path=pg_temp,public,pg_catalog');
    const input = command();
    const impostor = randomUUID();
    await runtime.query('INSERT INTO order_fence VALUES($1)', [impostor]);
    await fenceOrderCommand(runtime, input);
    await assert.rejects(fenceOrderCommand(runtime, { ...input, sessionId: impostor }), { statusCode: 409, code: 'EDGE_COMMAND_SESSION_CHANGED' });
    assert.equal((await record(input)).session_id, input.sessionId);
    assert.equal((await runtime.query('SELECT session_id FROM order_fence')).rows[0].session_id, impostor);
  } finally {
    await runtime.end();
  }
});

test('concurrent identical first claims share one immutable record', async () => {
  const { fenceOrderCommand } = await installedFence();
  const input = command();
  await Promise.all(Array.from({ length: 16 }, () => fenceOrderCommand(database.runtimePool, input)));
  assert.equal((await database.adminPool.query('SELECT count(*)::int AS n FROM edge_command_private.order_fence WHERE store_id=$1 AND request_key=$2', [input.storeId, input.requestKey])).rows[0].n, 1);
  const original = await record(input);
  await fenceOrderCommand(database.runtimePool, input);
  assert.deepEqual(await record(input), original);
});

test('concurrent different sessions admit only the winning identity', async () => {
  const { fenceOrderCommand } = await installedFence();
  const first = command();
  const second = { ...first, sessionId: randomUUID() };
  const inputs = Array.from({ length: 16 }, (_, index) => index % 2 ? second : first);
  const results = await Promise.allSettled(inputs.map(input => fenceOrderCommand(database.runtimePool, input)));
  const row = await record(first);
  results.forEach((result, index) => {
    if (inputs[index].sessionId === row.session_id) assert.equal(result.status, 'fulfilled');
    else {
      assert.equal(result.status, 'rejected');
      if (result.status === 'rejected') {
        assert.equal(result.reason.code, 'EDGE_COMMAND_SESSION_CHANGED');
        assert.equal(result.reason.statusCode, 409);
      }
    }
  });
  assert.equal((await database.adminPool.query('SELECT count(*)::int AS n FROM edge_command_private.order_fence WHERE store_id=$1 AND request_key=$2', [first.storeId, first.requestKey])).rows[0].n, 1);
});

test('an uncommitted conflicting claim is waited for then compared', async () => {
  const { fenceOrderCommand } = await installedFence();
  const input = command();
  const blocker = await database.runtimePool.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT edge_command_private.claim_order($1,$2,$3,$4,$5,$6)', [input.storeId, input.requestKey, input.employeeId, input.sessionId, input.deviceHash, 'c'.repeat(64)]);
    const pending = fenceOrderCommand(database.runtimePool, { ...input, sessionId: randomUUID() }).then(() => null, error => error);
    const deadline = Date.now() + 5000;
    let waiting = false;
    while (Date.now() < deadline && !waiting) {
      waiting = (await database.adminPool.query(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
        AND usename='chefos_edge_runtime' AND wait_event_type='Lock' AND query LIKE '%edge_command_private.claim_order%') AS waiting`)).rows[0].waiting;
      if (!waiting) await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(waiting, true, 'real INSERT conflict must wait for the uncommitted row');
    await blocker.query('COMMIT');
    const error = await pending;
    assert.equal(error?.code, 'EDGE_COMMAND_SESSION_CHANGED');
    assert.equal((await record(input)).session_id, input.sessionId);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
});

test('request key namespace is per store', async () => {
  const { fenceOrderCommand } = await installedFence();
  const first = command();
  const second = { ...command(), requestKey: first.requestKey };
  await fenceOrderCommand(database.runtimePool, first);
  await fenceOrderCommand(database.runtimePool, second);
  assert.equal((await record(first)).session_id, first.sessionId);
  assert.equal((await record(second)).session_id, second.sessionId);
});

test('claimed key survives a missing Core execution and is never automatically released', async () => {
  const { fenceOrderCommand } = await installedFence();
  const input = command();
  await fenceOrderCommand(database.runtimePool, input);
  // No Core call follows: interruption after claim deliberately leaves it fenced.
  await assert.rejects(fenceOrderCommand(database.runtimePool, { ...input, sessionId: randomUUID() }), { statusCode: 409, code: 'EDGE_COMMAND_SESSION_CHANGED' });
  await fenceOrderCommand(database.runtimePool, input);
  assert.equal((await record(input)).session_id, input.sessionId);
});

test('connection acquisition failure cannot allow forwarding', async () => {
  const { fenceOrderCommand } = await installedFence();
  const runtime = new pg.Pool({ connectionString: database.connectionStrings.runtime, max: 1, connectionTimeoutMillis: 5000 });
  await runtime.end();
  const input = command();
  await assert.rejects(fenceOrderCommand(runtime, input), { statusCode: 503, code: 'EDGE_COMMAND_FENCE_UNAVAILABLE' });
  assert.equal(await record(input), undefined);
});

test('PostgreSQL restart and concurrent reinstall preserve the original fence', { timeout: 120_000 }, async () => {
  const { fenceOrderCommand, installSessionFence } = await installedFence();
  const input = command();
  await fenceOrderCommand(database.runtimePool, input);
  const original = await record(input);
  await database.stop();
  database = await openPilotDatabase(fixtureOptions());
  await Promise.all([installSessionFence(database.adminPool), installSessionFence(database.adminPool)]);
  assert.deepEqual(await record(input), original);
  await fenceOrderCommand(database.runtimePool, input);
  await assert.rejects(fenceOrderCommand(database.runtimePool, { ...input, sessionId: randomUUID() }), { statusCode: 409, code: 'EDGE_COMMAND_SESSION_CHANGED' });
  assert.deepEqual(await record(input), original);
});
