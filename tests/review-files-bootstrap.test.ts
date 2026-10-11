import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFile, unlink, readFile, readdir } from 'node:fs/promises';
import { reserveAccountDirectory } from '../src/cloud/account.js';
import { openAccountDatabase } from '../src/cloud/database.js';
import { assertPilotDataDirectory } from '../src/runtime/pilot-database.js';
import { fictionalIssuer } from './support/edge-account/envelopes.js';
import { fixture, removeFixture, junction, aclSnapshot, addPublicRead, bytesSnapshot, bytesEqual, exec, node, assertFree } from './support/review-files/helpers.js';

const guard = (error: unknown) => error instanceof Error && error.message === 'EDGE_DIRECTORY_LINK_FORBIDDEN';
test('PostgreSQL bootstrap rejects a cluster junction before settings/lock/bootstrap/ACL side effects', { timeout: 60_000 }, async () => {
  const dir = await fixture(), outside = await fixture();
  let database: Awaited<ReturnType<typeof openAccountDatabase>> | undefined;
  try {
    await assertFree([55495]);
    const issuer = await fictionalIssuer(), account = await reserveAccountDirectory({ dataDir: dir, trust: issuer.trust });
    await writeFile(join(outside, 'PG_VERSION'), '16\n');
    await writeFile(join(outside, 'sentinel.txt'), 'external synthetic cluster\n');
    await addPublicRead(dir); await addPublicRead(outside);
    const rootAcl = await aclSnapshot(dir), outsideAcl = await aclSnapshot(outside), bytes = await bytesSnapshot(outside), names = await readdir(dir);
    await junction(join(dir, 'postgres'), outside);
    let rejected = false;
    try { database = await openAccountDatabase({ account, port: 55495, databaseName: 'chefos_edge_test_account_review_files' }); }
    catch (error) { rejected = guard(error); }
    assert.equal(rejected, true, 'physical bootstrap guard must run before native bootstrap');
    assert.equal(await aclSnapshot(dir) === rootAcl, true);
    assert.equal(await aclSnapshot(outside) === outsideAcl, true);
    assert.equal(bytesEqual(bytes, await bytesSnapshot(outside)), true);
    assert.deepEqual((await readdir(dir)).filter(x => x !== 'postgres').sort(), names.sort(), 'no settings/bootstrap lock created');
    await assertFree([55495]);
  } finally {
    await database?.stop(); await unlink(join(dir, 'postgres')).catch(() => {});
    await removeFixture(dir); await removeFixture(outside);
  }
});

test('cluster challenge rejects a junction before creating a probe or invoking privileged SQL', { timeout: 30_000 }, async () => {
  const dir = await fixture(), outside = await fixture();
  try {
    await writeFile(join(outside, 'sentinel.txt'), 'external challenge fixture\n');
    const before = await bytesSnapshot(outside), acl = await aclSnapshot(outside);
    await junction(join(dir, 'postgres'), outside);
    let queries = 0, rejected = false;
    const logicPool = { query: async () => { queries++; return { rows: [{ data: Buffer.alloc(32) }] }; } };
    try { await assertPilotDataDirectory(logicPool as any, join(dir, 'postgres')); }
    catch (error) { rejected = guard(error); }
    assert.equal(rejected, true, 'specific physical guard must precede challenge open');
    assert.equal(queries, 0, 'logic-only negative pool is never called');
    assert.equal(bytesEqual(before, await bytesSnapshot(outside)), true);
    assert.equal(await aclSnapshot(outside) === acl, true);
  } finally { await unlink(join(dir, 'postgres')).catch(() => {}); await removeFixture(dir); await removeFixture(outside); }
});

test('runtime reads, locks and atomic writes recheck changed private ancestry before any file IO', { timeout: 90_000 }, async () => {
  const output = await exec(node, ['--experimental-test-module-mocks', '--disable-warning=ExperimentalWarning', '--import', 'tsx', 'tests/support/review-files/io-guard-probe.mjs'], { timeout: 80_000, windowsHide: true });
  const facts = JSON.parse(output.stdout.trim());
  for (const name of ['pendingRead', 'pendingWrite', 'atomicWrite']) {
    assert.equal(facts[name].guard, true, `${name} uses physical guard`);
    assert.equal(facts[name].noExternalIO, true, `${name} rejects before read/create/rename/ACL`);
    assert.equal(facts[name].externalPreserved, true, `${name} preserves external bytes/ACL`);
  }
});
