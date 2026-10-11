// Injection is test-only at Pool.end/pg_ctl's execFile seam. PostgreSQL and
// account composition stay native/real; recovery never kills global processes.
import { mock } from 'node:test';
import * as childProcess from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { readFile, readdir, writeFile, mkdir } from 'node:fs/promises';
import https from 'node:https';
import realPg from 'pg';
import { fixture, removeFixture, assertFree, portFree, evidence, exec } from './helpers.ts';
const mode = process.argv[2];
if (!['success', 'pool', 'pgctl', 'pgctl-success-without-stop', 'server-app', 'server-pool', 'server-clockpool'].includes(mode)) throw new Error('REVIEW_MODE_REQUIRED');
const dir = await fixture(mode.startsWith('server-') ? 'edge-account-review-files-' : 'review-cleanup-');
const cluster = join(dir, 'postgres'), ports = mode.startsWith('server-') ? [55495, 4840, 4841, 4842, 4843, 4844] : [55495];
const binaries = await import('@embedded-postgres/windows-x64');
let armed = false, injected = false, pgctlAttempts = 0;
const wrappedExec = (...args) => childProcess.execFile(...args);
wrappedExec[promisify.custom] = async (binary, args, options) => {
  if (binary === binaries.pg_ctl && args.includes('stop') && args.includes(cluster)) {
    pgctlAttempts++;
    if (mode === 'pgctl' && armed && !injected) { injected = true; throw new Error('REVIEW_INJECTED_PGCTL_STOP'); }
    if (mode === 'pgctl-success-without-stop' && armed && !injected) { injected = true; return { stdout: '', stderr: '' }; }
  }
  return promisify(childProcess.execFile)(binary, args, options);
};
mock.module('node:child_process', { namedExports: { ...childProcess, execFile: wrappedExec } });
const capturedPools = [];
if (mode === 'server-clockpool') {
  class CapturedPool extends realPg.Pool { constructor(...args) { super(...args); capturedPools.push(this); } }
  mock.module('pg', { defaultExport: { ...realPg, Pool: CapturedPool } });
}
const { openPilotDatabase } = await import('../../../src/runtime/pilot-database.ts');
let appCloseCalls = 0;
if (mode === 'server-app') {
  const runtime = await import('../../../src/cloud/runtime.ts');
  mock.module('../../../src/cloud/runtime.ts', { namedExports: { ...runtime, createBoundCore: async (...args) => {
    const app = await runtime.createBoundCore(...args), close = app.close.bind(app);
    app.close = async () => { appCloseCalls++; if (armed && !injected) { injected = true; throw new Error('REVIEW_INJECTED_APP_CLOSE'); } await close(); };
    return app;
  } } });
}
let db, server, pid, cleanupConfirmed = false;
const ended = new Set(), endCounts = { adminPool: 0, migrationPool: 0, runtimePool: 0 }, nativeEnd = {};
let clockPool, clockNativeEnd, clockEnded = false, clockEndCalls = 0;
async function running() {
  try { await exec(binaries.pg_ctl, ['-D', cluster, 'status'], { windowsHide: true, timeout: 5000 }); return true; }
  catch (error) { if (error.code === 3) return false; throw new Error('REVIEW_PG_STATUS_UNAVAILABLE'); }
}
function exited() { try { process.kill(pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; } }
try {
  await assertFree(ports);
  if (mode.startsWith('server-')) {
    const { startAccountServer } = await import('../../../src/cloud/server.ts');
    const { fictionalIssuer } = await import('../edge-account/envelopes.ts');
    const issuer = await fictionalIssuer();
    server = await startAccountServer({ dataDir: dir, trust: issuer.trust, dbPort: 55495, databaseName: 'chefos_edge_test_account_review_cleanup', ports: { core: 4840, auth: 4841, management: 4842, operational: 4843, setup: 4844 } });
    db = server.database;
    const ca = await readFile(join(dir, 'tls/cert.pem'));
    const health = await new Promise((accept, reject) => {
      const request = https.get({ hostname: 'localhost', port: 4841, path: '/health/live', ca, timeout: 5000 }, response => { response.resume(); response.on('end', () => accept(response.statusCode === 200)); response.on('error', reject); });
      request.on('error', reject); request.on('timeout', () => request.destroy(new Error('REVIEW_HEALTH_TIMEOUT')));
    });
    if (!health) throw new Error('REVIEW_TLS_HEALTH_REQUIRED');
  } else db = await openPilotDatabase({ dataDir: dir, port: 55495, databaseName: 'chefos_edge_test_review_cleanup' });
  const ready = (await db.runtimePool.query('SELECT 1 AS value')).rows[0].value === 1;
  pid = Number((await readFile(join(cluster, 'postmaster.pid'), 'utf8')).split(/\r?\n/)[0]);
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('REVIEW_OWNED_PID_REQUIRED');
  const settings = await readFile(join(dir, 'settings.json')), version = await readFile(join(cluster, 'PG_VERSION'));
  for (const name of Object.keys(endCounts)) {
    nativeEnd[name] = db[name].end.bind(db[name]);
    db[name].end = async () => {
      endCounts[name]++;
      if ((mode === 'pool' || mode === 'server-pool') && name === 'runtimePool' && !injected) { injected = true; throw new Error('REVIEW_INJECTED_POOL_END'); }
      await nativeEnd[name](); ended.add(name);
    };
  }
  if (mode === 'server-clockpool') {
    const candidates = capturedPools.filter(instance => !Object.keys(endCounts).some(name => db[name] === instance) && instance.options.connectionString === db.connectionStrings.admin);
    if (candidates.length !== 1) throw new Error('REVIEW_CLOCK_POOL_SEAM_NOT_UNIQUE');
    clockPool = candidates[0]; clockNativeEnd = clockPool.end.bind(clockPool);
    clockPool.end = async () => { clockEndCalls++; if (!injected) { injected = true; throw new Error('REVIEW_INJECTED_CLOCK_POOL_END'); } await clockNativeEnd(); clockEnded = true; };
  }
  armed = true;
  const stop = () => server ? server.stop() : db.stop();
  const first = await Promise.allSettled([stop(), stop()]);
  const firstRejected = first.every(x => x.status === 'rejected');
  const afterFailureRunning = await running();
  const afterFailureDataPreserved = (await readFile(join(dir, 'settings.json'))).equals(settings) && (await readFile(join(cluster, 'PG_VERSION'))).equals(version);
  const retry = await Promise.allSettled([stop(), stop()]);
  const retryResolved = retry.every(x => x.status === 'fulfilled');
  const retryStopped = !(await running()) && await portFree(55495) && exited();
  const callbackCounts = { ...endCounts };
  let retryClockPoolAlreadyEnded = false;
  if (mode === 'server-pool' && !retryResolved) {
    try { await db.stop(); } catch (error) { retryClockPoolAlreadyEnded = /end.*pool.*more than once/i.test(error.message); }
  }
  const facts = { mode, proof: 'native-postgresql17-windows-real-node24', ready, firstRejected, afterFailureRunning, afterFailureDataPreserved, retryResolved, retryStopped, callbackCounts, pgctlAttempts, appCloseCalls, retryClockPoolAlreadyEnded, clockEndCalls, clockPoolClosedBeforeRescue: mode === 'server-clockpool' ? clockEnded : null, serverTlsHealth: mode.startsWith('server-'), fallbackRequired: !retryStopped || (mode === 'server-clockpool' && !clockEnded) };
  await mkdir(evidence, { recursive: true });
  // Cleanup rescue for RED is confined to this exact test-owned cluster.
  for (const name of Object.keys(endCounts)) if (!ended.has(name)) { await nativeEnd[name](); ended.add(name); }
  if (clockPool && !clockEnded) { await clockNativeEnd(); clockEnded = true; }
  if (server) {
    try { await server.stop(); } catch { /* RED memoizes rejected stop; its listeners already closed. */ }
  }
  if (await running()) await exec(binaries.pg_ctl, ['-D', cluster, '-m', 'fast', '-w', '-t', '15', 'stop'], { windowsHide: true, timeout: 20_000 });
  cleanupConfirmed = !(await running()) && exited();
  for (const port of ports) cleanupConfirmed &&= await portFree(port);
  facts.cleanupConfirmed = cleanupConfirmed;
  facts.fixtureLocksRemoved = !(await readdir(dir)).some(name => name.endsWith('.lock'));
  facts.dataPreservedAfterStop = (await readFile(join(dir, 'settings.json'))).equals(settings) && (await readFile(join(cluster, 'PG_VERSION'))).equals(version);
  await writeFile(join(evidence, 'last-cleanup-' + mode + '.json'), JSON.stringify(facts, null, 2) + '\n');
  console.log(JSON.stringify(facts));
} finally {
  armed = false;
  if (clockPool && !clockEnded) { await clockNativeEnd(); clockEnded = true; }
  if (db && !cleanupConfirmed) {
    for (const name of Object.keys(endCounts)) if (!ended.has(name) && nativeEnd[name]) { try { await nativeEnd[name](); ended.add(name); } catch {} }
    if (await running()) await exec(binaries.pg_ctl, ['-D', cluster, '-m', 'fast', '-w', '-t', '15', 'stop'], { windowsHide: true, timeout: 20_000 });
    cleanupConfirmed = !(await running()) && (!pid || exited());
    for (const port of ports) cleanupConfirmed &&= await portFree(port);
  }
  if (cleanupConfirmed || !db) await removeFixture(dir);
  else throw new Error('REVIEW_CLEANUP_UNCONFIRMED_DATA_PRESERVED');
  mock.restoreAll();
}
