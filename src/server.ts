import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import https from 'node:https';
import { lstat, readFile } from 'node:fs/promises';
import { startAccountServer } from './cloud/server.js';
import { parsed, trustSchema, type EdgeTrust } from './cloud/contracts.js';
import { startPilotServer, type PilotServerOptions } from './runtime/pilot-server.js';
import { observeDesktopLifecycle } from './runtime/desktop-lifecycle.js';

async function loadAccountTrust(path: string): Promise<EdgeTrust> {
  if (/(?:^|[\\/])\.env(?:\.|$)/i.test(path)) throw new Error('EDGE_ACCOUNT_TRUST_FILE_REQUIRED');
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16_384) throw new Error();
    return parsed(trustSchema, JSON.parse(await readFile(path, 'utf8')), 'EDGE_TRUST_INVALID');
  } catch { throw new Error('EDGE_ACCOUNT_TRUST_FILE_REQUIRED'); }
}

function reportFailure(error: unknown, writeError: (text: string) => void): void {
  const message = error instanceof Error ? error.message : '';
  const code = /^(EDGE_|PILOT_|NATIVE_POSTGRES_|ATTENDANCE_JOURNAL_)[A-Z0-9_]+$/.test(message) ? message : 'EDGE_START_FAILED';
  process.exitCode = 1; writeError(code + '\n');
}
export function inspect(url: string): Promise<{ status: number; body: string }> {
  // Only the pilot's validated, loopback HTTPS endpoints use its untrusted development certificate.
  return new Promise((accept, reject) => {
    const request = https.get(url, { rejectUnauthorized: false, timeout: 5000 }, response => {
      let body = ''; response.setEncoding('utf8'); response.on('data', chunk => body += chunk);
      response.once('error', reject);
      response.once('aborted', () => reject(new Error('EDGE_SMOKE_ABORTED')));
      response.on('end', () => accept({ status: response.statusCode ?? 0, body }));
    });
    request.once('error', reject); request.once('timeout', () => request.destroy(new Error('EDGE_SMOKE_TIMEOUT')));
  });
}

async function stopWithRetry(stop: () => Promise<void>): Promise<void> {
  try { await stop(); }
  catch (original) {
    // One additional attempt at retained resources, not an unbounded timer loop.
    try { await stop(); } catch { throw original; }
  }
}

