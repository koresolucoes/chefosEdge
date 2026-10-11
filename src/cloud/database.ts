import type pg from 'pg';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { openPilotDatabase, assertPilotDataDirectory, pilotCoreRoot } from '../runtime/pilot-database.js';
import { pilotPoolDirectory, type PilotDatabase } from '../runtime/pilot-types.js';
import { verifyCoreSnapshot } from '../runtime/core-snapshot.js';
import { assertAccountPath, assertVerifiedBundle, type AccountDirectory } from './account.js';
import { EdgeAccountError, type EdgeSnapshot } from './contracts.js';
import { installOfflineGrantGuard } from './grant.js';

const coreCommit = '7c580613fb3bdd0b486d2665d73e02ed4506a549';
export interface AccountDatabaseOptions { account: AccountDirectory; port: number; databaseName: string; }
export type AccountDatabase = PilotDatabase;
export interface AccountStatus {
  mode: 'unbound' | 'bound'; store_id?: string; store_name?: string; company_name?: string;
  employee_count?: number; role_count?: number; offline_until?: string; issued_at?: string; expired?: boolean;
  employees?: { id: string; name: string; matricula: string; role_id: string }[];
}
/** New, explicit local account cluster only. Uses all 46 original migrations and restricted runtime. */
export async function openAccountDatabase(options: AccountDatabaseOptions): Promise<AccountDatabase> {
  assertAccountPath(options.account.dataDir);
  if (!/^chefos_edge_test_account(?:_[a-zA-Z0-9_-]+)?$/.test(options.databaseName) || !Number.isInteger(options.port) || options.port < 1024 || options.port > 65535) throw new EdgeAccountError('EDGE_DATABASE_TARGET_INVALID');
  await verifyCoreSnapshot(pilotCoreRoot, coreCommit);
  const database = await openPilotDatabase({ dataDir: options.account.dataDir, port: options.port, databaseName: options.databaseName });
  try {
    await installAccountState(database.adminPool); await installOfflineGrantGuard(database.adminPool);
    const { attachOfflineGrantClock } = await import('./runtime.js');
    attachOfflineGrantClock(database);
    return database;
  }
  catch (error) { await database.stop(); throw error; }
}
async function installAccountState(pool: pg.Pool): Promise<void> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN'); await c.query('SELECT pg_advisory_xact_lock(30103009)');
    await c.query(`
      DO $roles$ BEGIN
        IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='chefos_edge_account_owner') THEN
          CREATE ROLE chefos_edge_account_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
        END IF;
        IF EXISTS(SELECT 1 FROM pg_roles r WHERE rolname='chefos_edge_account_owner' AND
          (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls
            OR EXISTS(SELECT 1 FROM pg_auth_members m WHERE m.member=r.oid OR m.roleid=r.oid))) THEN
          RAISE EXCEPTION 'EDGE_ACCOUNT_OWNER_UNSAFE';
        END IF;
      END $roles$;
      CREATE SCHEMA IF NOT EXISTS edge_account_private AUTHORIZATION chefos_edge_account_owner;
      DO $owner$ DECLARE owner_id oid; BEGIN
        SELECT oid INTO STRICT owner_id FROM pg_roles WHERE rolname='chefos_edge_account_owner';
        IF (SELECT nspowner FROM pg_namespace WHERE nspname='edge_account_private') IS DISTINCT FROM owner_id
          OR EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='edge_account_private' AND c.relowner<>owner_id)
          OR EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='edge_account_private' AND p.proowner<>owner_id) THEN
          RAISE EXCEPTION 'EDGE_ACCOUNT_OBJECT_UNSAFE';
        END IF;
      END $owner$;
      REVOKE ALL ON SCHEMA edge_account_private FROM PUBLIC,chefos_core_runtime,chefos_edge_runtime;
      CREATE TABLE IF NOT EXISTS edge_account_private.receipts(
        request_id uuid PRIMARY KEY, nonce text NOT NULL UNIQUE, issuer text NOT NULL, store_id uuid NOT NULL,
        edge_id uuid NOT NULL, key_fingerprint text NOT NULL, request jsonb NOT NULL, ciphertext text NOT NULL,
        consumed_at timestamptz NOT NULL DEFAULT clock_timestamp()
      );
      ALTER TABLE edge_account_private.receipts OWNER TO chefos_edge_account_owner;
      CREATE TABLE IF NOT EXISTS edge_account_private.binding(
        singleton boolean PRIMARY KEY CHECK(singleton), issuer text NOT NULL, store_id uuid NOT NULL,
        owner_id uuid NOT NULL, edge_id uuid NOT NULL, key_fingerprint text NOT NULL,
        request_id uuid NOT NULL REFERENCES edge_account_private.receipts(request_id), snapshot_hash text NOT NULL,
        issued_at timestamptz NOT NULL, offline_until timestamptz NOT NULL, last_seen_at timestamptz NOT NULL,
        CHECK(offline_until>issued_at AND offline_until<=issued_at+interval '8 hours')
      );
      ALTER TABLE edge_account_private.binding OWNER TO chefos_edge_account_owner;
      REVOKE ALL ON ALL TABLES IN SCHEMA edge_account_private FROM PUBLIC,chefos_core_runtime,chefos_edge_runtime;
    `);
    await c.query('COMMIT');
  } catch (e) { await c.query('ROLLBACK'); throw e; }
  finally { c.release(); }
}
async function assertTarget(database: AccountDatabase, account: AccountDirectory): Promise<void> {
  if (pilotPoolDirectory(database.adminPool) !== account.dataDir || pilotPoolDirectory(database.runtimePool) !== account.dataDir) throw new EdgeAccountError('EDGE_DATABASE_TARGET_INVALID');
  const targets = await Promise.all([database.adminPool.query("SELECT current_database() AS db,host(inet_server_addr()) AS host,current_setting('port') AS port,session_user AS login"), database.runtimePool.query("SELECT current_database() AS db,host(inet_server_addr()) AS host,current_setting('port') AS port,session_user AS login")]);
  const [a,r] = targets.map(v => v.rows[0]);
  if (a.db !== r.db || a.host !== '127.0.0.1' || a.host !== r.host || a.port !== r.port || a.login !== 'chefos_edge_admin' || r.login !== 'chefos_edge_runtime' || !/^chefos_edge_test_account(?:_[a-zA-Z0-9_-]+)?$/.test(a.db)) throw new EdgeAccountError('EDGE_DATABASE_TARGET_INVALID');
  await assertPilotDataDirectory(database.adminPool, join(account.dataDir, 'postgres'));
}
async function materialize(c: pg.PoolClient, s: EdgeSnapshot): Promise<void> {
  // This is initial materialization of a fully validated, signed snapshot, NOT a runtime domain command or seed.
  await c.query('INSERT INTO core_identity.accounts(id,email,email_verified,display_name) VALUES($1,$2,$3,$4)', [s.owner.id,s.owner.email,s.owner.email_verified,s.owner.display_name]);
  await c.query('INSERT INTO core_tenancy.stores(id,owner_account_id,name,company_name) VALUES($1,$2,$3,$4)', [s.store.id,s.owner.id,s.store.name,s.store.company_name]); // Official trigger binds the owner.
  for (const r of s.roles) await c.query('INSERT INTO core_workforce.roles(id,store_id,name,permissions,denied_permissions,revision) VALUES($1,$2,$3,$4,$5,$6)', [r.id,r.store_id,r.name,JSON.stringify(r.permissions),JSON.stringify(r.denied_permissions),r.revision]);
  for (const e of s.employees) {
    await c.query('INSERT INTO core_workforce.people(id,store_id,display_name) VALUES($1,$2,$3)', [e.person_id,e.store_id,e.name]);
    await c.query('INSERT INTO core_workforce.employees(id,person_id,store_id,role_id,name,matricula,status,salary_type,employment_kind,hire_date,termination_date,revision) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)', [e.id,e.person_id,e.store_id,e.role_id,e.name,e.matricula,e.status,e.salary_type,e.employment_kind,e.hire_date,e.termination_date,e.revision]);
    await c.query('INSERT INTO core_access_private.pins(employee_id,pin_hash,version) VALUES($1,$2,$3)', [e.id,e.pin.hash,e.pin.version]);
  }
  // Only the signed timezone is materialized; remaining values are Core's internal defaults, not an imported cloud attendance policy.
  await c.query('INSERT INTO core_attendance.policies(store_id,revision,effective_from,timezone,created_by) VALUES($1,1,$2,$3,$4)', [s.store.id,s.issued_at,s.store.timezone,s.owner.id]);
}
function snapshotHash(s: EdgeSnapshot): string {
  // Signed material remains encrypted on disk; only a private fingerprint is stored for grant-only renewal.
  const data = { owner:s.owner, store:s.store, roles:[...s.roles].sort((a,b)=>a.id.localeCompare(b.id)), employees:[...s.employees].sort((a,b)=>a.id.localeCompare(b.id)) };
  return createHash('sha256').update(JSON.stringify(data)).digest('hex');
}
async function assertImportWindow(c: pg.PoolClient, s: EdgeSnapshot): Promise<void> {
  // Call only after acquiring binding's row lock. PostgreSQL retains sub-millisecond precision.
  const window = (await c.query(`WITH observed AS MATERIALIZED(SELECT edge_account_private.grant_now() AS now)
    SELECT now>=$1::timestamptz OR now>=date_trunc('second',$2::timestamptz) OR now<$3::timestamptz AS expired,
      now<greatest(b.last_seen_at,w.last_seen_at) AS rollback
    FROM observed LEFT JOIN edge_account_private.binding b ON b.singleton
      LEFT JOIN edge_account_private.clock_state w ON w.singleton`, [s.import_until,s.offline_until,s.issued_at])).rows[0];
  if (window.rollback) throw new EdgeAccountError('EDGE_CLOCK_ROLLBACK',403);
  if (window.expired) throw new EdgeAccountError('EDGE_BUNDLE_EXPIRED');
}
async function validateRenewal(c: pg.PoolClient, b: any, s: EdgeSnapshot, account: AccountDirectory): Promise<void> {
  if (b.issuer !== account.trust.issuer || b.store_id !== s.store.id || b.owner_id !== s.owner.id || b.edge_id !== s.edge_id || b.key_fingerprint !== account.fingerprint) throw new EdgeAccountError('EDGE_BINDING_MISMATCH',409);
  if (Date.parse(s.issued_at) <= b.issued_at.getTime()) throw new EdgeAccountError('EDGE_SNAPSHOT_ROLLBACK',409);
  const roles = (await c.query('SELECT id,revision FROM core_workforce.roles WHERE store_id=$1',[s.store.id])).rows;
  const employees = (await c.query('SELECT e.id,e.revision,p.version AS pin_version FROM core_workforce.employees e JOIN core_access_private.pins p ON p.employee_id=e.id WHERE e.store_id=$1',[s.store.id])).rows;
  if (roles.some(r=>s.roles.find(v=>v.id===r.id)?.revision!<r.revision) || employees.some(e=>{
    const v=s.employees.find(v=>v.id===e.id);return v && (v.revision<e.revision || v.pin.version<e.pin_version);
  })) throw new EdgeAccountError('EDGE_SNAPSHOT_ROLLBACK',409);
  // MVP renewal is a new cloud-signed grant, not a hidden bidirectional workforce sync.
  if (b.snapshot_hash !== snapshotHash(s)) throw new EdgeAccountError('EDGE_SNAPSHOT_CHANGED_REQUIRES_RECONCILIATION',409);
}
export async function importAccountBundle(database: AccountDatabase, account: AccountDirectory, bundle: string): Promise<AccountStatus> {
  return account.withPendingLock(async()=>{
  const verified = await account.verifyBundle(bundle); assertVerifiedBundle(verified);
  await assertTarget(database, account);
  const s = verified.snapshot, c = await database.adminPool.connect();
  try {
    await c.query('BEGIN ISOLATION LEVEL READ COMMITTED'); await c.query("SET LOCAL synchronous_commit='on'");
    await c.query('SELECT pg_advisory_xact_lock(30103009)');
    if ((await c.query('SELECT 1 FROM edge_account_private.receipts WHERE request_id=$1 OR nonce=$2', [s.request_id,s.nonce])).rowCount) throw new EdgeAccountError('EDGE_BUNDLE_REPLAY', 409);
    const pending = await account.pendingRequest();
    if (pending.request_id !== verified.request.request_id || pending.nonce !== s.nonce) throw new EdgeAccountError('EDGE_PENDING_CHANGED',409);
    const b = (await c.query('SELECT * FROM edge_account_private.binding FOR UPDATE')).rows[0];
    await assertImportWindow(c,s);
    for (const role of s.roles) {
      const valid = (await c.query('SELECT core_access.valid_role_permissions($1::jsonb) AND core_access.valid_role_actions($2::jsonb) AS valid',[JSON.stringify(role.permissions),JSON.stringify(role.denied_permissions)])).rows[0].valid;
      if (!valid) throw new EdgeAccountError('EDGE_ROLE_PERMISSIONS_INVALID');
    }
    if (!(await c.query('SELECT 1 FROM pg_timezone_names WHERE name=$1',[s.store.timezone])).rowCount) throw new EdgeAccountError('EDGE_TIMEZONE_INVALID');
    if (b) await validateRenewal(c,b,s,account);
    else {
      if ((await c.query('SELECT 1 FROM core_tenancy.stores UNION ALL SELECT 1 FROM core_identity.accounts LIMIT 1')).rowCount) throw new EdgeAccountError('EDGE_DATABASE_OCCUPIED',409);
      await c.query("SELECT set_config('chefos.account_id',$1,true)", [s.owner.id]);
      await materialize(c,s);
    }
    await c.query('INSERT INTO edge_account_private.receipts(request_id,nonce,issuer,store_id,edge_id,key_fingerprint,request,ciphertext) VALUES($1,$2,$3,$4,$5,$6,$7,$8)', [s.request_id,s.nonce,verified.issuer,s.store.id,s.edge_id,verified.fingerprint,JSON.stringify(verified.request),bundle]);
    if (b) await c.query('UPDATE edge_account_private.binding SET request_id=$1,issued_at=$2,offline_until=$3,last_seen_at=clock_timestamp() WHERE singleton',[s.request_id,s.issued_at,s.offline_until]);
    else await c.query('INSERT INTO edge_account_private.binding(singleton,issuer,store_id,owner_id,edge_id,key_fingerprint,request_id,snapshot_hash,issued_at,offline_until,last_seen_at) VALUES(true,$1,$2,$3,$4,$5,$6,$7,$8,$9,clock_timestamp())', [verified.issuer,s.store.id,s.owner.id,s.edge_id,verified.fingerprint,s.request_id,snapshotHash(s),s.issued_at,s.offline_until]);
    await assertImportWindow(c,s);
    await c.query('COMMIT');
  } catch (error) {
    await c.query('ROLLBACK');
    if (error instanceof EdgeAccountError) throw error;
    throw new EdgeAccountError('EDGE_IMPORT_FAILED', 409); // SQL errors may contain private row data.
  } finally { c.release(); }
  return readAccountStatus(database, account);
  });
}
export async function readAccountStatus(database: AccountDatabase, account: AccountDirectory): Promise<AccountStatus> {
  await assertTarget(database,account);
  const b = (await database.adminPool.query('SELECT * FROM edge_account_private.binding')).rows[0];
  if (!b) return { mode: 'unbound' };
  if (b.issuer !== account.trust.issuer || b.store_id !== account.trust.storeId || b.edge_id !== account.edgeId || b.key_fingerprint !== account.fingerprint) throw new EdgeAccountError('EDGE_BINDING_MISMATCH', 409);
  const receipt=(await database.adminPool.query('SELECT * FROM edge_account_private.receipts WHERE request_id=$1',[b.request_id])).rows[0];
  if(!receipt || receipt.issuer!==b.issuer || receipt.store_id!==b.store_id || receipt.edge_id!==b.edge_id || receipt.key_fingerprint!==b.key_fingerprint)throw new EdgeAccountError('EDGE_BINDING_MISMATCH',409);
  const verified=await account.verifyStoredReceipt(receipt.ciphertext,receipt.request);
  if(verified.owner.id!==b.owner_id || Date.parse(verified.offline_until)!==b.offline_until.getTime() || Date.parse(verified.issued_at)!==b.issued_at.getTime() || verified.request_id!==b.request_id || verified.nonce!==receipt.nonce || snapshotHash(verified)!==b.snapshot_hash)throw new EdgeAccountError('EDGE_BINDING_MISMATCH',409);
  const s = (await database.adminPool.query('SELECT name,company_name FROM core_tenancy.stores WHERE id=$1', [b.store_id])).rows[0];
  if (!s) throw new EdgeAccountError('EDGE_BINDING_MISSING', 409);
  const employees = (await database.adminPool.query('SELECT id,name,matricula,role_id FROM core_workforce.employees WHERE store_id=$1 AND status=\'ACTIVE\' ORDER BY name,id', [b.store_id])).rows;
  const roles = (await database.adminPool.query('SELECT count(*)::int AS n FROM core_workforce.roles WHERE store_id=$1 AND archived_at IS NULL', [b.store_id])).rows[0].n;
  return { mode: 'bound', store_id: b.store_id, store_name: s.name, company_name: s.company_name, employee_count: employees.length, role_count: roles, employees, offline_until: b.offline_until.toISOString(), issued_at: b.issued_at.toISOString(), expired: b.offline_until.getTime() <= Date.now() };
}
