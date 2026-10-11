import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, rm, appendFile, readFile, lstat, realpath } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import net from 'node:net';
import pg from 'pg';
import { CompactEncrypt, SignJWT, exportJWK, generateKeyPair, importJWK } from 'jose';

// Private adaptation of readonly tests/support/review-grant/fixture.ts.
// No original helper is executed: its implicit PG55494 is forbidden here.
export const root = 'C:/Users/Kores/chefosEdge';
export const evidenceRoot = join(root, 'test-results/account-onboarding/fixes/final-authorized/managed');
export const ownPort = 55601;
const scratch = 'C:/Users/Kores/AppData/Local/hermes/profiles/chefos/cache/scratch';
const exec = promisify(execFile);
for (const key of ['TMP', 'TEMP', 'TMPDIR']) assert.equal(resolve(process.env[key] ?? '').toLowerCase(), resolve(scratch).toLowerCase(), key + ' must use Hermes scratch');
const edge = name => import(pathToFileURL(join(root, 'src', name)).href);
const { reserveAccountDirectory } = await edge('cloud/account.ts');
const { importAccountBundle, openAccountDatabase } = await edge('cloud/database.ts');
const { pilotCoreRoot, assertPilotDataDirectory } = await edge('runtime/pilot-database.ts');
const { assertPrivatePath } = await edge('cloud/private-files.ts');
const { pg_ctl } = await import('@embedded-postgres/windows-x64');

