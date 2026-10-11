import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import https from 'node:https';

function get(url: string, method = 'GET', headers: Record<string, string> = {}): Promise<{ status: number; body: string; headers: any }> {
  return new Promise((accept, reject) => {
    const request = https.request(url, { method, headers, rejectUnauthorized: false }, response => {
      let body = ''; response.setEncoding('utf8'); response.on('data', chunk => body += chunk);
      response.on('end', () => accept({ status: response.statusCode!, body, headers: response.headers }));
    });
    request.on('error', reject); request.end();
  });
}

test('pilot server composes HTTPS Core and the official offline Portal with explicit local origins and clean shutdown', { timeout: 150_000 }, async () => {
  const file = resolve('src/runtime/pilot-server.ts');
  assert.ok(await access(file).then(() => true, () => false), 'working server orchestration is required');
  const { startPilotServer } = await import(pathToFileURL(file).href);
  await mkdir(resolve('.data'), { recursive: true });
  const directory = await mkdtemp(resolve('.data/stack-test-'));
  let pilot: any;
  try {
    pilot = await startPilotServer({ dataDir: directory, dbPort: 55438, databaseName: 'chefos_edge_test_stack', ports: { core: 4450, auth: 4451, management: 4452, operational: 4453 } });
    assert.equal(pilot.config.operationalUrl, 'https://localhost:4453');
    const backup = await pilot.backupAttendance();
    const { verifyAttendanceJournalBackup } = await import('../src/runtime/attendance-journal.js');
    assert.equal(backup.receipt.count, 2, 'journal must capture both initial CLOCK_IN punches before traffic');
    assert.deepEqual(await verifyAttendanceJournalBackup(backup.path), backup.receipt);
    assert.equal((await get(pilot.config.coreUrl + '/health/ready')).status, 200);
    const ui = await get(pilot.config.operationalUrl + '/pos');
    assert.equal(ui.status, 200); assert.ok(ui.body.includes('app-root'));
    const config = await get(pilot.config.operationalUrl + '/chefos-config.js');
    for (const url of Object.values(pilot.config) as string[]) assert.ok(config.body.includes(url));
    assert.ok(!config.body.includes('chefos.online'));
    assert.equal((await get(pilot.config.coreUrl + '/v1/identity/context')).status, 401);
    assert.equal((await get(pilot.config.authUrl + '/auth/v1/token')).status, 403);
    assert.equal((await get(pilot.config.operationalUrl + '/.data/settings.json')).status, 404);
    const good = await get(pilot.config.coreUrl + '/v1/operational/session', 'OPTIONS', { origin: pilot.config.operationalUrl });
    assert.equal(good.status, 204); assert.equal(good.headers['access-control-allow-origin'], pilot.config.operationalUrl);
    assert.equal((await get(pilot.config.coreUrl + '/health/ready', 'GET', { origin: 'https://forbidden.invalid' })).status, 403);
    const firstStore = pilot.manifest.storeId;
    await pilot.stop();
    await pilot.stop();
    pilot = await startPilotServer({ dataDir: directory, dbPort: 55438, databaseName: 'chefos_edge_test_stack', ports: { core: 4450, auth: 4451, management: 4452, operational: 4453 } });
    assert.equal(pilot.manifest.storeId, firstStore);
    assert.equal((await get(pilot.config.coreUrl + '/health/ready')).status, 200);
  } finally {
    await pilot?.stop(); await rm(directory, { recursive: true, force: true });
  }
});
