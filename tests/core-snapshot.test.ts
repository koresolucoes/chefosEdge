import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
const commit = '7c580613fb3bdd0b486d2665d73e02ed4506a549';
test('packaged Core validates its exact source snapshot without a Git installation and detects tampering', async () => {
  const module = await import('../src/runtime/core-snapshot.js').catch((error: NodeJS.ErrnoException) => { if (error.code === 'ERR_MODULE_NOT_FOUND') return null; throw error; });
  assert.ok(module, 'Packaged Core snapshot verification is not implemented');
  await mkdir(resolve('.data'), { recursive: true });
  const root = await mkdtemp(resolve('.data/snapshot-test-'));
  try {
    await mkdir(join(root, 'src')); await mkdir(join(root, 'database'));
    await writeFile(join(root, 'src/app.ts'), 'export const app = 1;\n');
    await writeFile(join(root, 'database/bootstrap.sql'), 'SELECT 1;\n');
    await writeFile(join(root, 'package.json'), '{"private":true}');
    await writeFile(join(root, 'package-lock.json'), '{"lockfileVersion":3}');
    await module.recordCoreSnapshot(root, commit);
    await module.verifyCoreSnapshot(root, commit);
    await writeFile(join(root, 'package-lock.json'), '{"lockfileVersion":3,"changed":true}');
    await assert.rejects(module.verifyCoreSnapshot(root, commit), /EDGE_CORE_SNAPSHOT_MISMATCH/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
