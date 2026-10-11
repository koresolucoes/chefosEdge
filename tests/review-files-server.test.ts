import test from 'node:test';
import assert from 'node:assert/strict';
import { exec, node, assertFree } from './support/review-files/helpers.js';
for (const mode of ['tls', 'backups']) {
  test(`real account server rechecks ${mode} after reservation before private IO`, { timeout: 150_000 }, async t => {
    await assertFree([55495, 4840, 4841, 4842, 4843, 4844]);
    const result = await exec(node, ['--experimental-test-module-mocks', '--disable-warning=ExperimentalWarning', '--import', 'tsx', 'tests/support/review-files/server-path-probe.mjs', mode], { timeout: 135_000, windowsHide: true, maxBuffer: 1024 * 1024 });
    const facts = JSON.parse(result.stdout.trim()); t.diagnostic(JSON.stringify(facts));
    assert.equal(facts.guard, true, 'physical path guard is explicit');
    assert.equal(facts.noExternalIO, true, 'no mkdir/read/write/ACL through external junction');
    assert.equal(facts.externalPreserved, true, 'external target bytes/ACL unchanged');
    assert.equal(facts.cleanupConfirmed, true, 'startup failure/backup rejection closes owned server and PostgreSQL');
    await assertFree([55495, 4840, 4841, 4842, 4843, 4844]);
  });
}
