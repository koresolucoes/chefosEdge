import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdir, writeFile, copyFile, unlink } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { fictionalIssuer } from './support/edge-account/envelopes.js';
import { fixture, removeFixture, junction, aclSnapshot, addPublicRead, bytesSnapshot, bytesEqual, exec, node, root } from './support/review-files/helpers.js';

async function sparse(project: string) {
  for (const source of ['src/cloud/account.ts', 'src/cloud/private-files.ts', 'src/cloud/contracts.ts', 'src/cloud/validation.ts', 'src/runtime/pilot-database.ts', 'src/runtime/pilot-types.ts']) {
    const target = join(project, source); await mkdir(join(target, '..'), { recursive: true }); await copyFile(join(root, source), target);
  }
  await writeFile(join(project, 'package.json'), JSON.stringify({ type: 'module' }));
  await junction(join(project, 'node_modules'), join(root, 'node_modules'));
  await mkdir(join(project, '.runtime')); await junction(join(project, '.runtime/core'), join(root, '.runtime/core'));
}

for (const placement of ['.data', 'account', 'edge-private', 'postgres/pg_tblspc', 'edge-private/pending.json', 'tls']) {
  test(`physical reservation ancestry ${placement}: rejects before IO and preserves external bytes/ACL`, { timeout: 60_000 }, async () => {
    const host = await fixture(), outside = await fixture(), project = join(host, 'project');
    let linked = '';
    try {
      await sparse(project);
      await writeFile(join(outside, 'sentinel.txt'), 'owned external sentinel\n'); await addPublicRead(outside);
      const bytes = await bytesSnapshot(outside), acl = await aclSnapshot(outside);
      const account = join(project, '.data/edge-account-negative');
      if (placement === '.data') linked = join(project, '.data');
      else if (placement === 'account') { await mkdir(join(project, '.data')); linked = account; }
      else { await mkdir(account, { recursive: true }); linked = join(account, placement); await mkdir(join(linked, '..'), { recursive: true }); }
      await junction(linked, outside);
      const issuer = await fictionalIssuer();
      const result = await exec(node, ['--experimental-test-module-mocks', '--disable-warning=ExperimentalWarning', '--import', 'tsx', 'tests/support/review-files/ancestry-probe.mjs', project], { env: { ...process.env, EDGE_REVIEW_PUBLIC_TRUST: JSON.stringify(issuer.trust) }, windowsHide: true, timeout: 50_000 });
      const facts = JSON.parse(result.stdout.trim());
      assert.equal(facts.guard, true, 'specific physical guard rejects before mkdir/ACL/read/bootstrap');
      assert.equal(facts.noExternalIO, true, 'no filesystem mutation/read through alias');
      assert.equal(bytesEqual(bytes, await bytesSnapshot(outside)), true);
      assert.equal(await aclSnapshot(outside) === acl, true);
    } finally { if (linked) await unlink(linked).catch(() => {}); await removeFixture(host); await removeFixture(outside); }
  });
}

test('unrelated readonly dependency/Core junctions do not block safe reserved data', { timeout: 60_000 }, async () => {
  const host = await fixture(), project = join(host, 'project');
  try {
    await sparse(project); const issuer = await fictionalIssuer();
    const { reserveAccountDirectory } = await import(pathToFileURL(join(project, 'src/cloud/account.ts')).href);
    const account = await reserveAccountDirectory({ dataDir: join(project, '.data/edge-account-allowed'), trust: issuer.trust });
    const request = await account.createRequest();
    assert.equal(request.edge_id === account.edgeId, true);
    assert.equal((await account.pendingRequest()).request_id === request.request_id, true);
  } finally { await removeFixture(host); }
});
