import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { securePilotFile } from '../src/runtime/pilot-database.js';
import { fixture, removeFixture, aclFacts, exec, node } from './support/review-files/helpers.js';

test('Windows ACL readback rejects a no-op setter with public ACEs still effective', { skip: process.platform !== 'win32', timeout: 45_000 }, async t => {
  const result = await exec(node, ['--experimental-test-module-mocks', '--disable-warning=ExperimentalWarning', '--import', 'tsx', 'tests/support/review-files/acl-readback-probe.mjs'], { windowsHide: true, timeout: 35_000 });
  const facts = JSON.parse(result.stdout.trim()); t.diagnostic(JSON.stringify(facts));
  assert.equal(facts.setterSuppressed, true);
  assert.equal(facts.rejected, true, 'effective DACL must be verified after applying it');
  assert.equal(facts.extraAceStillObserved, true, 'the unsafe effective ACEs actually remain');
});

test('Windows ACL path remains literal with Unicode, spaces and PowerShell metacharacters', { skip: process.platform !== 'win32', timeout: 30_000 }, async () => {
  const dir = await fixture();
  try {
    const path = join(dir, "segredo [ação] ; '$null.json");
    await writeFile(path, 'synthetic private bytes\n'); await securePilotFile(path);
    assert.equal((await aclFacts(path)).serviceOnly, true);
    assert.equal((await aclFacts(path)).protected, true);
  } finally { await removeFixture(dir); }
});
