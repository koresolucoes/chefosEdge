import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, rm, appendFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import net from 'node:net';
import pg from 'pg';
import { CompactEncrypt, SignJWT, exportJWK, generateKeyPair, importJWK } from 'jose';
import { reserveAccountDirectory } from '../../../src/cloud/account.js';
import { importAccountBundle, openAccountDatabase } from '../../../src/cloud/database.js';
import { loadNativePostgresBinaries, pilotCoreRoot } from '../../../src/runtime/pilot-database.js';
import type { BootstrapRequest, EdgeSnapshot, EdgeTrust } from '../../../src/cloud/contracts.js';

export const evidenceRoot = resolve('test-results/account-onboarding/fixes/grant');
export async function evidence(id: string, facts: Record<string, string | number | boolean>) {
  await mkdir(evidenceRoot, { recursive: true });
  await appendFile(join(evidenceRoot, 'observations.jsonl'), JSON.stringify({ id, ...facts }) + '\n');
}
export async function freePort(port = 55494) {
  await new Promise<void>((done, reject) => {
    const server = net.createServer();
    server.once('error', () => reject(new Error('REVIEW_GRANT_OWN_PORT_NOT_FREE')));
    server.listen(port, '127.0.0.1', () => server.close(error => error ? reject(error) : done()));
  });
}
export async function until(predicate: () => Promise<boolean>, message: string, timeout = 10_000) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    if (await predicate()) return;
    await new Promise(done => setTimeout(done, 25));
  }
  throw new Error(message);
}
export async function reviewFixture(label: string) {
  assert.match(label, /^[a-z-]+$/);
  await freePort();
  await mkdir(resolve('.data'), { recursive: true });
  const directory = await mkdtemp(resolve('.data/edge-account-review-grant-' + label + '-'));
  const keys = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
  const jwk = await exportJWK(keys.publicKey);
  assert.equal(jwk.kty === 'OKP' && jwk.crv === 'Ed25519' && typeof jwk.x === 'string', true);
  const trust: EdgeTrust = { issuer: 'https://core.review-grant.invalid', kid: 'REVIEW-GRANT-FICTIONAL', signingPublicJwk: { kty: 'OKP', crv: 'Ed25519', x: jwk.x! }, storeId: randomUUID() };
  const account = await reserveAccountDirectory({ dataDir: directory, trust });
  let database = await openAccountDatabase({ account, port: 55494, databaseName: 'chefos_edge_test_account_review_grant' });
  const version = (await database.adminPool.query('SHOW server_version')).rows[0].server_version;
  assert.match(version, /^17\./);
  const { hashPin } = await import(pathToFileURL(join(pilotCoreRoot, 'src/modules/operational-access/domain/pin.ts')).href);
  const owner = randomUUID(), role = randomUUID();
  // Fictional credential is used only to construct a signed verifier; never logged or reset.
  const verifier: string = await hashPin('759241');
  const rawClients: pg.Client[] = [];
  async function snapshot(request: BootstrapRequest, seconds = 3600): Promise<EdgeSnapshot> {
    const now = new Date();
    return {
      version: 1, edge_id: request.edge_id, request_id: request.request_id, nonce: request.nonce,
      issued_at: now.toISOString(), import_until: request.expires_at, offline_until: new Date(now.getTime() + seconds * 1000).toISOString(),
      owner: { id: owner, email: 'fictional-review-grant@example.invalid', email_verified: true, display_name: 'FICTIONAL review grant owner' },
      store: { id: trust.storeId, owner_account_id: owner, name: 'FICTIONAL review grant store', company_name: 'FICTIONAL review grant company', timezone: 'America/Sao_Paulo' },
      roles: [{ id: role, store_id: trust.storeId, name: 'FICTIONAL review grant role', permissions: ['employee.self', 'timeclock.report'], denied_permissions: [], revision: 3 }],
      employees: [{ id: randomUUID(), person_id: randomUUID(), store_id: trust.storeId, role_id: role, name: 'FICTIONAL review grant employee', matricula: 'REVIEW-GRANT-001', status: 'ACTIVE', salary_type: 'mensal', employment_kind: 'CLT', hire_date: '2026-01-01', termination_date: null, revision: 4, pin: { hash: verifier, version: 2 } }],
    };
  }
  async function seal(request: BootstrapRequest, value: EdgeSnapshot) {
    const seconds = (date: string) => Math.floor(Date.parse(date) / 1000);
    const signed = await new SignJWT({ snapshot: value, sub: value.owner.id }).setProtectedHeader({ alg: 'EdDSA', kid: trust.kid, typ: 'JWT' })
      .setIssuer(trust.issuer).setAudience('chefos-edge-bootstrap').setJti(request.request_id)
      .setIssuedAt(seconds(value.issued_at)).setNotBefore(seconds(value.issued_at)).setExpirationTime(seconds(value.offline_until)).sign(keys.privateKey);
    return new CompactEncrypt(new TextEncoder().encode(signed)).setProtectedHeader({ alg: 'RSA-OAEP-256', enc: 'A256GCM', cty: 'JWT' })
      .encrypt(await importJWK(request.encryption_jwk, 'RSA-OAEP-256'));
  }
  async function bind(seconds = 3600) {
    const request = await account.createRequest();
    const value = await snapshot(request, seconds);
    await importAccountBundle(database, account, await seal(request, value));
    return value;
  }
  async function rawRuntime() {
    const client = new pg.Client({ connectionString: database.connectionStrings.runtime, connectionTimeoutMillis: 5000 });
    await client.connect(); rawClients.push(client);
    return client;
  }
  async function close() {
    for (const client of rawClients) await client.end();
    await database.stop();
    const { pg_ctl } = await loadNativePostgresBinaries();
    const exec = promisify(execFile);
    let stopped = false;
    try { await exec(pg_ctl, ['-D', join(directory, 'postgres'), 'status'], { windowsHide: true, timeout: 5000 }); }
    catch (error) { stopped = (error as { code?: number }).code === 3; }
    if (!stopped) {
      await exec(pg_ctl, ['-D', join(directory, 'postgres'), '-m', 'fast', '-w', '-t', '15', 'stop'], { windowsHide: true, timeout: 20_000 });
      try { await exec(pg_ctl, ['-D', join(directory, 'postgres'), 'status'], { windowsHide: true, timeout: 5000 }); }
      catch (error) { stopped = (error as { code?: number }).code === 3; }
    }
    assert.equal(stopped, true, 'native status must prove this fixture stopped before rm');
    await freePort();
    assert.equal(directory.startsWith(resolve('.data/edge-account-review-grant-')), true);
    await rm(directory, { recursive: true, force: false, maxRetries: 2, retryDelay: 200 });
    await evidence(label + '-cleanup', { nativeStopped: true, ownPortFree: true, ownDirectoryRemoved: true });
  }
  async function restart() {
    const previous = (await database.adminPool.query('SELECT pg_postmaster_start_time()::text AS started')).rows[0].started;
    await database.stop(); await freePort();
    const { pg_ctl } = await loadNativePostgresBinaries();
    let stopped = false;
    try { await promisify(execFile)(pg_ctl, ['-D', join(directory, 'postgres'), 'status'], { windowsHide: true, timeout: 5000 }); }
    catch (error) { stopped = (error as { code?: number }).code === 3; }
    assert.equal(stopped, true, 'native stop must be confirmed before reopening');
    database = await openAccountDatabase({ account, port: 55494, databaseName: 'chefos_edge_test_account_review_grant' });
    const restarted = (await database.adminPool.query('SELECT pg_postmaster_start_time()>$1::timestamptz AS restarted', [previous])).rows[0].restarted;
    assert.equal(restarted, true);
    await evidence(label + '-restart', { nativeStopped: stopped, nativeRestarted: restarted });
  }
  return { directory, get database() { return database; }, account, trust, snapshot, seal, bind, rawRuntime, restart, close };
}
export type ReviewFixture = Awaited<ReturnType<typeof reviewFixture>>;
export async function accountContext(client: pg.PoolClient | pg.Client, owner: string) {
  await client.query('BEGIN');
  await client.query("SELECT set_config('chefos.account_id',$1,true)", [owner]);
}
export async function waitBlocked(f: ReviewFixture, pid: number) {
  await until(async () => (await f.database.adminPool.query('SELECT cardinality(pg_blocking_pids($1))>0 AS blocked', [pid])).rows[0].blocked, 'REVIEW_GRANT_LOCK_WAIT_NOT_OBSERVED');
}
export async function waitExpired(f: ReviewFixture) {
  await until(async () => (await f.database.adminPool.query("SELECT clock_timestamp()>=date_trunc('second',offline_until) AS expired FROM edge_account_private.binding")).rows[0].expired, 'REVIEW_GRANT_REAL_EXPIRY_NOT_OBSERVED', 45_000);
}
export async function emptyImport(f: ReviewFixture) {
  for (const table of ['core_identity.accounts', 'core_tenancy.stores', 'core_workforce.roles', 'core_workforce.people', 'core_workforce.employees', 'core_access_private.pins', 'core_attendance.policies', 'edge_account_private.receipts', 'edge_account_private.binding']) {
    assert.equal((await f.database.adminPool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n, 0, table + ' must roll back');
  }
}
