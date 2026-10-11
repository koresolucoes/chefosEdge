import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFile, link, unlink, readFile, lstat } from 'node:fs/promises';
import { securePilotFile } from '../src/runtime/pilot-database.js';
import { secureAccountDirectory } from '../src/cloud/private-files.js';
import { fixture, removeFixture, addPublicRead, aclSnapshot } from './support/review-files/helpers.js';

test('private helpers reject multiply-linked files before changing shared external bytes/ACL', { timeout: 30_000 }, async () => {
  const dir = await fixture(), outside = await fixture();
  const external = join(outside, 'shared.txt'), alias = join(dir, 'identity.json');
  try {
    await writeFile(external, 'externally owned fixture content\n'); await addPublicRead(external);
    await link(external, alias);
    assert.ok((await lstat(alias)).nlink > 1, 'real same-volume hardlink exists');
    const before = await readFile(external), acl = await aclSnapshot(external), rootAcl = await aclSnapshot(dir);
    for (const action of [() => securePilotFile(alias), () => secureAccountDirectory(dir)]) {
      let rejected = false;
      try { await action(); } catch (error) { rejected = error instanceof Error && error.message === 'EDGE_DIRECTORY_LINK_FORBIDDEN'; }
      assert.equal(rejected, true, 'hardlink guard must reject before DACL/chmod');
      assert.equal((await readFile(external)).equals(before), true, 'shared external bytes untouched');
      assert.equal(await aclSnapshot(external) === acl, true, 'shared external ACL untouched');
      assert.equal(await aclSnapshot(dir) === rootAcl, true, 'root ACL untouched');
    }
  } finally { await unlink(alias).catch(() => {}); await removeFixture(dir); await removeFixture(outside); }
});
