// Real native PostgreSQL/server/TLS. Observe IO and inject only a fixture-owned
// directory junction after reservation, proving checks are repeated at use.
import { mock } from 'node:test';
import * as fs from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { fixture, removeFixture, junction, aclSnapshot, bytesSnapshot, bytesEqual, assertFree, portFree, exec, evidence } from './helpers.ts';
const mode = process.argv[2];
if (!['tls', 'backups'].includes(mode)) throw new Error('REVIEW_SERVER_PATH_REQUIRED');
const dir = await fixture(), outside = await fixture(), target = join(dir, mode);
const ports = [55495, 4840, 4841, 4842, 4843, 4844];
const actual = { ...fs }, namedExports = { ...actual }; let record = false, touches = 0;
for (const method of ['mkdir', 'readFile', 'open', 'chmod', 'rename', 'unlink']) namedExports[method] = async (...args) => {
  if (record && args.some(x => typeof x === 'string' && resolve(x).toLowerCase().startsWith(target.toLowerCase()))) touches++;
  return actual[method](...args);
};
mock.module('node:fs/promises', { namedExports });
const databaseModule = await import('../../../src/cloud/database.ts');
let pid, linked = false;
if (mode === 'tls') mock.module('../../../src/cloud/database.ts', { namedExports: { ...databaseModule, openAccountDatabase: async (...args) => {
  const database = await databaseModule.openAccountDatabase(...args);
  pid = Number((await actual.readFile(join(dir, 'postgres/postmaster.pid'), 'utf8')).split(/\r?\n/)[0]);
  await junction(target, outside); linked = true; record = true;
  return database;
} } });
const { startAccountServer } = await import('../../../src/cloud/server.ts');
const { fictionalIssuer } = await import('../edge-account/envelopes.ts');
const binary = await import('@embedded-postgres/windows-x64');
let server, guard = false, cleanupConfirmed = false;
try {
  await assertFree(ports);
  await actual.writeFile(join(outside, 'sentinel.txt'), 'synthetic external server path\n');
  const bytes = await bytesSnapshot(outside), acl = await aclSnapshot(outside), issuer = await fictionalIssuer();
  try {
    server = await startAccountServer({ dataDir: dir, trust: issuer.trust, dbPort: 55495, databaseName: 'chefos_edge_test_account_review_paths', ports: { core: 4840, auth: 4841, management: 4842, operational: 4843, setup: 4844 } });
    if (mode === 'backups') {
      pid = Number((await actual.readFile(join(dir, 'postgres/postmaster.pid'), 'utf8')).split(/\r?\n/)[0]);
      await junction(target, outside); linked = true; record = true;
      await server.backupAttendance();
    }
  } catch (error) { guard = error.message === 'EDGE_DIRECTORY_LINK_FORBIDDEN'; }
  record = false;
  const externalPreserved = bytesEqual(bytes, await bytesSnapshot(outside)) && (await aclSnapshot(outside)) === acl;
  if (linked) { await actual.unlink(target); linked = false; }
  await server?.stop();
  let statusStopped = false;
  try { await exec(binary.pg_ctl, ['-D', join(dir, 'postgres'), 'status'], { windowsHide: true, timeout: 5000 }); }
  catch (error) { statusStopped = error.code === 3; }
  let pidExited = false; try { process.kill(pid, 0); } catch (error) { pidExited = error.code === 'ESRCH'; }
  cleanupConfirmed = statusStopped && pidExited;
  for (const port of ports) cleanupConfirmed &&= await portFree(port);
  const facts = { mode, proof: 'real-filesystem-acl-native-pg-and-server', guard, noExternalIO: touches === 0, externalPreserved, cleanupConfirmed };
  await actual.mkdir(evidence, { recursive: true }); await actual.writeFile(join(evidence, 'last-server-path-' + mode + '.json'), JSON.stringify(facts, null, 2) + '\n');
  console.log(JSON.stringify(facts));
} finally {
  record = false; if (linked) await actual.unlink(target).catch(() => {});
  if (server && !cleanupConfirmed) await server.stop();
  if (cleanupConfirmed) { await removeFixture(dir); await removeFixture(outside); }
  else throw new Error('REVIEW_SERVER_PATH_CLEANUP_UNCONFIRMED_DATA_PRESERVED');
  mock.restoreAll();
}
