// Real filesystem/ACL; module instrumentation observes attempted IO only.
import { mock } from 'node:test';
import * as fs from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fixture, removeFixture, junction, aclSnapshot, bytesSnapshot, bytesEqual } from './helpers.ts';

const dir = await fixture(), outside = await fixture();
let record = false, touches = 0;
const observed = join(dir, 'edge-private').toLowerCase(), original = { ...fs };
const namedExports = { ...original };
for (const method of ['open', 'readFile', 'chmod', 'rename', 'unlink']) namedExports[method] = async (...args) => {
  if (record && args.some(x => typeof x === 'string' && resolve(x).toLowerCase().startsWith(observed))) touches++;
  return original[method](...args);
};
mock.module('node:fs/promises', { namedExports });
const { fictionalIssuer } = await import('../edge-account/envelopes.ts');
const { reserveAccountDirectory } = await import('../../../src/cloud/account.ts');
const { writePilotJson } = await import('../../../src/runtime/pilot-database.ts');
try {
  const issuer = await fictionalIssuer(), account = await reserveAccountDirectory({ dataDir: dir, trust: issuer.trust });
  await account.createRequest();
  await original.rename(join(dir, 'edge-private'), join(dir, 'private-original'));
  await original.writeFile(join(outside, 'pending.json'), await original.readFile(join(dir, 'private-original/pending.json')));
  const bytes = await bytesSnapshot(outside), acl = await aclSnapshot(outside);
  await junction(join(dir, 'edge-private'), outside);
  const facts = {};
  for (const [name, action] of [['pendingRead', () => account.pendingRequest()], ['pendingWrite', () => account.createRequest()], ['atomicWrite', () => writePilotJson(join(dir, 'edge-private/new-state.json'), { version: 1 })]]) {
    touches = 0; record = true; let guard = false;
    try { await action(); } catch (error) { guard = error.message === 'EDGE_DIRECTORY_LINK_FORBIDDEN'; }
    finally { record = false; }
    facts[name] = { guard, noExternalIO: touches === 0, externalPreserved: bytesEqual(bytes, await bytesSnapshot(outside)) && (await aclSnapshot(outside)) === acl };
  }
  console.log(JSON.stringify(facts));
} finally { record = false; await original.unlink(join(dir, 'edge-private')).catch(() => {}); await removeFixture(dir); await removeFixture(outside); mock.restoreAll(); }
