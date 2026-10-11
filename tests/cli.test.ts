import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { access, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createConnection } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

const run = promisify(execFile);
const cli = resolve('src/server.ts');

async function listening(port: number): Promise<boolean> {
  return new Promise(accept => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const finish = (connected: boolean) => { socket.destroy(); accept(connected); };
    socket.setTimeout(250);
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.once('timeout', () => finish(false));
  });
}
async function waitUntil(check: () => boolean | Promise<boolean>, timeout: number, code: string): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!await check()) {
    if (Date.now() >= deadline) throw new Error(code);
    await delay(25);
  }
}
async function desktopFixture(label: string, dbPort: number, portBase: number, probeStdout = false, drainInput = false, probeSignal = false) {
  const ports = [dbPort, portBase, portBase + 1, portBase + 2, portBase + 3];
  for (const port of ports) assert.equal(await listening(port), false, 'Reserved fixture port is already in use: ' + port);
  await mkdir(resolve('.data'), { recursive: true });
  const directory = await mkdtemp(resolve('.data/pipes-' + label + '-'));
  const cluster = join(directory, 'postgres');
  const platform = process.platform === 'win32' ? 'windows-' + process.arch : 'linux-' + process.arch;
  const binary = await import('@embedded-postgres/' + platform);
  // Force one actual write while PostgreSQL is up but composition is still bootstrapping.
  // This is instrumentation of the real OS pipe, not a substituted pilot/database.
  const probe = (probeStdout ? "process.stdin.on('data', chunk => { if (chunk.toString().trim() === '__edge_stdout_probe__') process.stdout.write('bootstrap-probe\\n'); });" : '')
    + (drainInput ? "process.stdin.once('end', () => process.stderr.write('[pipe-probe] stdinEOFDuringBootstrap\\n')); process.stdin.resume();" : '')
    + (probeSignal ? "process.stdin.on('data', chunk => { if (chunk.toString().trim() === '__edge_signal_probe__') process.emit('SIGTERM'); });" : '');
  const preloads = probe ? ['--import', 'data:text/javascript,' + encodeURIComponent(probe)] : [];
  const child = spawn(process.execPath, ['--import', 'tsx', ...preloads, cli, '--desktop', '--data-dir=' + directory,
    '--db-port=' + dbPort, '--port-base=' + portBase, '--database=chefos_edge_test_pipes'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let output = '', errors = '', exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  child.stdout.on('data', chunk => output += chunk.toString());
  child.stderr.on('data', chunk => errors += chunk.toString());
  for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on('error', () => {});
  child.once('exit', (code, signal) => { exit = { code, signal }; });
  let spawnFailed = false;
  child.once('error', () => { spawnFailed = true; });
  const running = async () => {
    if (!await access(join(cluster, 'PG_VERSION')).then(() => true, () => false)) return false;
    return run(binary.pg_ctl, ['-D', cluster, 'status'], { windowsHide: true, timeout: 5000 }).then(() => true, (error: any) => {
      assert.equal(error.code, 3, 'Unexpected pg_ctl status failure'); return false;
    });
  };
  async function assertStopped() {
    assert.equal(await running(), false, 'The fixture PostgreSQL cluster is still running');
    for (const port of ports) assert.equal(await listening(port), false, 'Fixture service is still listening: ' + port);
    // Shutdown must retain installation data; never read or log the credentials.
    await access(join(directory, 'settings.json'));
    await access(join(cluster, 'PG_VERSION'));
    console.info('[pipe-fixture]', label, 'nodeExited=true pgStatus=stopped portsClosed=true dataPreserved=true');
  }
  return {
    child, directory,
    output: () => output,
    errors: () => errors,
    async postgresReady() {
      await waitUntil(async () => {
        const state = await readFile(join(cluster, 'postmaster.pid'), 'utf8').catch(() => '');
        return state.split(/\r?\n/)[7]?.trim() === 'ready' && await running();
      }, 90_000, 'PIPE_POSTGRES_READY_TIMEOUT');
    },
    async ready() { await waitUntil(() => { assert.equal(spawnFailed, false, 'Fixture Node failed to spawn'); return output.includes('"status":"ready"'); }, 90_000, 'PIPE_READY_TIMEOUT'); },
    async exited(timeout = 30_000) {
      try {
        await waitUntil(() => { assert.equal(spawnFailed, false, 'Fixture Node failed to spawn'); return exit !== undefined; }, timeout, 'PIPE_EXIT_TIMEOUT');
      } finally {
        console.info('[pipe-fixture]', label, 'exit=' + exit?.code, 'pgListening=' + await listening(dbPort), 'coreListening=' + await listening(portBase),
          'stderrCodes=' + (errors.match(/\b(?:EPIPE|ERR_STREAM_[A-Z_]+|(?:EDGE_|PILOT_|NATIVE_POSTGRES_)[A-Z0-9_]+)\b/g) ?? []).join(','));
      }
      assert.ok(!output.includes('postgresql://') && !errors.includes('postgresql://'), 'CLI leaked a connection string');
      return exit!;
    },
    assertStopped,
    async cleanup() {
      if (await running() || await listening(dbPort)) {
        const pid = (await readFile(join(cluster, 'postmaster.pid'), 'utf8')).split(/\r?\n/);
        assert.equal(pid[3], String(dbPort), 'Refusing to recover a cluster on another port');
        console.info('[pipe-fixture]', label, 'recoveringOnlyOwnCluster=true');
        await run(binary.pg_ctl, ['-D', cluster, '-m', 'fast', '-w', '-t', '15', 'stop'], { windowsHide: true, timeout: 20_000 });
      }
      assert.equal(await running(), false, 'Refusing to remove a running fixture cluster');
      assert.equal(await listening(dbPort), false, 'Refusing to remove fixture data while PostgreSQL is listening');
      // Only this spawned Node child may be terminated after native cluster shutdown on RED.
      if (!exit) child.kill();
      await waitUntil(() => exit !== undefined || spawnFailed, 10_000, 'PIPE_RECOVERY_EXIT_TIMEOUT');
      for (const stream of [child.stdin, child.stdout, child.stderr]) stream.destroy();
      for (const port of ports) assert.equal(await listening(port), false, 'Recovery left a fixture service listening: ' + port);
      await rm(directory, { recursive: true, force: true });
    },
  };
}

// Diagnostic cleanup must never replace the body's timeout/assertion with a
// secondary native shutdown error. No deadline or behavior assertion changes.
async function cleanupPreservingOriginal(fixture: Awaited<ReturnType<typeof desktopFixture>>, primary: unknown): Promise<void> {
  try { await fixture.cleanup(); }
  catch (cleanupError) {
    if (!primary) throw cleanupError;
    const code = (cleanupError as {code?: unknown}).code;
    console.info('[pipe-fixture] primaryFailurePreserved=true cleanupSecondaryCode=' +
      (typeof code === 'number' || typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? code : 'NATIVE_CLEANUP_FAILED'));
  }
}

test('desktop stdout disconnect during real PostgreSQL bootstrap still shuts down the owned cluster', { timeout: 150_000 }, async () => {
  const fixture = await desktopFixture('stdout-bootstrap', 55482, 4700, true);
  let primaryError: unknown;
  try {
    await fixture.postgresReady();
    assert.ok(!fixture.output().includes('"status":"ready"'), 'Disconnect must occur before ready, after actual PostgreSQL startup');
    fixture.child.stdout.destroy();
    fixture.child.stdin.write('__edge_stdout_probe__\n');
    console.info('[pipe-fixture] stdout-bootstrap stdoutDisconnectedBeforeReady=true pgListeningAtDisconnect=true');
    const exit = await fixture.exited();
    assert.equal(exit.code, 0, 'Broken stdout must not abort cleanup');
    assert.equal(exit.signal, null);
    await fixture.assertStopped();
  } catch (error) { primaryError = error; throw error; } finally { await cleanupPreservingOriginal(fixture, primaryError); }
});

test('desktop stdout EPIPE at the first PostgreSQL socket opening does not strand startup workers', { timeout: 150_000 }, async () => {
  const fixture = await desktopFixture('stdout-postgres-startup', 55481, 4690, true);
  let primaryError: unknown;
  try {
    await waitUntil(() => listening(55481), 90_000, 'PIPE_POSTGRES_START_TIMEOUT');
    assert.ok(!fixture.output().includes('"status":"ready"'));
    fixture.child.stdout.destroy();
    fixture.child.stdin.write('__edge_stdout_probe__\n');
    const exit = await fixture.exited();
    assert.equal(exit.code, 0); assert.equal(exit.signal, null);
    await fixture.assertStopped();
  } catch (error) { primaryError = error; throw error; } finally { await cleanupPreservingOriginal(fixture, primaryError); }
});

test('desktop EOF before ready is remembered throughout real bootstrap and preserves data on stop', { timeout: 150_000 }, async () => {
  const fixture = await desktopFixture('eof-bootstrap', 55481, 4690, false, true);
  let primaryError: unknown;
  try {
    fixture.child.stdin.end();
    await waitUntil(() => fixture.errors().includes('stdinEOFDuringBootstrap'), 15_000, 'PIPE_EOF_NOT_OBSERVED');
    assert.ok(!fixture.output().includes('"status":"ready"'), 'The actual stdin end event must precede ready');
    console.info('[pipe-fixture] eof-bootstrap actualStdinEndBeforeReady=true');
    await fixture.ready();
    const exit = await fixture.exited();
    assert.equal(exit.code, 0); assert.equal(exit.signal, null);
    assert.deepEqual(fixture.output().trim().split(/\r?\n/).map(line => JSON.parse(line).status), ['ready', 'stopped']);
    await fixture.assertStopped();
  } catch (error) { primaryError = error; throw error; } finally { await cleanupPreservingOriginal(fixture, primaryError); }
});

test('desktop EOF without a stop line after ready gracefully shuts down real services', { timeout: 150_000 }, async () => {
  const fixture = await desktopFixture('eof-ready', 55482, 4700);
  let primaryError: unknown;
  try {
    await fixture.ready();
    fixture.child.stdin.end();
    const exit = await fixture.exited();
    assert.equal(exit.code, 0); assert.equal(exit.signal, null);
    assert.deepEqual(fixture.output().trim().split(/\r?\n/).map(line => JSON.parse(line).status), ['ready', 'stopped']);
    await fixture.assertStopped();
  } catch (error) { primaryError = error; throw error; } finally { await cleanupPreservingOriginal(fixture, primaryError); }
});

test('desktop logical SIGTERM during real bootstrap is observed before ready', { timeout: 150_000 }, async () => {
  // Windows child.kill(SIGTERM) force-terminates; inject only the Node signal event,
  // while retaining the actual CLI, OS pipes, PostgreSQL and HTTPS composition.
  const fixture = await desktopFixture('signal-bootstrap', 55481, 4690, false, false, true);
  let primaryError: unknown;
  try {
    await fixture.postgresReady();
    assert.ok(!fixture.output().includes('"status":"ready"'));
    fixture.child.stdin.write('__edge_signal_probe__\n');
    const exit = await fixture.exited();
    assert.equal(exit.code, 0); assert.equal(exit.signal, null);
    assert.deepEqual(fixture.output().trim().split(/\r?\n/).map(line => JSON.parse(line).status), ['ready', 'stopped']);
    await fixture.assertStopped();
  } catch (error) { primaryError = error; throw error; } finally { await cleanupPreservingOriginal(fixture, primaryError); }
});

test('pilot CLI help does not start services or expose credentials', async () => {
  const { stdout } = await run(process.execPath, ['--import', 'tsx', cli, '--help'], { timeout: 15_000 });
  assert.match(stdout, /https:\/\/localhost:4313/); assert.match(stdout, /--smoke/);
  assert.ok(!stdout.includes('postgresql://'));
});
test('pilot CLI rejects unknown arguments before touching local state', async () => {
  await assert.rejects(run(process.execPath, ['--import', 'tsx', cli, '--unsupported'], { timeout: 15_000 }), (error: any) => {
    assert.equal(error.code, 1); assert.match(error.stderr, /EDGE_ARGUMENTS_INVALID/); return true;
  });
});
test('real pilot CLI starts HTTPS, verifies readiness and journal backup, then shuts down', { timeout: 150_000 }, async () => {
  await mkdir(resolve('.data'), { recursive: true });
  const directory = await mkdtemp(resolve('.data/cli-test-'));
  try {
    const { stdout } = await run(process.execPath, ['--import', 'tsx', cli, '--smoke', '--data-dir=' + directory, '--db-port=55441', '--port-base=4480', '--database=chefos_edge_test_cli'], { timeout: 120_000 });
    const messages = stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
    assert.equal(messages[0].status, 'ready');
    const smoke = messages.find(item => item.status === 'smoke-passed');
    assert.equal(smoke.coreReady, true); assert.equal(smoke.portalReady, true);
    assert.equal(smoke.backup.receipt.count, 2);
    assert.equal(messages.at(-1).status, 'stopped');
    assert.ok(!stdout.includes('postgresql://')); assert.ok(!stdout.includes('operator_token'));
    assert.equal(await listening(55441), false, 'Smoke left PostgreSQL listening');
    const backup = await run(process.execPath, ['--import', 'tsx', cli, '--backup-point', '--data-dir=' + directory, '--db-port=55441', '--port-base=4480', '--database=chefos_edge_test_cli'], { timeout: 120_000 });
    const backupMessages = backup.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
    assert.deepEqual(backupMessages.map(message => message.status), ['ready', 'point-backup-verified', 'stopped']);
    assert.equal(backupMessages[1].backup.receipt.count, 2);
    assert.equal(await listening(55441), false, 'Backup left PostgreSQL listening');
    assert.ok(!backup.stdout.includes('postgresql://') && !backup.stderr.includes('postgresql://'));
  } finally { await rm(directory, { recursive: true, force: true }); }
});
test('desktop child stops the actual pilot through its private stdin channel without killing the database', { timeout: 150_000 }, async () => {
  await mkdir(resolve('.data'), { recursive: true });
  const directory = await mkdtemp(resolve('.data/desktop-cli-test-'));
  const child = spawn(process.execPath, ['--import', 'tsx', cli, '--desktop', '--data-dir=' + directory, '--db-port=55444', '--port-base=4520', '--database=chefos_edge_test_desktop'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let output = '', errors = '';
  child.stdout.on('data', chunk => { output += chunk.toString(); if (output.includes('"status":"ready"')) child.stdin.end('stop\n'); });
  child.stderr.on('data', chunk => errors += chunk.toString());
  try {
    const code = await new Promise<number | null>((accept, reject) => {
      const timer = setTimeout(() => { child.kill(); reject(new Error('DESKTOP_STOP_TIMEOUT')); }, 120_000);
      child.once('error', reject); child.once('exit', result => { clearTimeout(timer); accept(result); });
    });
    assert.equal(code, 0, errors); assert.ok(output.includes('"status":"ready"')); assert.ok(output.includes('"status":"stopped"'));
    assert.ok(!output.includes('postgresql://'));
    assert.equal(await listening(55444), false, 'Desktop stop left PostgreSQL listening');
  } finally { if (child.exitCode === null) child.kill(); await rm(directory, { recursive: true, force: true }); }
});