/** Source and compiled CLI share the same composition; no fork or alternate API. */
export async function runPilotCli(args = process.argv.slice(2)): Promise<void> {
  const lifecycle = observeDesktopLifecycle({ onFailure: error => reportFailure(error, lifecycle.writeError) });
  const emit = (value: unknown) => lifecycle.writeOutput(JSON.stringify(value) + '\n');
  let supervised = false;
  try {
    if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {
      lifecycle.writeOutput('ChefOS Edge — piloto local Windows/Linux\n\nInterface: https://localhost:4313/pos\n\n' +
        'Sem flags: iniciar; Ctrl+C: encerrar preservando os dados.\n' +
        '--smoke: iniciar, verificar HTTPS/Portal, criar e verificar backup do ponto, encerrar.\n' +
        '--backup-point: criar backup SOMENTE do journal de ponto e encerrar (servidor parado).\n' +
        '--data-dir=CAMINHO --db-port=55432 --port-base=4310 --database=chefos_edge_pilot\n' +
        '--account-trust=JSON: modo de conta isolado opt-in; exige --data-dir e --database novos.\n' +
        'Nesse modo, --port-base define também o assistente /edge/setup na quinta porta.\n' +
        'Node 24 obrigatório. Certificado de desenvolvimento; somente loopback.\n' +
        'Códigos WEB/PIN fictícios: arquivo local privado .data/pilot-access.json; nunca publicar.\n');
      return;
    }
    const options: PilotServerOptions = {};
    const seen = new Set<string>();
    let mode: 'serve' | 'smoke' | 'backup' = 'serve';
    let desktop = false;
    let accountTrustPath: string | undefined;
    for (const argument of args) {
      if (argument === '--desktop') { if (desktop) throw new Error('EDGE_ARGUMENTS_INVALID'); desktop = true; continue; }
      if (argument === '--smoke' || argument === '--backup-point') {
        if (mode !== 'serve') throw new Error('EDGE_ARGUMENTS_INVALID');
        mode = argument === '--smoke' ? 'smoke' : 'backup'; continue;
      }
      const match = /^--(data-dir|db-port|port-base|database|account-trust)=(.+)$/.exec(argument);
      if (!match || seen.has(match[1]!)) throw new Error('EDGE_ARGUMENTS_INVALID');
      seen.add(match[1]!);
      if (match[1] === 'account-trust') accountTrustPath = resolve(match[2]!);
      else if (match[1] === 'data-dir') options.dataDir = resolve(match[2]!);
      else if (match[1] === 'database') options.databaseName = match[2];
      else {
        if (!/^[0-9]+$/.test(match[2]!)) throw new Error('EDGE_ARGUMENTS_INVALID');
        const port = Number(match[2]);
        if (match[1] === 'db-port') options.dbPort = port;
        else options.ports = { core: port, auth: port + 1, management: port + 2, operational: port + 3 };
      }
    }
    if (desktop && mode !== 'serve') throw new Error('EDGE_ARGUMENTS_INVALID');
    if (accountTrustPath && (!options.dataDir || !options.databaseName || mode !== 'serve')) throw new Error('EDGE_ACCOUNT_ARGUMENTS_REQUIRED');
    const accountTrust = accountTrustPath ? await loadAccountTrust(accountTrustPath) : undefined;
    if (desktop) lifecycle.observeInput();
    lifecycle.writeError('[Edge] Preparando PostgreSQL, migrations, proteções e HTTPS local...\n');
    const pilot = accountTrust ? await startAccountServer({ dataDir: options.dataDir!, trust: accountTrust,
      databaseName: options.databaseName!, dbPort: options.dbPort ?? 55492,
      ...(options.ports ? { ports: { ...options.ports, setup: options.ports.core + 4 } } : {}) }) : await startPilotServer(options);
    let ready = false;
    const stopPilot = async () => {
      await stopWithRetry(() => pilot.stop());
      if (ready) emit({ status: 'stopped' });
    };
    try {
      if ('manifest' in pilot) {
        emit({ status: 'ready', classification: pilot.manifest.classification, config: pilot.config, dataDir: pilot.dataDir, attendanceBackfilled: pilot.attendanceBackfilled });
      } else {
        const state = await pilot.status();
        // Explicit public allowlist; never print employees, PINs, requests, ciphertext or keystore.
        const account = state.mode === 'bound' ? { mode: state.mode, store_id: state.store_id,
          employee_count: state.employee_count, role_count: state.role_count, offline_until: state.offline_until, expired: state.expired } : { mode: state.mode };
        emit({ status: 'ready', classification: 'CLOUD_ACCOUNT_LOCAL_BOOTSTRAP', config: pilot.config, dataDir: pilot.dataDir, setupUrl: pilot.setupUrl, account });
      }
      ready = true;
    } catch (original) {
      lifecycle.attach(stopPilot); supervised = true;
      try { await lifecycle.stop(); } catch { /* do not replace readiness error with cleanup error */ }
      throw original;
    }
    const pending = lifecycle.attach(stopPilot);
    supervised = true;
    if (pending) { await pending; return; }
    if (mode !== 'serve') {
      try {
        if (mode === 'smoke') {
          const core = await inspect(pilot.config.coreUrl + '/health/ready');
          const portal = await inspect(pilot.config.operationalUrl + '/pos');
          if (core.status !== 200 || JSON.parse(core.body).status !== 'ready' || portal.status !== 200 || !portal.body.includes('app-root')) throw new Error('EDGE_SMOKE_FAILED');
          emit({ status: 'smoke-passed', coreReady: true, portalReady: true, backup: await pilot.backupAttendance() });
        } else emit({ status: 'point-backup-verified', backup: await pilot.backupAttendance() });
      } catch (original) {
        try { await lifecycle.stop(); } catch { /* preserve the smoke/backup error */ }
        throw original;
      }
      await lifecycle.stop();
      return;
    }
  } catch (error) { reportFailure(error, lifecycle.writeError); }
  finally { if (!supervised) lifecycle.dispose(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await runPilotCli();
