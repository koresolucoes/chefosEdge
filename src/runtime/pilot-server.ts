import { verifyCoreSnapshot } from './core-snapshot.js';
import { createServer } from 'node:https';
import { mkdir, readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { openPilotDatabase, pilotCoreRoot, pilotProjectRoot } from './pilot-database.js';
import { seedPilot } from './pilot-seed.js';
import { ensureDevelopmentTls } from './tls.js';
import { startHttpsProxy } from './ingress.js';
import { createLocalCore } from './core-app.js';
import { startPortal, type PortalConfig } from '../portal/server.js';
import { installSessionFence } from './session-fence.js';
import { installAttendanceJournal, backfillAttendanceJournal, backupAttendanceJournal } from './attendance-journal.js';

export const coreCommit = '7c580613fb3bdd0b486d2665d73e02ed4506a549';
export interface PilotPorts { core: number; auth: number; management: number; operational: number; }
export interface PilotServerOptions {
  dataDir?: string; dbPort?: number; databaseName?: string; ports?: PilotPorts;
}

/** Single Edge authority. Every listener and database are loopback-only in this development pilot. */
export async function startPilotServer(options: PilotServerOptions = {}) {
  if (process.versions.node.split('.')[0] !== '24') throw new Error('EDGE_NODE_24_REQUIRED');
  const ports = options.ports ?? { core: 4310, auth: 4311, management: 4312, operational: 4313 };
  if (Object.keys(ports).length !== 4 || ['core', 'auth', 'management', 'operational'].some(name => {
    const value = ports[name as keyof PilotPorts]; return !Number.isInteger(value) || value < 1024 || value > 65535;
  }) || new Set(Object.values(ports)).size !== 4 || Object.values(ports).includes(options.dbPort ?? 55432)) throw new Error('EDGE_DISTINCT_LOCAL_PORTS_REQUIRED');
  await verifyCoreSnapshot(pilotCoreRoot, coreCommit);
  const dataDir = resolve(options.dataDir ?? join(pilotProjectRoot, '.data'));
  const portalRoot = join(pilotProjectRoot, '.runtime/portal');
  await readFile(join(portalRoot, 'manifest.json'), 'utf8');
  const config: PortalConfig = {
    coreUrl: `https://localhost:${ports.core}`, authUrl: `https://localhost:${ports.auth}`,
    managementUrl: `https://localhost:${ports.management}`, operationalUrl: `https://localhost:${ports.operational}`,
  };
  const cleanups: (() => Promise<void>)[] = [];
  async function cleanup() {
    const failures: unknown[] = [];
    for (const stop of cleanups.splice(0).reverse()) try { await stop(); } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'EDGE_SHUTDOWN_FAILED');
  }
  try {
    const database = await openPilotDatabase({ dataDir, port: options.dbPort, databaseName: options.databaseName });
    cleanups.push(() => database.stop());
    await installSessionFence(database.adminPool);
    await installAttendanceJournal(database.adminPool);
    // Explicitly import pre-journal history; do not reclassify already captured LIVE events.
    const attendanceBackfilled = await backfillAttendanceJournal(database.adminPool);
    const manifest = await seedPilot(database);
    const tls = await ensureDevelopmentTls(join(dataDir, 'tls'));
    const app = await createLocalCore({ pool: database.runtimePool, origins: { management: config.managementUrl, operational: config.operationalUrl }, assetsDirectory: join(dataDir, 'media') });
    cleanups.push(() => app.close());
    await app.listen({ host: '127.0.0.1', port: 0 });
    const internalPort = (app.server.address() as AddressInfo).port;
    const proxy = await startHttpsProxy({ upstream: `http://127.0.0.1:${internalPort}`, tls, port: ports.core, origins: [config.managementUrl, config.operationalUrl] });
    cleanups.push(() => proxy.stop());
    const auth = createServer({ ...tls, minVersion: 'TLSv1.2' }, (request, response) => {
      response.writeHead(request.url === '/health/live' ? 200 : 403, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(JSON.stringify(request.url === '/health/live' ? { status: 'ok', management: 'disabled' } : { error: { code: 'EDGE_MANAGEMENT_DISABLED' } }));
    });
    await new Promise<void>((accept, reject) => { auth.once('error', reject); auth.listen(ports.auth, '127.0.0.1', accept); });
    cleanups.push(() => new Promise<void>((accept, reject) => { auth.close(error => error ? reject(error) : accept()); auth.closeAllConnections(); }));
    for (const name of ['management', 'operational'] as const) {
      const portal = await startPortal({ root: portalRoot, host: '127.0.0.1', port: ports[name], config, tls });
      cleanups.push(() => portal.stop());
    }
    let closing: Promise<void> | undefined;
    return {
      config, manifest, dataDir, attendanceBackfilled,
      async backupAttendance() {
        if (closing) throw new Error('EDGE_SERVER_CLOSING');
        const directory = join(dataDir, 'backups');
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const path = join(directory, `attendance-${Date.now()}-${randomUUID()}.json`);
        return { path, receipt: await backupAttendanceJournal(database.adminPool, path) };
      },
      async stop() { return closing ??= cleanup(); },
    };
  } catch (error) { await cleanup(); throw error; }
}
