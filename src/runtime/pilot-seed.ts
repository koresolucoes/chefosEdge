import type pg from 'pg';
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { open, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { pilotCoreRoot, securePilotFile, writePilotJson } from './pilot-database.js';
import { pilotPoolDirectory, type PilotManifest, type PilotWebPairing, type SeedPilotOptions } from './pilot-types.js';

const core = (file: string) => import(pathToFileURL(join(pilotCoreRoot, 'src', file)).href);
const operators = ['pdv', 'kds'] as const;
interface NativeFixture {
  purpose: 'PRIVATE_TEST_FIXTURE_NOT_BROWSER';
  transport: 'NATIVE';
  enrollmentSecret: string;
  clockInKey: string;
  pairingId?: string;
  code?: string;
  deviceId?: string;
  operatorToken?: string;
  sessionId?: string;
  expiresAt?: string;
  bootstrapWorking?: boolean;
}
interface AccessState {
  schemaVersion: 1;
  classification: 'SYNTHETIC_LOCAL_PILOT';
  accountId: string;
  createdAt: string;
  commandKeys: Record<string, string>;
  inputIds: { step: string; ingredientLine: string; category: string; menuItem: string };
  employees: { pdv: { pin: string }; kds: { pin: string } };
  web: Partial<Record<'pdv' | 'kds', { pairingId: string; code: string; expiresAt: string }>>;
  native?: Partial<Record<'pdv' | 'kds', NativeFixture>>;
  draft: Partial<PilotManifest>;
}

/** Seed explicit fictional data through the pinned Core, never through hand-written domain SQL. */
export async function seedPilot({ adminPool, runtimePool }: SeedPilotOptions): Promise<PilotManifest> {
  const dataDir = pilotPoolDirectory(runtimePool);
  if (pilotPoolDirectory(adminPool) !== dataDir) throw new Error('PILOT_SEED_POOL_MISMATCH');
  const accessPath = join(dataDir, 'pilot-access.json');
  const manifestPath = join(dataDir, 'pilot-manifest.json');
  const lockPath = join(dataDir, '.seed.lock');
  const lock = await open(lockPath, 'wx', 0o600).catch(() => { throw new Error('PILOT_SEED_BUSY'); });
  const guard = await adminPool.connect();
  try {
    await guard.query('SELECT pg_advisory_lock(30103002)');
    const targets = await Promise.all([guard.query("SELECT current_database() AS database,host(inet_server_addr()) AS host,current_setting('port') AS port"), runtimePool.query("SELECT current_database() AS database,host(inet_server_addr()) AS host,current_setting('port') AS port,session_user AS login")]);
    const [a, r] = targets.map(result => result.rows[0]);
    if (a.database !== r.database || a.host !== '127.0.0.1' || r.host !== a.host || a.port !== r.port
      || !/^chefos_edge_(pilot|test)(?:[_a-zA-Z0-9-]*)$/.test(a.database) || r.login !== 'chefos_edge_runtime') throw new Error('PILOT_SEED_TARGET_INVALID');
    let state: AccessState;
    try {
      state = JSON.parse(await readFile(accessPath, 'utf8'));
      if (state.schemaVersion !== 1 || state.classification !== 'SYNTHETIC_LOCAL_PILOT') throw new Error('PILOT_ACCESS_INVALID');
      await securePilotFile(accessPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      // Refuse to adopt unrelated installations if local seed identity was lost.
      if ((await guard.query('SELECT 1 FROM core_tenancy.stores LIMIT 1')).rowCount) throw new Error('PILOT_ACCESS_MISSING_EXISTING_DATA');
      state = {
        schemaVersion: 1, classification: 'SYNTHETIC_LOCAL_PILOT', accountId: randomUUID(), createdAt: new Date().toISOString(),
        commandKeys: Object.fromEntries(['ingredient', 'receipt', 'product', 'menu', 'operations-role', 'kds-role', 'pdv-employee', 'kds-employee'].map(name => [name, randomUUID()])),
        inputIds: { step: randomUUID(), ingredientLine: randomUUID(), category: randomUUID(), menuItem: randomUUID() },
        employees: { pdv: { pin: String(randomInt(100000, 1000000)) }, kds: { pin: String(randomInt(100000, 1000000)) } }, web: {}, draft: {},
      };
      await writePilotJson(accessPath, state);
    }
    const checkpoint = () => writePilotJson(accessPath, state);
    const [{ Database }, { CompanyRepository }, { BaseDataRepository }, { baseFields }, { ItemRepository }, { itemFields }, { StockRepository }, { stockCommand }, { CatalogRepository }, { sheetInput }, { CommercialRepository }, { menuInput }, { WorkforceRepository }, { roleInput, employeeInput }, { hashPin }, { DeviceRepository }, { provisionInput, claimInput }, { operatorActionPermissions }, { AccessRepository }, { AttendanceRepository }, { punchInput }] = await Promise.all([
      core('db/database.ts'), core('modules/tenancy/repository/company-repository.ts'), core('modules/settings/repository/base-data-repository.ts'), core('modules/settings/domain/base-data.ts'),
      core('modules/inventory/repository/item-repository.ts'), core('modules/inventory/domain/items.ts'), core('modules/inventory/repository/stock-repository.ts'), core('modules/inventory/domain/stock.ts'),
      core('modules/catalog/repository/catalog-repository.ts'), core('modules/catalog/domain/contracts.ts'), core('modules/catalog/repository/commercial-repository.ts'), core('modules/catalog/domain/commercial.ts'),
      core('modules/workforce/repository/workforce-repository.ts'), core('modules/workforce/domain/contracts.ts'), core('modules/operational-access/domain/pin.ts'), core('modules/devices/repository/device-repository.ts'), core('modules/devices/domain/devices.ts'), core('modules/iam/domain/permission-catalog.ts'),
      core('modules/operational-access/repository/access-repository.ts'), core('modules/attendance/repository/attendance-repository.ts'), core('modules/attendance/domain/contracts.ts'),
    ]);
    const db = new Database(runtimePool);
    await db.ready();
    const account = state.accountId;
    const companies = new CompanyRepository(runtimePool);
    const stock = new StockRepository(runtimePool);
    const workforce = new WorkforceRepository(runtimePool, hashPin);
    const devices = new DeviceRepository(runtimePool, 'https://operacao.edge.local');
    const draft = state.draft;
    if (!draft.storeId) {
      await db.save({
        account: { id: account, email: 'test-edge-bootstrap@example.invalid', emailVerified: true, displayName: 'TEST_EDGE Bootstrap local (sintético)' },
        session: { id: randomUUID(), expiresAt: new Date(Date.now() + 3600_000).toISOString(), aal: 'aal1', amr: ['local-bootstrap'], authTime: new Date().toISOString() },
      });
      const stores = await companies.list(account);
      const existing = stores.find((s: any) => s.owner_account_id === account && s.name === 'TEST_EDGE Piloto');
      const store = existing ?? await companies.create(account, { name: 'TEST_EDGE Piloto', company_name: 'TEST_EDGE Restaurante fictício', cnpj: '', phone: '', address: '' });
      draft.storeId = store.id;
      await checkpoint();
    }
    const store = draft.storeId!;
    await companies.find(account, store);
    if (!draft.stationId) {
      draft.stationId = (await new BaseDataRepository(runtimePool).create(account, store, 'stations', baseFields.parse({ name: 'TEST_EDGE Cozinha' }))).id;
      await checkpoint();
    }
    if (!draft.ingredientId) {
      draft.ingredientId = (await new ItemRepository(runtimePool).create(account, store, itemFields.parse({ name: 'TEST_EDGE Ingrediente', base_unit: 'g', reference_cost: '0.01' }), state.commandKeys.ingredient)).id;
      await checkpoint();
    }
    if (!draft.locationId) {
      const overview = await stock.overview(account, store);
      draft.locationId = (overview.locations.find((location: any) => location.kind === 'CENTRAL') ?? await stock.location(account, store, 'TEST_EDGE Central', null)).id;
      await checkpoint();
    }
    if (!draft.movementId) {
      draft.movementId = (await stock.manage(account, store, stockCommand.parse({
        kind: 'RECEIPT', item_id: draft.ingredientId, location_id: draft.locationId, quantity: '100', unit: 'g', unit_cost: '0.01', lot_code: 'TEST_EDGE Sintético', expires_at: null, reason: 'Seed sintético local TEST_EDGE',
      }), state.commandKeys.receipt)).id;
      await checkpoint();
    }
    if (!draft.productId) {
      const sheet = await new CatalogRepository(runtimePool).save(account, store, sheetInput.parse({
        kind: 'PREPARED', name: 'TEST_EDGE Prato', available: true, sale_mode: 'UNIT', base_price: '12.34', yield_quantity: '1', yield_unit: 'un',
        steps: [{ id: state.inputIds.step, name: 'TEST_EDGE Preparar', station_id: draft.stationId, instructions: 'Receita fictícia do piloto' }],
        ingredients: [{ id: state.inputIds.ingredientLine, step_id: state.inputIds.step, item_id: draft.ingredientId, quantity: '1', unit: 'g' }],
      }), state.commandKeys.product);
      draft.productId = sheet.product.id;
      draft.recipeVersionId = sheet.version.id;
      await checkpoint();
    }
    if (!draft.menuId) {
      const menu = await new CommercialRepository(runtimePool).saveMenu(account, store, menuInput.parse({
        name: 'TEST_EDGE Menu PDV', timezone: 'America/Sao_Paulo', channels: ['DINE_IN', 'TAKEAWAY'], enabled: true, publication_channels: ['PDV'],
        categories: [{ id: state.inputIds.category, name: 'TEST_EDGE Pratos' }],
        items: [{ id: state.inputIds.menuItem, category_id: state.inputIds.category, product_id: draft.productId, recipe_version_id: draft.recipeVersionId, active: true }],
        groups: [], offers: [], schedules: [],
      }), state.commandKeys.menu);
      draft.menuId = menu.menu.id;
      draft.menuVersionId = menu.version.id;
      draft.menuItemId = menu.items[0].id;
      await checkpoint();
    }
    const denials = ['cashier.reopen', 'cashier.payments.refund', 'orders.cancel', 'orders.items.cancel', 'orders.discount', 'orders.items.discount'];
    if (!draft.operationsRoleId) {
      const capabilities = ['employee.self', 'pos.use', 'kds.use', 'cashier.use'];
      const actions = operatorActionPermissions.filter((permission: any) => permission.status === 'ACTIVE' && capabilities.includes(permission.operatorCapability) && !denials.includes(permission.key)).map((permission: any) => permission.key);
      draft.operationsRoleId = (await workforce.role(account, store, null, roleInput.parse({ name: 'TEST_EDGE Operações PDV/KDS/caixa', permissions: [...capabilities, ...actions], denied_permissions: denials }), state.commandKeys['operations-role'])).id;
      await checkpoint();
    }
    if (!draft.kdsRoleId) {
      const actions = operatorActionPermissions.filter((permission: any) => permission.status === 'ACTIVE' && permission.operatorCapability === 'kds.use').map((permission: any) => permission.key);
      draft.kdsRoleId = (await workforce.role(account, store, null, roleInput.parse({ name: 'TEST_EDGE Cozinha', permissions: ['employee.self', 'kds.use', ...actions], denied_permissions: [] }), state.commandKeys['kds-role'])).id;
      await checkpoint();
    }
    if (!draft.employees) {
      const pdv = await workforce.save(account, store, null, employeeInput.parse({ name: 'TEST_EDGE Operador PDV', role_id: draft.operationsRoleId, matricula: 'EDGE-PDV-001', pin: state.employees.pdv.pin }), state.commandKeys['pdv-employee']);
      const kds = await workforce.save(account, store, null, employeeInput.parse({ name: 'TEST_EDGE Operador KDS', role_id: draft.kdsRoleId, matricula: 'EDGE-KDS-001', pin: state.employees.kds.pin }), state.commandKeys['kds-employee']);
      draft.employees = { pdv: { id: pdv.id, name: pdv.name, roleId: draft.operationsRoleId!, attendanceStatus: 'OFF_SHIFT' }, kds: { id: kds.id, name: kds.name, roleId: draft.kdsRoleId!, attendanceStatus: 'OFF_SHIFT' } };
      await checkpoint();
    }
    for (const operator of operators) {
      const previous = state.web[operator];
      if (previous) {
        const pairing = (await guard.query('SELECT claimed_at,cancelled_at,expires_at<=clock_timestamp() AS expired FROM core_devices.pairings WHERE store_id=$1 AND id=$2', [store, previous.pairingId])).rows[0];
        if (!pairing) throw new Error('PILOT_WEB_PAIRING_MISSING');
        if (!pairing.claimed_at && (pairing.cancelled_at || pairing.expired)) {
          if (!pairing.cancelled_at) await devices.cancel(account, store, previous.pairingId);
          delete state.web[operator];
          await checkpoint();
        }
      }
      if (!state.web[operator]) {
        // A crash between provision and the private checkpoint cannot recover a hashed pairing code.
        // Cancel only orphan pairings with this synthetic identity before issuing a replacement.
        const name = operator === 'pdv' ? 'TEST_EDGE Caixa WEB' : 'TEST_EDGE KDS WEB';
        const fleet = await devices.fleet(account, store);
        for (const orphan of fleet.pairings.filter((pairing: any) => pairing.name === name)) await devices.cancel(account, store, orphan.id);
        const paired = await devices.provision(account, store, provisionInput.parse({
          device: { name, device_type: operator === 'pdv' ? 'WEB_TERMINAL' : 'KDS_TERMINAL', operational_profile: operator === 'pdv' ? 'CASHIER' : 'KDS', station_id: operator === 'kds' ? draft.stationId : null, gps_required: false }, replaces_device_id: null,
        }));
        state.web[operator] = { pairingId: paired.pairing_id, code: paired.code, expiresAt: new Date(paired.expires_at).toISOString() };
        await checkpoint();
      }
    }
    // These native terminals are separate from the unclaimed WEB pairings. Their
    // proofs exist exclusively in the private access file; a browser must use its own cookies.
    state.native ??= {};
    const sessions = new AccessRepository(runtimePool);
    const attendance = new AttendanceRepository(runtimePool);
    for (const operator of operators) {
      let fixture = state.native[operator];
      if (!fixture) {
        fixture = { purpose: 'PRIVATE_TEST_FIXTURE_NOT_BROWSER', transport: 'NATIVE', enrollmentSecret: randomBytes(32).toString('base64url'), clockInKey: randomUUID() };
        state.native[operator] = fixture;
        await checkpoint();
      }
      if (!fixture.deviceId) {
        const recovered = await devices.self(fixture.enrollmentSecret, 'NATIVE').catch((error: {code?: string}) => {
          if (error.code !== 'DEVICE_UNAUTHORIZED') throw error;
          return null;
        });
        if (recovered) {
          if (recovered.store_id !== store || recovered.trust_status !== 'TRUSTED') throw new Error('PILOT_NATIVE_DEVICE_INVALID');
          fixture.deviceId = recovered.device_id;
        } else {
          if (!fixture.code) {
            const name = operator === 'pdv' ? 'TEST_EDGE Caixa NATIVE (teste privado)' : 'TEST_EDGE KDS NATIVE (teste privado)';
            const fleet = await devices.fleet(account, store);
            for (const orphan of fleet.pairings.filter((pairing: any) => pairing.name === name)) await devices.cancel(account, store, orphan.id);
            const paired = await devices.provision(account, store, provisionInput.parse({ device: {
              name, device_type: process.platform === 'win32' ? 'WINDOWS_AGENT' : 'EDGE_NODE',
              operational_profile: operator === 'pdv' ? 'CASHIER' : 'KDS', station_id: operator === 'kds' ? draft.stationId : null, gps_required: false,
            }, replaces_device_id: null }));
            fixture.pairingId = paired.pairing_id;
            fixture.code = paired.code;
            await checkpoint();
          }
          const claim = claimInput.parse({ code: fixture.code, enrollment_secret: fixture.enrollmentSecret, transport: 'NATIVE', metadata: { app_version: 'TEST_EDGE_PILOT_PRIVATE' } });
          fixture.deviceId = (await devices.claim(claim.code, claim.enrollment_secret, claim.transport, claim.metadata, '127.0.0.1')).device_id;
        }
        await checkpoint();
      }
      if (fixture.operatorToken) {
        await sessions.resolve(fixture.enrollmentSecret, fixture.operatorToken, 'NATIVE').catch((error: {code?: string}) => {
          if (!['OPERATOR_UNAUTHORIZED', 'OPERATOR_LOCKED'].includes(error.code ?? '')) throw error;
          delete fixture!.operatorToken;
        });
      }
      if (!fixture.operatorToken) {
        const session = await sessions.login(fixture.enrollmentSecret, 'NATIVE', draft.employees![operator].id, state.employees[operator].pin, '127.0.0.1');
        fixture.operatorToken = session.token;
        fixture.sessionId = session.session_id;
        fixture.expiresAt = session.expires_at;
        await checkpoint();
      }
      const proof = { secret: fixture.enrollmentSecret, operator: fixture.operatorToken, transport: 'NATIVE' };
      const current = await attendance.current(proof);
      if (fixture.bootstrapWorking) {
        draft.employees![operator].attendanceStatus = current.status;
        continue; // Re-login is local; CLOCK_OUT/ON_BREAK must never become another seed CLOCK_IN.
      }
      if (current.status === 'OFF_SHIFT' && current.sequence === 0) {
        await attendance.punch(proof, punchInput.parse({ action: 'CLOCK_IN', sequence: current.sequence }), fixture.clockInKey);
      }
      const working = await attendance.current(proof);
      if (working.status !== 'WORKING') throw new Error('PILOT_INITIAL_ATTENDANCE_NOT_WORKING');
      draft.employees![operator].attendanceStatus = working.status;
      fixture.bootstrapWorking = true;
      await checkpoint();
    }
    const publicPairing = (operator: 'pdv' | 'kds'): PilotWebPairing => ({ pairingId: state.web[operator]!.pairingId, transport: 'WEB', expiresAt: state.web[operator]!.expiresAt });
    const manifest: PilotManifest = {
      schemaVersion: 1, classification: 'SYNTHETIC_LOCAL_PILOT', createdAt: state.createdAt, accountId: account,
      storeId: store, stationId: draft.stationId!, ingredientId: draft.ingredientId!, locationId: draft.locationId!, movementId: draft.movementId!,
      productId: draft.productId!, recipeVersionId: draft.recipeVersionId!, menuId: draft.menuId!, menuVersionId: draft.menuVersionId!, menuItemId: draft.menuItemId!,
      operationsRoleId: draft.operationsRoleId!, kdsRoleId: draft.kdsRoleId!,
      employees: {
        pdv: { id: draft.employees!.pdv.id, name: draft.employees!.pdv.name, roleId: draft.employees!.pdv.roleId, attendanceStatus: draft.employees!.pdv.attendanceStatus },
        kds: { id: draft.employees!.kds.id, name: draft.employees!.kds.name, roleId: draft.employees!.kds.roleId, attendanceStatus: draft.employees!.kds.attendanceStatus },
      },
      web: { pdv: publicPairing('pdv'), kds: publicPairing('kds') },
    };
    state.draft = manifest;
    await checkpoint();
    await writePilotJson(manifestPath, manifest);
    return manifest;
  } finally {
    await guard.query('SELECT pg_advisory_unlock(30103002)').finally(() => guard.release());
    await lock.close();
    await unlink(lockPath);
  }
}
