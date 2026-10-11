import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, readdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { openPilotDatabase, assertPilotDataDirectory } from '../src/runtime/pilot-database.js';
test('native PostgreSQL verifies its actual data directory when the Windows user path includes Unicode', { skip: process.platform !== 'win32', timeout: 120_000 }, async () => {
  await mkdir(resolve('.data'), { recursive: true });
  const directory = await mkdtemp(resolve('.data/Dados com espaço e ação-'));
  let database: Awaited<ReturnType<typeof openPilotDatabase>> | undefined;
  try {
    database = await openPilotDatabase({ dataDir: directory, port: 55478, databaseName: 'chefos_edge_test_unicode' });
    assert.equal((await database.runtimePool.query('SELECT 1 AS value')).rows[0].value, 1);
    const wrong = join(directory, 'not-the-running-cluster'); await mkdir(wrong);
    await assert.rejects(assertPilotDataDirectory(database.adminPool, wrong), /PILOT_POSTGRES_TARGET_MISMATCH/);
    assert.deepEqual(await readdir(wrong), [], 'rejected target leaves no probe file');
    assert.ok(!(await readdir(join(directory, 'postgres'))).some(name => name.startsWith('.chefos-edge-target-')), 'successful target leaves no probe file');
  } finally { await database?.stop(); await rm(directory, { recursive: true, force: true }); }
});
