import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdir, rename, writeFile, readFile, unlink } from 'node:fs/promises';
import { reserveAccountDirectory } from '../src/cloud/account.js';
import { fictionalIssuer } from './support/edge-account/envelopes.js';
import { fixture, removeFixture, junction, aclSnapshot, addPublicRead, bytesSnapshot, bytesEqual } from './support/review-files/helpers.js';

const guard = (error: unknown) => error instanceof Error && error.message === 'EDGE_DIRECTORY_LINK_FORBIDDEN';
test('reservation rejects a private descendant junction before touching root or external bytes/ACL', { timeout: 60_000 }, async () => {
  const dir = await fixture(), outside = await fixture();
  try {
    const issuer = await fictionalIssuer();
    await reserveAccountDirectory({ dataDir: dir, trust: issuer.trust });
    const privateDir = join(dir, 'edge-private');
    await rename(privateDir, join(dir, 'private-original'));
    await writeFile(join(outside, 'sentinel.txt'), 'owned external fixture bytes\n');
    await writeFile(join(outside, 'identity.json'), await readFile(join(dir, 'private-original/identity.json')));
    await addPublicRead(dir); await addPublicRead(outside);
    const rootAcl = await aclSnapshot(dir), outsideAcl = await aclSnapshot(outside), bytes = await bytesSnapshot(outside);
    await junction(privateDir, outside);
    let rejected = false;
    try { await reserveAccountDirectory({ dataDir: dir, trust: issuer.trust }); }
    catch (error) { rejected = guard(error); }
    assert.equal(rejected, true, 'physical guard must reject before ACL/bootstrap/read');
    assert.equal(await aclSnapshot(dir) === rootAcl, true, 'root ACL untouched on rejected subtree');
    assert.equal(await aclSnapshot(outside) === outsideAcl, true, 'external ACL untouched');
    assert.equal(bytesEqual(bytes, await bytesSnapshot(outside)), true, 'external bytes untouched');
  } finally {
    await unlink(join(dir, 'edge-private')).catch(() => {});
    await removeFixture(dir); await removeFixture(outside);
  }
});
