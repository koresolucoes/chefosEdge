import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { validateWindowsPayload } from '../src/distribution/windows-payload.js';

test('Windows payload rejects forbidden path segments regardless of case inside allowed Portal files', async t => {
  await mkdir(resolve('.data'), { recursive: true });
  const directory = await mkdtemp(resolve('.data/windows-payload-case-'));
  try {
    for (const segment of ['.DATA', '.GIT', 'Test-Results', '.ENV']) {
      await t.test(segment, async () => {
        const nested = join(directory, '.runtime/portal', segment, 'backups');
        await mkdir(nested, { recursive: true });
        try {
          await writeFile(join(nested, 'attendance-1.json'), '{}');
          await assert.rejects(validateWindowsPayload(directory), /EDGE_WINDOWS_PAYLOAD_REJECTED/, segment + ' must not enter a private installer');
        } finally { await rm(join(directory, '.runtime/portal', segment), { recursive: true }); }
      });
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});
test('Windows payload rejects empty forbidden directories regardless of case', async t => {
  await mkdir(resolve('.data'), { recursive: true });
  const directory = await mkdtemp(resolve('.data/windows-payload-empty-'));
  try {
    for (const segment of ['.data', '.DATA', '.GIT', 'Test-Results', '.ENV']) {
      await t.test(segment, async () => {
        const empty = join(directory, '.runtime/portal', segment);
        await mkdir(empty, { recursive: true });
        try { await assert.rejects(validateWindowsPayload(directory), /EDGE_WINDOWS_PAYLOAD_REJECTED/, 'empty ' + segment + ' must be rejected'); }
        finally { await rm(empty, { recursive: true }); }
      });
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('Windows payload denylist changes do not loosen the case-sensitive distribution allowlist', async () => {
  await mkdir(resolve('.data'), { recursive: true });
  const directory = await mkdtemp(resolve('.data/windows-payload-allowlist-'));
  try {
    await mkdir(join(directory, '.runtime/PORTAL'), { recursive: true });
    await writeFile(join(directory, '.runtime/PORTAL/app.js'), 'TEST_ARTIFACT');
    await assert.rejects(validateWindowsPayload(directory), /EDGE_WINDOWS_PAYLOAD_REJECTED:\.runtime\/PORTAL\/app\.js/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('Windows payload still rejects symbolic links including Windows directory junctions', async () => {
  await mkdir(resolve('.data'), { recursive: true });
  const directory = await mkdtemp(resolve('.data/windows-payload-link-'));
  try {
    await mkdir(join(directory, '.runtime'), { recursive: true });
    const target = join(directory, 'target');
    await mkdir(target);
    await symlink(target, join(directory, '.runtime/portal'), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(validateWindowsPayload(directory), /EDGE_WINDOWS_PAYLOAD_REJECTED:\.runtime\/portal$/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('Windows payload validation rejects local secrets and files outside the distribution allowlist', async () => {
  const module = await import('../src/distribution/windows-payload.js').catch((error: NodeJS.ErrnoException) => { if (error.code === 'ERR_MODULE_NOT_FOUND') return null; throw error; });
  assert.ok(module, 'Windows private payload validation is not implemented');
  await mkdir(resolve('.data'), { recursive: true });
  const directory = await mkdtemp(resolve('.data/windows-payload-'));
  try {
    await writeFile(join(directory, 'ChefOSEdge.exe'), 'TEST_ARTIFACT');
    assert.equal((await module.validateWindowsPayload(directory)).files, 1);
    await mkdir(join(directory, '.data')); await writeFile(join(directory, '.data/settings.json'), '{}');
    await assert.rejects(module.validateWindowsPayload(directory), /EDGE_WINDOWS_PAYLOAD_REJECTED/);
    await rm(join(directory, '.data'), { recursive: true });
    await writeFile(join(directory, 'unknown.txt'), 'unexpected');
    await assert.rejects(module.validateWindowsPayload(directory), /EDGE_WINDOWS_PAYLOAD_REJECTED/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