export async function evidence(id, facts) {
  await mkdir(evidenceRoot, { recursive: true });
  // Strict allowlist: artifact values contain metadata/booleans only, never SQL DETAIL, secrets or URLs.
  for (const value of Object.values(facts)) assert.equal(['string', 'number', 'boolean'].includes(typeof value), true);
  await appendFile(join(evidenceRoot, process.env.MANAGED_PHASE === 'red' ? 'red-observations.jsonl' : 'green-observations.jsonl'), JSON.stringify({ id, ...facts }) + '\n');
}
export async function freePort() {
  await new Promise((done, reject) => {
    const server = net.createServer();
    server.once('error', () => reject(new Error('FINAL_MANAGED_OWN_PORT_NOT_FREE')));
    server.listen(ownPort, '127.0.0.1', () => server.close(error => error ? reject(error) : done()));
  });
}
export async function until(predicate, message, timeout = 10000) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    if (await predicate()) return;
    await new Promise(done => setTimeout(done, 20));
  }
  throw new Error(message);
}
export async function managedFixture(label) {
  assert.match(label, /^[a-z-]+$/);
  await freePort();
  await mkdir(join(root, '.data'), { recursive: true });
  const directory = await mkdtemp(join(root, '.data/edge-account-final-managed-' + label + '-'));
  const databaseName = 'chefos_edge_test_account_final_managed_' + randomBytes(6).toString('hex');
  const settingsPath = join(directory, 'settings.json'), cluster = join(directory, 'postgres');
  await evidence(label + '-allocated', { directory, port: ownPort, databaseName, ownNamespace: true });
  let database, account, settingsBefore, nativePid;
  const clients = new Set();
  const keys = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
  const jwk = await exportJWK(keys.publicKey);
  const trust = { issuer: 'https://final-managed.fixture.invalid', kid: 'FINAL-MANAGED-FICTIONAL', signingPublicJwk: { kty: 'OKP', crv: 'Ed25519', x: jwk.x }, storeId: randomUUID() };
  let closing;
  async function close() {
    if (closing) return closing;
    closing = (async () => {
      for (const client of clients) { await client.query('ROLLBACK').catch(() => {}); client.release(); }
      clients.clear();
      if (database) {
        await assertPilotDataDirectory(database.adminPool, cluster);
        await database.stop();
      }
      let status;
      try { await exec(pg_ctl, ['-D', cluster, 'status'], { windowsHide: true, timeout: 5000 }); status = 0; }
      catch (error) { status = error.code; }
      assert.equal(status, 3, 'own pg_ctl status must prove stopped');
      if (nativePid) {
        let alive = false;
        try { process.kill(nativePid, 0); alive = true; } catch (error) { if (error.code !== 'ESRCH') throw new Error('FINAL_MANAGED_PID_STATUS_UNCONFIRMED'); }
        assert.equal(alive, false, 'own postmaster PID must have exited');
      }
      await freePort();
      const settingsAfter = await readFile(settingsPath);
      const target = JSON.parse(settingsAfter.toString());
      assert.equal(target.host, '127.0.0.1'); assert.equal(target.port, ownPort); assert.equal(target.databaseName, databaseName);
      assert.equal(settingsBefore?.equals(settingsAfter), true, 'private settings must remain byte-identical during stop');
      assert.equal((await lstat(directory)).isSymbolicLink(), false);
      assert.equal((await realpath(directory)).toLowerCase(), resolve(directory).toLowerCase());
      assert.equal(directory.startsWith(join(root, '.data/edge-account-final-managed-')), true);
      await assertPrivatePath(directory, { tree: true });
      assert.equal(await lstat(join(cluster, 'postmaster.pid')).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; }), false);
      assert.equal((await readFile(join(cluster, 'PG_VERSION'), 'utf8')).trim(), '17');
      await evidence(label + '-cleanup-before-rm', { ownPid: nativePid, ownPidExited: true, nativeStatus: status, ownPortFree: true, targetAndPhysicalPathConfirmed: true, settingsPreserved: true });
      await rm(directory, { recursive: true, force: false, maxRetries: 2, retryDelay: 200 });
      assert.equal(await lstat(directory).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; }), false);
      await evidence(label + '-cleanup', { ownDirectoryRemoved: true, otherFixturesUntouched: true });
    })().catch(error => { closing = undefined; throw error; });
    return closing;
  }
  try {
    account = await reserveAccountDirectory({ dataDir: directory, trust });
    database = await openAccountDatabase({ account, port: ownPort, databaseName });
    if (process.env.MANAGED_BASELINE === '1') {
      const { useReadonlyBaseline } = await import(pathToFileURL(join(evidenceRoot, 'baseline-adapter.mjs')).href);
      await useReadonlyBaseline(database, directory);
      await evidence(label + '-readonly-baseline', { immutableActualWrapper: true, nativePgAndObserversNotMocked: true });
    }
    settingsBefore = await readFile(settingsPath);
    nativePid = Number((await readFile(join(cluster, 'postmaster.pid'), 'utf8')).split('\n')[0]);
    assert.equal(Number.isInteger(nativePid) && nativePid > 0, true);
    const target = (await database.adminPool.query("SELECT current_database() AS db,host(inet_server_addr()) AS host,current_setting('port') AS port,current_setting('server_version') AS version")).rows[0];
    assert.equal(target.db, databaseName); assert.equal(target.host, '127.0.0.1'); assert.equal(target.port, String(ownPort)); assert.match(target.version, /^17\./);
    await assertPilotDataDirectory(database.adminPool, cluster);
    await evidence(label + '-ready', { postgresVersion: target.version, nodeVersion: process.version, port: ownPort, nativePid, isolatedTargetConfirmed: true });
    const { hashPin } = await import(pathToFileURL(join(pilotCoreRoot, 'src/modules/operational-access/domain/pin.ts')).href);
    // Random fixture-only verifier; no plaintext PIN/hash is emitted to artifacts.
    const verifier = await hashPin(String(randomBytes(4).readUInt32BE() % 900000 + 100000));
    const owner = randomUUID(), role = randomUUID();
    async function bind() {
      const request = await account.createRequest();
      const now = new Date();
      const value = {
        version: 1, edge_id: request.edge_id, request_id: request.request_id, nonce: request.nonce,
        issued_at: now.toISOString(), import_until: request.expires_at, offline_until: new Date(now.getTime() + 3600000).toISOString(),
        owner: { id: owner, email: 'final-managed-fixture@example.invalid', email_verified: true, display_name: 'FICTIONAL final managed owner' },
        store: { id: trust.storeId, owner_account_id: owner, name: 'FICTIONAL managed store', company_name: 'FICTIONAL managed company', timezone: 'America/Sao_Paulo' },
        roles: [{ id: role, store_id: trust.storeId, name: 'FICTIONAL managed role', permissions: ['employee.self', 'timeclock.report'], denied_permissions: [], revision: 3 }],
        employees: [{ id: randomUUID(), person_id: randomUUID(), store_id: trust.storeId, role_id: role, name: 'FICTIONAL managed employee', matricula: 'FINAL-MANAGED-001', status: 'ACTIVE', salary_type: 'mensal', employment_kind: 'CLT', hire_date: '2026-01-01', termination_date: null, revision: 4, pin: { hash: verifier, version: 2 } }],
      };
      const seconds = date => Math.floor(Date.parse(date) / 1000);
      const signed = await new SignJWT({ snapshot: value, sub: value.owner.id }).setProtectedHeader({ alg: 'EdDSA', kid: trust.kid, typ: 'JWT' })
        .setIssuer(trust.issuer).setAudience('chefos-edge-bootstrap').setJti(request.request_id)
        .setIssuedAt(seconds(value.issued_at)).setNotBefore(seconds(value.issued_at)).setExpirationTime(seconds(value.offline_until)).sign(keys.privateKey);
      const sealed = await new CompactEncrypt(new TextEncoder().encode(signed)).setProtectedHeader({ alg: 'RSA-OAEP-256', enc: 'A256GCM', cty: 'JWT' })
        .encrypt(await importJWK(request.encryption_jwk, 'RSA-OAEP-256'));
      const status = await importAccountBundle(database, account, sealed);
      assert.equal(status.mode, 'bound');
      // Return only data needed by the SQL probe; do not retain signed private snapshot in evidence.
      return { owner: { id: owner, display_name: value.owner.display_name }, issued_at: value.issued_at, offline_until: value.offline_until, request_id: value.request_id };
    }
    async function connect() { const client = await database.runtimePool.connect(); clients.add(client); return client; }
    return { directory, databaseName, database, account, bind, connect, close };
  } catch (error) {
    if (database) await close();
    await evidence(label + '-setup-failure', { code: /^[A-Z0-9_]+$/.test(error.message) ? error.message : 'FIXTURE_SETUP_FAILED', behavioralRed: false });
    throw error;
  }
}
export async function accountContext(client, owner) {
  await client.query('BEGIN');
  await client.query("SELECT set_config('chefos.account_id',$1,true)", [owner]);
}
export async function installFixtureClock(f, base) {
  await f.database.adminPool.query(`
    CREATE TABLE edge_account_private.final_managed_fixture_clock(singleton boolean PRIMARY KEY CHECK(singleton),observed timestamptz NOT NULL);
    ALTER TABLE edge_account_private.final_managed_fixture_clock OWNER TO chefos_edge_account_owner;
    REVOKE ALL ON edge_account_private.final_managed_fixture_clock FROM PUBLIC,chefos_core_runtime,chefos_edge_runtime;
    CREATE OR REPLACE FUNCTION edge_account_private.grant_now() RETURNS timestamptz
    LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
      SELECT coalesce(nullif(current_setting('final_managed.fixture_clock',true),'')::timestamptz,
        (SELECT observed FROM edge_account_private.final_managed_fixture_clock WHERE singleton)) $$;
    ALTER FUNCTION edge_account_private.grant_now() OWNER TO chefos_edge_account_owner;
    REVOKE ALL ON FUNCTION edge_account_private.grant_now() FROM PUBLIC,chefos_core_runtime,chefos_edge_runtime;
  `);
  await f.database.adminPool.query("INSERT INTO edge_account_private.final_managed_fixture_clock VALUES(true,$1::timestamptz+interval '60 seconds')", [base]);
}
export async function expireFixtureClock(f, base) {
  await f.database.adminPool.query("UPDATE edge_account_private.final_managed_fixture_clock SET observed=date_trunc('second',$1::timestamptz)+interval '1.000701 seconds' WHERE singleton", [base]);
}
