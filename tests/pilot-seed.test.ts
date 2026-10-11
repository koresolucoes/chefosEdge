import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

async function pilotModule(name: string) {
  const file = resolve('src/runtime/' + name + '.ts');
  assert.ok(await access(file).then(() => true, () => false), name + ' implementation is required');
  return import(pathToFileURL(file).href);
}

test('native pilot database migrates under a restricted login and survives reopen without resetting data', { timeout: 120_000 }, async () => {
  const { openPilotDatabase } = await pilotModule('pilot-database');
  await mkdir(resolve('.data'), { recursive: true });
  const dir = await mkdtemp(resolve('.data/pilot-test-'));
  let database: any;
  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = 'postgresql://forbidden.invalid/production';
  try {
    database = await openPilotDatabase({ dataDir: dir, port: 55434, databaseName: 'chefos_edge_test_pilot' });
    const version = await database.runtimePool.query('SHOW server_version');
    assert.match(version.rows[0].server_version, /^17\./);
    const core = resolve('.runtime/core');
    const names = (await readdir(join(core, 'database/migrations'))).filter(n => n.endsWith('.sql')).sort();
    const applied = (await database.migrationPool.query('SELECT name,checksum FROM core_migrations.applied ORDER BY name')).rows;
    assert.equal(names.length, 46);
    assert.deepEqual(applied.map((r: any) => r.name), names);
    for (const row of applied) {
      assert.equal(row.checksum, createHash('sha256').update(await readFile(join(core, 'database/migrations', row.name))).digest('hex'));
    }
    const role = (await database.runtimePool.query(`SELECT session_user,current_user,rolsuper,rolbypassrls,rolcreatedb,rolcreaterole,
      pg_has_role(current_user,'chefos_core_runtime','MEMBER') AS runtime,
      pg_has_role(current_user,'chefos_edge_migrator','MEMBER') AS migrator
      FROM pg_roles WHERE rolname=current_user`)).rows[0];
    assert.equal(role.session_user, 'chefos_edge_runtime');
    assert.equal(role.current_user, role.session_user);
    assert.equal(role.runtime, true);
    for (const name of ['rolsuper', 'rolbypassrls', 'rolcreatedb', 'rolcreaterole', 'migrator']) assert.equal(role[name], false);
    await assert.rejects(database.runtimePool.query('CREATE ROLE forbidden_runtime_role'), { code: '42501' });
    const { Database } = await import(pathToFileURL(join(core, 'src/db/database.ts')).href);
    await new Database(database.runtimePool).ready();
    await database.adminPool.query('CREATE TABLE public.edge_persistence_probe(value text)');
    await database.adminPool.query("INSERT INTO public.edge_persistence_probe VALUES ('preserved')");
    const settingsBefore = await readFile(join(dir, 'settings.json'), 'utf8');
    await database.stop();
    database = await openPilotDatabase({ dataDir: dir, port: 55434, databaseName: 'chefos_edge_test_pilot' });
    assert.equal((await database.adminPool.query('SELECT value FROM public.edge_persistence_probe')).rows[0].value, 'preserved');
    assert.equal(await readFile(join(dir, 'settings.json'), 'utf8'), settingsBefore);
    assert.equal((await database.migrationPool.query('SELECT count(*)::int AS count FROM core_migrations.applied')).rows[0].count, names.length);
    for (const connection of Object.values(database.connectionStrings) as string[]) {
      const url = new URL(connection);
      assert.equal(url.hostname, '127.0.0.1');
      assert.equal(url.port, '55434');
      assert.equal(url.pathname, '/chefos_edge_test_pilot');
      assert.ok(url.password.length >= 32);
    }
    await database.adminPool.query('CREATE ROLE chefos_edge_extra NOLOGIN NOSUPERUSER NOBYPASSRLS');
    await database.adminPool.query('GRANT chefos_edge_extra TO chefos_edge_runtime');
    await assert.rejects(async () => {
      const unsafe = await openPilotDatabase({ dataDir: dir, port: 55434, databaseName: 'chefos_edge_test_pilot' });
      await unsafe.stop();
    }, { message: 'PILOT_RUNTIME_ROLE_UNSAFE' });
  } finally {
    if (previous === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previous;
    await database?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('persistent synthetic seed reuses Core command receipts and never exposes credentials in the public manifest', { timeout: 120_000 }, async () => {
  const { seedPilot } = await pilotModule('pilot-seed');
  const { openPilotDatabase } = await pilotModule('pilot-database');
  await mkdir(resolve('.data'), { recursive: true });
  const dir = await mkdtemp(resolve('.data/pilot-seed-test-'));
  let database: any;
  try {
    database = await openPilotDatabase({ dataDir: dir, port: 55434, databaseName: 'chefos_edge_test_seed' });
    const first = await seedPilot({ adminPool: database.adminPool, runtimePool: database.runtimePool });
    assert.equal(first.classification, 'SYNTHETIC_LOCAL_PILOT');
    for (const name of ['accountId', 'storeId', 'stationId', 'ingredientId', 'locationId', 'movementId', 'productId', 'recipeVersionId', 'menuId', 'menuVersionId', 'menuItemId', 'operationsRoleId', 'kdsRoleId']) {
      assert.match(first[name], /^[0-9a-f-]{36}$/);
    }
    assert.match(first.employees.pdv.id, /^[0-9a-f-]{36}$/);
    assert.match(first.employees.kds.id, /^[0-9a-f-]{36}$/);
    assert.equal(first.web.pdv.transport, 'WEB');
    assert.equal(first.web.kds.transport, 'WEB');
    const before = await database.adminPool.query(`SELECT
      (SELECT count(*)::int FROM core_inventory.movements) AS movements,
      (SELECT count(*)::int FROM core_workforce.employees) AS employees,
      (SELECT count(*)::int FROM core_tenancy.stores) AS stores,
      (SELECT count(*)::int FROM core_catalog.menu_versions) AS menus,
      (SELECT sum(quantity)::text FROM core_inventory.balances) AS stock`);
    const checkpoint = JSON.parse(await readFile(join(dir, 'pilot-access.json'), 'utf8'));
    checkpoint.draft.accidentalPrivateValue = 'TEST_PRIVATE_SENTINEL';
    checkpoint.draft.employees.pdv.accidentalPrivateValue = 'TEST_PRIVATE_SENTINEL';
    await writeFile(join(dir, 'pilot-access.json'), JSON.stringify(checkpoint), { mode: 0o600 });
    const second = await seedPilot({ adminPool: database.adminPool, runtimePool: database.runtimePool });
    assert.deepEqual(second, first);
    const after = await database.adminPool.query(`SELECT
      (SELECT count(*)::int FROM core_inventory.movements) AS movements,
      (SELECT count(*)::int FROM core_workforce.employees) AS employees,
      (SELECT count(*)::int FROM core_tenancy.stores) AS stores,
      (SELECT count(*)::int FROM core_catalog.menu_versions) AS menus,
      (SELECT sum(quantity)::text FROM core_inventory.balances) AS stock`);
    assert.deepEqual(after.rows, before.rows);
    assert.equal(before.rows[0].movements, 1);
    assert.equal(before.rows[0].employees, 2);
    assert.equal(before.rows[0].stores, 1);
    assert.equal(Number(before.rows[0].stock), 100);
    const publicText = await readFile(join(dir, 'pilot-manifest.json'), 'utf8');
    assert.deepEqual(JSON.parse(publicText), first);
    assert.doesNotMatch(publicText, /password|pin|enrollment|secret|token|postgresql|setup_url|\"code\"/i);
    const privateAccess = JSON.parse(await readFile(join(dir, 'pilot-access.json'), 'utf8'));
    for (const operator of ['pdv', 'kds']) {
      assert.match(privateAccess.employees[operator].pin, /^\d{4,8}$/);
      assert.match(privateAccess.web[operator].code, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    }
    const core = resolve('.runtime/core');
    const { CompanyRepository } = await import(pathToFileURL(join(core, 'src/modules/tenancy/repository/company-repository.ts')).href);
    assert.equal((await new CompanyRepository(database.runtimePool).find(first.accountId, first.storeId)).id, first.storeId);
    const { ItemRepository } = await import(pathToFileURL(join(core, 'src/modules/inventory/repository/item-repository.ts')).href);
    const item = await new ItemRepository(database.runtimePool).find(first.accountId, first.storeId, first.ingredientId);
    assert.equal(item.base_unit, 'g');
    assert.deepEqual(item.conversions, []);
    await database.stop();
    database = await openPilotDatabase({ dataDir: dir, port: 55434, databaseName: 'chefos_edge_test_seed' });
    assert.deepEqual(await seedPilot({ adminPool: database.adminPool, runtimePool: database.runtimePool }), first);
    await database.adminPool.query("UPDATE core_devices.pairings SET expires_at=clock_timestamp()-interval '1 second' WHERE id=ANY($1::uuid[])", [[first.web.pdv.pairingId, first.web.kds.pairingId]]);
    const refreshed = await seedPilot({ adminPool: database.adminPool, runtimePool: database.runtimePool });
    assert.notEqual(refreshed.web.pdv.pairingId, first.web.pdv.pairingId, 'expired WEB pairings can be renewed locally');
    assert.notEqual(refreshed.web.kds.pairingId, first.web.kds.pairingId);
    assert.equal(refreshed.storeId, first.storeId);
    assert.equal((await database.adminPool.query('SELECT count(*)::int AS count FROM core_inventory.movements')).rows[0].count, 1);
    assert.equal((await database.adminPool.query('SELECT count(*)::int AS count FROM core_attendance.punches')).rows[0].count, 2);
  } finally {
    await database?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('private NATIVE fixtures have real WORKING punches and runtime authorization for PDV, caixa and KDS', { timeout: 120_000 }, async () => {
  const { openPilotDatabase } = await pilotModule('pilot-database');
  const { seedPilot } = await pilotModule('pilot-seed');
  await mkdir(resolve('.data'), { recursive: true });
  const dir = await mkdtemp(resolve('.data/pilot-working-test-'));
  let database: any;
  try {
    database = await openPilotDatabase({ dataDir: dir, port: 55434, databaseName: 'chefos_edge_test_working' });
    const manifest = await seedPilot({ adminPool: database.adminPool, runtimePool: database.runtimePool });
    const access = JSON.parse(await readFile(join(dir, 'pilot-access.json'), 'utf8'));
    assert.ok(access.native?.pdv && access.native?.kds, 'private NATIVE operational fixtures are required');
    const core = resolve('.runtime/core');
    const load = (file: string) => import(pathToFileURL(join(core, 'src', file)).href);
    const [{ AccessRepository }, { AttendanceRepository }, { DeviceRepository }, { hashSecret }, { OrderRepository }, { orderLineInput, createOrderInput, transitionInput, paymentInput, cents, revision: revisionSchema }] = await Promise.all([
      load('modules/operational-access/repository/access-repository.ts'), load('modules/attendance/repository/attendance-repository.ts'),
      load('modules/devices/repository/device-repository.ts'), load('modules/devices/domain/devices.ts'), load('modules/orders/repository/order-repository.ts'), load('modules/orders/domain/contracts.ts'),
    ]);
    const sessions = new AccessRepository(database.runtimePool), attendance = new AttendanceRepository(database.runtimePool), devices = new DeviceRepository(database.runtimePool), orders = new OrderRepository(database.runtimePool);
    const actors: Record<string, any> = {};
    for (const operator of ['pdv', 'kds']) {
      const fixture = access.native[operator];
      assert.equal(fixture.transport, 'NATIVE');
      const context = await sessions.resolve(fixture.enrollmentSecret, fixture.operatorToken, 'NATIVE');
      assert.equal(context.employee.id, manifest.employees[operator].id);
      assert.equal(context.status, 'WORKING');
      assert.equal(manifest.employees[operator].attendanceStatus, 'WORKING');
      const state = await attendance.current({ secret: fixture.enrollmentSecret, operator: fixture.operatorToken, transport: 'NATIVE' });
      assert.equal(state.status, 'WORKING');
      assert.equal(state.sequence, 1);
      assert.equal((await devices.self(fixture.enrollmentSecret, 'NATIVE')).trust_status, 'TRUSTED');
      actors[operator] = { kind: 'OPERATOR', storeId: manifest.storeId, employeeId: context.employee.id, sessionId: context.session_id, stationId: context.station_id, transport: 'NATIVE', deviceHash: hashSecret(fixture.enrollmentSecret), sessionHash: hashSecret(fixture.operatorToken) };
    }
    const role = (await database.adminPool.query('SELECT permissions FROM core_workforce.roles WHERE id=$1', [manifest.operationsRoleId])).rows[0];
    for (const key of ['employee.self', 'pos.use', 'cashier.use', 'kds.use', 'orders.create', 'cashier.open', 'kds.start']) assert.ok(role.permissions.includes(key), 'operations role grants ' + key);
    const quoted = await orders.quote(actors.pdv, manifest.storeId, { type: 'QUICK_SALE', lines: [orderLineInput.parse({ menu_version_id: manifest.menuVersionId, menu_item_id: manifest.menuItemId, quantity: '1' })] });
    assert.equal(quoted.total_cents, '1234');
    assert.equal((await orders.currentCashier(actors.pdv, manifest.storeId)).cashier, null);
    assert.deepEqual((await orders.tickets(actors.kds, manifest.storeId, { include_finished: false })).tickets, []);
    await assert.rejects(() => orders.currentCashier(actors.kds, manifest.storeId), { code: 'ACCESS_DENIED' });
    // Integration characterization of the reused Core: one seed meal really reaches
    // KDS, consumes stock, is paid, completed and included in the cashier closing.
    const openingKey = randomUUID();
    const opening = await orders.openCashier(actors.pdv, manifest.storeId, { opening_cents: '1000' }, openingKey);
    assert.equal((await orders.openCashier(actors.pdv, manifest.storeId, { opening_cents: '1000' }, openingKey)).cashier.id, opening.cashier.id);
    const input = createOrderInput.parse({ type: 'QUICK_SALE', lines: [{ menu_version_id: manifest.menuVersionId, menu_item_id: manifest.menuItemId, quantity: '1' }] });
    const saleKey = randomUUID();
    const sale = await orders.create(actors.pdv, manifest.storeId, input, saleKey);
    assert.equal(sale.total_cents, '1234');
    assert.equal((await orders.create(actors.pdv, manifest.storeId, input, saleKey)).id, sale.id);
    const board = await orders.tickets(actors.kds, manifest.storeId, { include_finished: false });
    assert.equal(board.tickets.length, 1);
    const started = await orders.transition(actors.kds, manifest.storeId, board.tickets[0].id, transitionInput.parse({ action: 'START_TICKET', revision: board.tickets[0].revision }), randomUUID());
    assert.equal(started.ticket.status, 'IN_PREPARATION');
    const ready = await orders.transition(actors.kds, manifest.storeId, started.ticket.id, transitionInput.parse({ action: 'MARK_READY', revision: started.ticket.revision }), randomUUID());
    const served = await orders.transition(actors.kds, manifest.storeId, ready.ticket.id, transitionInput.parse({ action: 'MARK_DELIVERED', revision: ready.ticket.revision }), randomUUID());
    assert.equal(served.order.production_status, 'COMPLETED');
    const latest = await orders.find(actors.pdv, manifest.storeId, sale.id);
    const paid = await orders.pay(actors.pdv, manifest.storeId, sale.id, paymentInput.parse({ revision: latest.revision, payments: [{ method: 'CASH', amount_cents: '1234', tendered_cents: '1500', tip_cents: '0' }] }), randomUUID());
    assert.equal(paid.balance_cents, '0');
    assert.equal(paid.payments[0].change_cents, '266');
    assert.equal((await orders.complete(actors.pdv, manifest.storeId, sale.id, { revision: paid.revision }, randomUUID())).status, 'COMPLETED');
    const cashier = (await orders.currentCashier(actors.pdv, manifest.storeId)).cashier;
    const closed = await orders.closeCashier(actors.pdv, manifest.storeId, cashier.id, { revision: revisionSchema.parse(cashier.revision), counted_cents: cents.parse('2234'), notes: '', counted_breakdown: [{ method: 'CASH', counted_cents: cents.parse('2234') }] }, randomUUID());
    assert.equal(closed.cashier.expected_cents, '2234');
    assert.equal(closed.cashier.variance_cents, '0');
    const stock = (await database.adminPool.query('SELECT trim_scale(sum(quantity))::text AS physical,trim_scale(sum(reserved_quantity))::text AS reserved FROM core_inventory.balances WHERE item_id=$1', [manifest.ingredientId])).rows[0];
    assert.deepEqual(stock, { physical: '99', reserved: '0' });
    for (const table of ['core_access_private.pins', 'core_access_private.sessions', 'core_workforce_private.details']) {
      await assert.rejects(database.runtimePool.query('SELECT * FROM ' + table), { code: '42501' });
    }
    const punches = (await database.adminPool.query('SELECT employee_id,action,sequence::int AS sequence FROM core_attendance.punches ORDER BY employee_id')).rows;
    assert.equal(punches.length, 2);
    assert.ok(punches.every((p: any) => p.action === 'CLOCK_IN' && p.sequence === 1));
    await seedPilot({ adminPool: database.adminPool, runtimePool: database.runtimePool });
    assert.equal((await database.adminPool.query('SELECT count(*)::int AS count FROM core_attendance.punches')).rows[0].count, 2);
    assert.equal((await database.adminPool.query('SELECT trim_scale(sum(quantity))::text AS physical FROM core_inventory.balances WHERE item_id=$1', [manifest.ingredientId])).rows[0].physical, '99', 'reseed must not replenish consumed seed stock');
    await database.stop();
    database = await openPilotDatabase({ dataDir: dir, port: 55434, databaseName: 'chefos_edge_test_working' });
    assert.equal((await new AccessRepository(database.runtimePool).resolve(access.native.pdv.enrollmentSecret, access.native.pdv.operatorToken, 'NATIVE')).status, 'WORKING');
    await database.adminPool.query('UPDATE core_access_private.sessions SET locked_at=clock_timestamp() WHERE id=$1', [access.native.pdv.sessionId]);
    await seedPilot({ adminPool: database.adminPool, runtimePool: database.runtimePool });
    const renewed = JSON.parse(await readFile(join(dir, 'pilot-access.json'), 'utf8'));
    assert.ok(renewed.native.pdv.operatorToken !== access.native.pdv.operatorToken, 'locked private test session is renewed by real local PIN login');
    assert.equal((await new AccessRepository(database.runtimePool).resolve(renewed.native.pdv.enrollmentSecret, renewed.native.pdv.operatorToken, 'NATIVE')).status, 'WORKING');
    assert.equal((await database.adminPool.query('SELECT count(*)::int AS count FROM core_attendance.punches')).rows[0].count, 2);
    const proof = { secret: renewed.native.pdv.enrollmentSecret, operator: renewed.native.pdv.operatorToken, transport: 'NATIVE' };
    await new AttendanceRepository(database.runtimePool).punch(proof, { action: 'CLOCK_OUT', sequence: 1 }, randomUUID());
    const afterClockOut = await seedPilot({ adminPool: database.adminPool, runtimePool: database.runtimePool });
    assert.equal(afterClockOut.employees.pdv.attendanceStatus, 'OFF_SHIFT', 'seed reflects real attendance without clocking a user in again');
    assert.equal((await new AttendanceRepository(database.runtimePool).current(proof)).status, 'OFF_SHIFT');
    assert.equal((await database.adminPool.query('SELECT count(*)::int AS count FROM core_attendance.punches')).rows[0].count, 3);
  } finally {
    await database?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('provision CLI writes durable public paths and exits without printing private access', { timeout: 120_000 }, async () => {
  const script = resolve('scripts/provision-pilot.ts');
  assert.ok(await access(script).then(() => true, () => false), 'provision-pilot CLI implementation is required');
  await mkdir(resolve('.data'), { recursive: true });
  const dir = await mkdtemp(resolve('.data/pilot-cli-test-'));
  let database: any;
  try {
    const result = await promisify(execFile)(process.execPath, ['--import', 'tsx', script, '--data-dir=' + dir, '--port=55434', '--database=chefos_edge_test_cli'], { timeout: 90_000 });
    assert.equal(result.stderr, '');
    const output = JSON.parse(result.stdout);
    assert.equal(output.manifestPath, join(dir, 'pilot-manifest.json'));
    assert.equal(output.accessPath, join(dir, 'pilot-access.json'));
    assert.equal(output.classification, 'SYNTHETIC_LOCAL_PILOT');
    await promisify(execFile)(process.execPath, [resolve('node_modules/typescript/bin/tsc'), '--target', 'ES2023', '--module', 'NodeNext', '--moduleResolution', 'NodeNext', '--esModuleInterop', '--skipLibCheck', '--strict', '--outDir', 'dist', '--rootDir', '.', 'scripts/provision-pilot.ts'], { timeout: 60_000 });
    const compiled = await promisify(execFile)(process.execPath, ['--import', 'tsx', resolve('dist/scripts/provision-pilot.js'), '--data-dir=' + dir, '--port=55434', '--database=chefos_edge_test_cli'], { timeout: 90_000 });
    assert.equal(compiled.stderr, '');
    assert.deepEqual(JSON.parse(compiled.stdout), output, 'compiled CLI uses the same pinned Core and persistent state');
    assert.doesNotMatch(result.stdout, /postgresql:|enrollmentSecret|operatorToken|\"pin\"|\"code\"|password/);
    const manifest = JSON.parse(await readFile(output.manifestPath, 'utf8'));
    assert.equal(output.storeId, manifest.storeId);
    const settings = JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8'));
    const privateAccess = JSON.parse(await readFile(output.accessPath, 'utf8'));
    if (process.platform === 'win32') {
      for (const file of [join(dir, 'settings.json'), output.accessPath]) {
        const acl = await promisify(execFile)('icacls.exe', [file]);
        assert.ok(!acl.stdout.includes('(I)'), 'private files have an explicit owner-only Windows ACL');
      }
    }
    for (const url of Object.values(settings.connectionStrings) as string[]) assert.ok(!result.stdout.includes(url), 'DB URL is private');
    for (const operator of ['pdv', 'kds']) {
      assert.ok(!result.stdout.includes(privateAccess.employees[operator].pin), 'PIN is private');
      assert.ok(!result.stdout.includes(privateAccess.native[operator].enrollmentSecret), 'enrollment is private');
      assert.ok(!result.stdout.includes(privateAccess.native[operator].operatorToken), 'session is private');
    }
    const { openPilotDatabase } = await pilotModule('pilot-database');
    database = await openPilotDatabase({ dataDir: dir, port: 55434, databaseName: 'chefos_edge_test_cli' });
    assert.equal((await database.adminPool.query('SELECT count(*)::int AS count FROM core_attendance.punches')).rows[0].count, 2);
  } finally {
    await database?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
