import test from 'node:test';
import assert from 'node:assert/strict';
import { exec, node } from './support/review-files/helpers.js';
test('logic-only POSIX helpers choose 0700 directories and 0600 files (not Linux homologation)', { timeout: 30_000 }, async () => {
  const result = await exec(node, ['--experimental-test-module-mocks', '--disable-warning=ExperimentalWarning', '--import', 'tsx', 'tests/support/review-files/posix-mode-probe.mjs'], { timeout: 25_000, windowsHide: true });
  const facts = JSON.parse(result.stdout.trim());
  assert.equal(facts.directory0700, true, 'private directory chmod keeps traversal permission');
  assert.equal(facts.file0600, true, 'private files use 0600');
  assert.equal(facts.directoryTraversable, true, 'private directory is never chmod 0600');
});
