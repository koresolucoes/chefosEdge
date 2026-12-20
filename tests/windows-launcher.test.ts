import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access, copyFile, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { recordCoreSnapshot } from '../src/runtime/core-snapshot.js';
import { resolve } from 'node:path';

const run = promisify(execFile);
const root = resolve('.');
const source = resolve(root, 'packaging/windows/ChefOSEdge.cs');
const output = resolve(root, 'test-results/windows-launcher');
const executable = resolve(output, 'ChefOSEdge.exe');
const compiler = 'C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe';
const windows = process.platform === 'win32';
const runtimeIntegration = windows && process.env.CHEFOS_WINDOWS_RUNTIME_TESTS === '1';
let compiled = false;
let harnessCompiled = false;

async function exists(path: string): Promise<boolean> {
  try { await access(path); return true; } catch { return false; }
}
async function compileLauncher(): Promise<void> {
  if (compiled) return;
  assert.ok(await exists(source), 'Native launcher source is missing');
  await mkdir(output, { recursive: true });
  const arguments_ = ['/nologo', '/langversion:5', '/target:winexe', '/platform:x64', '/optimize+',
    '/reference:System.Windows.Forms.dll', '/reference:System.Drawing.dll', '/reference:System.Web.Extensions.dll', '/out:' + executable];
  const manifest = resolve(root, 'packaging/windows/app.manifest');
  const icon = resolve(root, '.runtime/branding/chefos.ico');
  if (await exists(manifest)) arguments_.push('/win32manifest:' + manifest);
  if (await exists(icon)) arguments_.push('/win32icon:' + icon);
  await run(compiler, [...arguments_, source], { cwd: root, windowsHide: true, timeout: 30_000 });
  compiled = true;
}

// Structural RED is intentional: compilation/help do not prove runtime supervision.
test('native Windows launcher compiles as x64 GUI PE and help starts no service', { skip: !windows }, async () => {
  await compileLauncher();
  const image = await readFile(executable);
  assert.equal(image.toString('ascii', 0, 2), 'MZ');
  const pe = image.readUInt32LE(0x3c);
  assert.equal(image.readUInt16LE(pe + 4), 0x8664, 'x64 PE machine');
  assert.equal(image.readUInt16LE(pe + 24 + 68), 2, 'Windows GUI subsystem (no console)');
  const { stdout, stderr } = await run(executable, ['--help'], { cwd: output, windowsHide: true, timeout: 10_000 });
  assert.match(stdout, /ChefOS Edge/);
  assert.match(stdout, /--smoke/);
  assert.equal(stderr, '');
  assert.ok(!stdout.includes('postgresql://'));
});

test('launcher manifest is embedded, DPI-aware and requires no elevation', { skip: !windows }, async () => {
  const manifest = resolve(root, 'packaging/windows/app.manifest');
  assert.ok(await exists(manifest), 'Windows application manifest is missing');
  const text = await readFile(manifest, 'utf8');
  assert.match(text, /requestedExecutionLevel level="asInvoker" uiAccess="false"/);
  assert.match(text, /dpiAware[^>]*>true<\/dpiAware>/);
  assert.ok(!text.includes('requireAdministrator') && !text.includes('highestAvailable'));
  await compileLauncher();
  const image = await readFile(executable);
  assert.ok(image.includes(Buffer.from('ChefOSEdge.Launcher')), 'the actual executable embeds the custom manifest');
});

test('launcher rejects non-allowlisted or unsafe arguments before starting Node', { skip: !windows }, async () => {
  await compileLauncher();
  const invalid = [
    ['--smoke', '--unsupported'], ['--help', '--smoke'], ['--smoke', '--smoke'],
    ['--smoke', '--database=postgres;drop'], ['--smoke', '--database=secret\nvalue'],
    ['--smoke', '--database=UPPER'], ['--smoke', '--db-port=0'], ['--smoke', '--db-port=65536'],
    ['--smoke', '--port-base=65533'], ['--smoke', '--db-port=4311'],
    ['--smoke', '--db-port=55432', '--db-port=55433'], ['--smoke', '--data-dir='],
    ['--smoke', '--data-dir=C:/private\nvalue'], ['--smoke', '--data-dir=C:/private"value'],
    ['--smoke', '--data-dir', 'C:/private'], ['--smoke', '--password=must-not-be-logged'],
  ];
  for (const args of invalid) {
    await assert.rejects(run(executable, args, { windowsHide: true, timeout: 10_000 }), (error: any) => {
      assert.equal(error.code, 2, 'invalid arguments exit code');
      assert.equal(error.stderr.trim(), 'EDGE_ARGUMENTS_INVALID');
      assert.equal(error.stdout, '');
      return true;
    });
  }
});

test('missing bundled runtime fails safely without resolving external PATH or creating data', { skip: !windows }, async () => {
  await compileLauncher();
  const directory = resolve(output, 'missing-runtime');
  const data = resolve(directory, 'must-not-exist');
  await mkdir(directory, { recursive: true });
  const isolated = resolve(directory, 'ChefOSEdge.exe');
  await copyFile(executable, isolated);
  await assert.rejects(run(isolated, ['--smoke', '--data-dir=' + data, '--db-port=55470', '--port-base=4610', '--database=chefos_edge_test_launcher'],
    { cwd: root, windowsHide: true, timeout: 10_000 }), (error: any) => {
    assert.equal(error.code, 3);
    assert.equal(error.stderr.trim(), 'EDGE_RUNTIME_MISSING');
    assert.equal(error.stdout, '');
    return true;
  });
  assert.equal(await exists(data), false, 'dependency rejection must not touch data');
});

async function compileHarness(): Promise<string> {
  await compileLauncher();
  const harness = resolve(output, 'LauncherTests.exe');
  if (harnessCompiled) return harness;
  const arguments_ = ['/nologo', '/langversion:5', '/target:exe', '/platform:x64', '/optimize+',
    '/reference:System.Windows.Forms.dll', '/reference:System.Drawing.dll', '/reference:System.Web.Extensions.dll',
    '/main:ChefOSEdge.LauncherTests', '/out:' + harness];
  if (await exists(resolve(root, '.runtime/branding/chefos.ico'))) arguments_.push('/win32icon:' + resolve(root, '.runtime/branding/chefos.ico'));
  if (await exists(resolve(root, 'packaging/windows/app.manifest'))) arguments_.push('/win32manifest:' + resolve(root, 'packaging/windows/app.manifest'));
  await run(compiler, [...arguments_, source, resolve(root, 'packaging/windows/LauncherTests.cs')],
    { cwd: root, windowsHide: true, timeout: 30_000 });
  harnessCompiled = true;
  return harness;
}

type ProtocolProbe = {
  events: unknown[];
  errors?: string[];
  childExitCode?: number;
  awaitStop?: boolean;
  afterStopEvents?: unknown[];
};

async function stageProtocolProbe(probe: ProtocolProbe, waitForProbe: boolean): Promise<{ stage: string; data: string }> {
  await compileLauncher();
  // Controlled IPC fixture ONLY: native RuntimeSession + real Node, never business/offline evidence.
  const stage = await mkdtemp(resolve(output, 'protocol-supervision-'));
  const data = resolve(stage, 'Dados com espaço & ação');
  await mkdir(resolve(stage, '.runtime'), { recursive: true });
  await mkdir(resolve(stage, 'dist/src'), { recursive: true });
  await copyFile(executable, resolve(stage, 'ChefOSEdge.exe'));
  for (const directory of ['node', 'openssl']) {
    await symlink(resolve(root, '.runtime', directory), resolve(stage, '.runtime', directory), 'junction');
  }
  await symlink(resolve(root, 'node_modules'), resolve(stage, 'node_modules'), 'junction');
  const event = (value: unknown): unknown => {
    if (value === 'ready') return { status: 'ready', classification: 'LOCAL_RUNTIME',
      config: { operationalUrl: 'https://localhost:4313', privateValue: 'must-not-appear-probe' },
      dataDir: data, operator_token: 'must-not-appear-probe' };
    if (value === 'smoke-passed') return { status: value, coreReady: true, portalReady: true };
    if (value === 'stopped') return { status: value, privateValue: 'must-not-appear-probe' };
    if (value && typeof value === 'object' && (value as any).status === 'ready' && !Object.hasOwn(value, 'dataDir')) {
      return { ...value, dataDir: data };
    }
    return value;
  };
  const specification = { ...probe, events: probe.events.map(event), afterStopEvents: (probe.afterStopEvents ?? []).map(event) };
  await writeFile(resolve(stage, 'dist/src/server.js'), `// Launcher protocol supervision ONLY; not a Core/Portal/runtime substitute.
import fs from 'node:fs';
const specification = ${JSON.stringify(specification)};
const stage = ${JSON.stringify(stage)};
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { input += chunk; });
const ended = new Promise(accept => process.stdin.once('end', accept));
const write = (stream, value) => new Promise((accept, reject) => {
  stream.write((typeof value === 'string' ? value : JSON.stringify(value)) + '\\n', error => error ? reject(error) : accept());
});
process.on('exit', code => fs.writeFileSync(stage + '/child-observation.json', JSON.stringify({
  scope: 'launcher-protocol-supervision-only', node: process.versions.node, exitCode: code, input
})));
async function main() {
  if (${waitForProbe}) {
    while (!fs.existsSync(stage + '/probe-go')) await new Promise(accept => setTimeout(accept, 10));
  }
  for (const value of specification.events) await write(process.stdout, value);
  for (const code of specification.errors ?? []) await write(process.stderr, code);
  if (specification.awaitStop) {
    await ended;
    for (const value of specification.afterStopEvents) await write(process.stdout, value);
  }
  process.exitCode = specification.childExitCode ?? 0;
  process.stdin.destroy();
}
await main();
`, 'utf8');
  return { stage, data };
}

async function runSessionProbe(probe: ProtocolProbe, mode = 'smoke', control = 'none'): Promise<any> {
  const harness = await compileHarness();
  const { stage, data } = await stageProtocolProbe(probe, true);
  const { stdout, stderr } = await run(harness, [stage, 'session-probe', data, mode, control],
    { windowsHide: true, timeout: 20_000 });
  assert.equal(stderr, '');
  assert.ok(!/must-not-appear-probe|operator_token|postgresql:\/\//.test(stdout), 'session reports only projected events/safe codes');
  await writeFile(resolve(stage, 'session-observation.json'), stdout, 'utf8');
  const result = JSON.parse(stdout);
  assert.equal(result.scope, 'launcher-protocol-supervision-only');
  assert.equal(result.completedCount, 1, 'Completed fires once');
  assert.equal(result.completedCode, result.exitCode, 'Completed and ExitCode must agree');
  if (control === 'cancel-before-start') {
    assert.equal(result.childStarted, false);
    assert.equal(await exists(resolve(stage, 'child-observation.json')), false);
  } else {
    assert.equal(result.childStarted, true);
    assert.equal(result.childExitCode, probe.childExitCode ?? 0, 'real OS child exit code');
    const child = JSON.parse(await readFile(resolve(stage, 'child-observation.json'), 'utf8'));
    assert.equal(child.node, '24.21.0', 'probe must run the pinned real Node');
    assert.equal(child.exitCode, result.childExitCode);
    if (probe.awaitStop) assert.equal(child.input, 'stop\n', 'stop uses stdin + EOF, never a forced kill');
  }
  return result;
}

const invalidReadyProbe: ProtocolProbe = {
  events: [{ status: 'ready', config: { operationalUrl: 'https://example.com:4313' }, operator_token: 'must-not-appear-probe' }],
  awaitStop: true, afterStopEvents: ['stopped'],
};

test('protocol supervision: malformed ready followed by real Node exit 0 must not pass smoke', { skip: !windows }, async () => {
  const result = await runSessionProbe(invalidReadyProbe);
  assert.ok(result.errors.includes('EDGE_PROTOCOL_INVALID'));
  assert.notEqual(result.exitCode, 0, 'a reported protocol failure must survive child exit 0');
  assert.ok(!result.events.some((line: string) => JSON.parse(line).status === 'ready'), 'invalid readiness is never published');
});

test('protocol supervision: actual --smoke CLI rejects invalid protocol even when owned Node exits 0', { skip: !windows }, async () => {
  const { stage, data } = await stageProtocolProbe(invalidReadyProbe, false);
  await assert.rejects(run(resolve(stage, 'ChefOSEdge.exe'), ['--smoke', '--data-dir=' + data, '--database=chefos_edge_test_launcher'],
    { windowsHide: true, timeout: 15_000 }), (error: any) => {
    assert.equal(error.code, 1, 'CLI must fail closed instead of returning child exit 0');
    assert.equal(error.stderr.trim(), 'EDGE_PROTOCOL_INVALID');
    assert.ok(!/must-not-appear-probe|operator_token|postgresql:\/\//.test(error.stdout + error.stderr));
    return true;
  });
  const child = JSON.parse(await readFile(resolve(stage, 'child-observation.json'), 'utf8'));
  assert.equal(child.node, '24.21.0');
  assert.equal(child.exitCode, 0);
  assert.equal(child.input, 'stop\n');
});

const rejectedSmokeSequences: Array<[string, unknown[]]> = [
  ['missing all events', []],
  ['missing ready', ['smoke-passed', 'stopped']],
  ['missing smoke-passed', ['ready', 'stopped']],
  ['missing stopped', ['ready', 'smoke-passed']],
  ['ready only', ['ready']],
  ['stopped only', ['stopped']],
  ['smoke-passed before ready', ['smoke-passed', 'ready', 'stopped']],
  ['stopped before ready', ['stopped', 'ready', 'smoke-passed']],
  ['smoke-passed after stopped', ['ready', 'stopped', 'smoke-passed']],
  ['duplicate ready', ['ready', 'ready', 'smoke-passed', 'stopped']],
  ['duplicate smoke-passed', ['ready', 'smoke-passed', 'smoke-passed', 'stopped']],
  ['duplicate stopped', ['ready', 'smoke-passed', 'stopped', 'stopped']],
  ['ready after completion', ['ready', 'smoke-passed', 'stopped', 'ready']],
];
for (const [name, events] of rejectedSmokeSequences) {
  test('protocol sequence: smoke rejects ' + name + ' despite real Node exit 0', { skip: !windows }, async () => {
    const result = await runSessionProbe({ events });
    assert.notEqual(result.exitCode, 0, 'smoke requires exactly ready -> smoke-passed -> stopped, never just child exit 0');
    assert.deepEqual(result.errors, ['EDGE_PROTOCOL_INVALID']);
  });
}

test('protocol sequence: cancelled smoke cannot succeed without ever starting its child', { skip: !windows }, async () => {
  const result = await runSessionProbe({ events: [] }, 'smoke', 'cancel-before-start');
  assert.notEqual(result.exitCode, 0, 'smoke cancellation is not a successful handshake');
  assert.deepEqual(result.errors, ['EDGE_PROTOCOL_INVALID']);
});

test('protocol sequence: serve cancelled before startup retains exit 0 and creates no child', { skip: !windows }, async () => {
  const result = await runSessionProbe({ events: [] }, 'serve', 'cancel-before-start');
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.events, []);
  assert.deepEqual(result.errors, []);
});

test('protocol sequence: valid trio plus real Node exit 0 is the only successful smoke handshake', { skip: !windows }, async () => {
  const result = await runSessionProbe({ events: ['ready', 'smoke-passed', 'stopped'] });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.events.map((line: string) => JSON.parse(line).status), ['ready', 'smoke-passed', 'stopped']);
  assert.deepEqual(result.errors, []);
});

const malformedSmokeEvents: Array<[string, unknown]> = [
  ['ready missing config', { status: 'ready' }],
  ['ready with HTTP URL', { status: 'ready', config: { operationalUrl: 'http://localhost:4313' } }],
  ['ready with wrong port', { status: 'ready', config: { operationalUrl: 'https://localhost:4314' } }],
  ['ready missing data directory', { status: 'ready', config: { operationalUrl: 'https://localhost:4313' }, dataDir: null }],
  ['coreReady false', { status: 'smoke-passed', coreReady: false, portalReady: true }],
  ['portalReady false', { status: 'smoke-passed', coreReady: true, portalReady: false }],
  ['missing smoke flags', { status: 'smoke-passed' }],
  ['string smoke flag', { status: 'smoke-passed', coreReady: 'true', portalReady: true }],
];
for (const [name, malformed] of malformedSmokeEvents) {
  test('protocol malformed: rejects ' + name + ' despite real Node exit 0', { skip: !windows }, async () => {
    const isReady = (malformed as any).status === 'ready';
    const events = isReady ? [malformed, 'smoke-passed', 'stopped'] : ['ready', malformed, 'stopped'];
    const result = await runSessionProbe({ events });
    assert.equal(result.exitCode, 1);
    assert.deepEqual(result.errors, ['EDGE_PROTOCOL_INVALID']);
    assert.deepEqual(result.events.map((line: string) => JSON.parse(line).status), isReady ? [] : ['ready']);
  });
}

test('protocol regression: raw and unknown logs are discarded without spoiling a valid handshake', { skip: !windows }, async () => {
  const result = await runSessionProbe({ events: ['raw must-not-appear-probe',
    { status: 'unknown', operator_token: 'must-not-appear-probe' }, 'ready', 'smoke-passed', 'stopped'],
    errors: ['raw stderr must-not-appear-probe'] });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.events.map((line: string) => JSON.parse(line).status), ['ready', 'smoke-passed', 'stopped']);
  assert.deepEqual(result.errors, []);
});

test('protocol regression: safe child error remains a failure even after valid trio and real exit 0', { skip: !windows }, async () => {
  const result = await runSessionProbe({ events: ['ready', 'smoke-passed', 'stopped'], errors: ['EDGE_SMOKE_FAILED'] });
  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.errors, ['EDGE_SMOKE_FAILED']);
});

test('protocol regression: valid trio cannot conceal the real nonzero child exit', { skip: !windows }, async () => {
  const result = await runSessionProbe({ events: ['ready', 'smoke-passed', 'stopped'], childExitCode: 7 });
  assert.equal(result.exitCode, 7);
});

test('protocol regression: serve ready followed by requested stop and EOF remains successful', { skip: !windows }, async () => {
  const result = await runSessionProbe({ events: ['ready'], awaitStop: true, afterStopEvents: ['stopped'] }, 'serve', 'stop-on-ready');
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.events.map((line: string) => JSON.parse(line).status), ['ready', 'stopped']);
  assert.deepEqual(result.errors, []);
});

test('protocol regression: serve cancelled during startup accepts stopped without publishing ready', { skip: !windows }, async () => {
  const result = await runSessionProbe({ events: [], awaitStop: true, afterStopEvents: ['stopped'] }, 'serve', 'stop-after-start');
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.events.map((line: string) => JSON.parse(line).status), ['stopped']);
  assert.deepEqual(result.errors, []);
});

test('protocol regression: smoke stopped during startup cannot turn cancellation into success', { skip: !windows }, async () => {
  const result = await runSessionProbe({ events: [], awaitStop: true, afterStopEvents: ['stopped'] }, 'smoke', 'stop-after-start');
  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.events, []);
  assert.deepEqual(result.errors, ['EDGE_PROTOCOL_INVALID']);
});

test('protocol regression: protocol failure cannot recover by emitting a later valid trio', { skip: !windows }, async () => {
  const result = await runSessionProbe({ events: [...invalidReadyProbe.events, 'ready', 'smoke-passed', 'stopped'] });
  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.events, []);
  assert.deepEqual(result.errors, ['EDGE_PROTOCOL_INVALID']);
});

test('protocol regression: actual smoke CLI accepts only projected UTF-8 trio with real exit 0', { skip: !windows }, async () => {
  const { stage, data } = await stageProtocolProbe({ events: ['ready', 'smoke-passed', 'stopped'] }, false);
  const { stdout, stderr } = await run(resolve(stage, 'ChefOSEdge.exe'), ['--smoke', '--data-dir=' + data, '--database=chefos_edge_test_launcher'],
    { windowsHide: true, timeout: 15_000 });
  const events = stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.deepEqual(events.map(event => event.status), ['ready', 'smoke-passed', 'stopped']);
  assert.equal(events[0].dataDir, data, 'accented path must remain literal UTF-8');
  assert.equal(stderr, '');
  assert.ok(!/must-not-appear-probe|operator_token|postgresql:\/\//.test(stdout));
  const child = JSON.parse(await readFile(resolve(stage, 'child-observation.json'), 'utf8'));
  assert.equal(child.exitCode, 0);
});

for (const database of ['chefos_edge_launcher', 'chefos_edge_prod', 'postgres']) {
  test('database preflight: rejects ' + database + ' before starting the real Node probe or touching data', { skip: !windows }, async () => {
    const { stage, data } = await stageProtocolProbe({ events: ['ready', 'smoke-passed', 'stopped'] }, false);
    await assert.rejects(run(resolve(stage, 'ChefOSEdge.exe'), ['--smoke', '--data-dir=' + data, '--database=' + database],
      { windowsHide: true, timeout: 15_000 }), (error: any) => {
      assert.equal(error.code, 2, 'database outside backend pilot/test namespace must be rejected during argument parsing');
      assert.equal(error.stderr.trim(), 'EDGE_ARGUMENTS_INVALID');
      assert.equal(error.stdout, '');
      return true;
    });
    assert.equal(await exists(data), false, 'invalid database must not create state');
    assert.equal(await exists(resolve(stage, 'child-observation.json')), false, 'invalid database must not start Node');
  });
}

test('child launch configuration isolates PATH and quotes Windows arguments with real Node', { skip: !windows }, async () => {
  const harness = await compileHarness();
  const { stdout, stderr } = await run(harness, [root], { windowsHide: true, timeout: 15_000 });
  assert.equal(stdout.trim(), 'launcher-tests: process-config passed');
  assert.equal(stderr, '');
});

test('protocol projection drops sensitive fields and confines browser destinations', { skip: !windows }, async () => {
  const harness = await compileHarness();
  const { stdout, stderr } = await run(harness, [root, 'protocol'], { windowsHide: true, timeout: 15_000 });
  assert.equal(stdout.trim(), 'launcher-tests: protocol passed');
  assert.equal(stderr, '');
});

test('native WinForms controls reflect status, redact errors and minimize to the tray without starting a server', { skip: !windows }, async () => {
  const harness = await compileHarness();
  const { stdout, stderr } = await run(harness, [root, 'ui-view'], { windowsHide: true, timeout: 20_000 });
  assert.equal(stdout.trim(), 'launcher-tests: ui-view passed');
  assert.equal(stderr, '');
});

test('current-user data-directory mutex prevents a second child and is released on close', { skip: !windows }, async () => {
  const harness = await compileHarness();
  const { stdout, stderr } = await run(harness, [root, 'mutex', executable], { windowsHide: true, timeout: 15_000 });
  assert.equal(stdout.trim(), 'launcher-tests: mutex passed');
  assert.equal(stderr, '');
});

// Generated fixture contains real, unchanged Core/Portal/runtime dependencies.
// Only the copied fixture receives a hash manifest; private checkouts stay read-only.
async function stageRealRuntime(): Promise<string> {
  await compileLauncher();
  const stage = resolve(output, 'runtime-fixture');
  await mkdir(resolve(stage, '.runtime/core'), { recursive: true });
  await copyFile(executable, resolve(stage, 'ChefOSEdge.exe'));
  await copyFile(resolve(root, 'package.json'), resolve(stage, 'package.json'));
  await cp(resolve(root, 'dist/src'), resolve(stage, 'dist/src'), { recursive: true });
  for (const directory of ['node', 'openssl', 'portal']) {
    const target = resolve(stage, '.runtime', directory);
    if (!await exists(target)) await symlink(resolve(root, '.runtime', directory), target, 'junction');
  }
  if (!await exists(resolve(stage, 'node_modules'))) await symlink(resolve(root, 'node_modules'), resolve(stage, 'node_modules'), 'junction');
  const realCore = resolve(root, '.runtime/core');
  const fixtureCore = resolve(stage, '.runtime/core');
  for (const directory of ['src', 'database']) await cp(resolve(realCore, directory), resolve(fixtureCore, directory), { recursive: true });
  for (const name of ['package.json', 'package-lock.json']) {
    await copyFile(resolve(realCore, name), resolve(fixtureCore, name));
  }
  if (!await exists(resolve(fixtureCore, 'node_modules'))) await symlink(resolve(realCore, 'node_modules'), resolve(fixtureCore, 'node_modules'), 'junction');
  const { stdout } = await run('git', ['-C', realCore, 'rev-parse', 'HEAD'], { windowsHide: true, timeout: 10_000 });
  const commit = stdout.trim();
  assert.match(commit, /^[a-f0-9]{40}$/);
  await recordCoreSnapshot(fixtureCore, commit);
  return stage;
}

test('real Node smoke emits safe readiness and stops with its actual exit code', { skip: !runtimeIntegration, timeout: 180_000 }, async () => {
  const stage = await stageRealRuntime();
  const data = await mkdtemp(resolve(output, 'Dados com espaço & ação-'));
  try {
    const { stdout, stderr } = await run(resolve(stage, 'ChefOSEdge.exe'), ['--smoke', '--data-dir=' + data,
      '--db-port=55470', '--port-base=4610', '--database=chefos_edge_test_launcher'],
    { cwd: root, windowsHide: true, timeout: 150_000 });
    assert.match(stdout, /"status":"ready"/, 'launcher must actually supervise Node and emit readiness');
    const events = stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
    assert.deepEqual(events.map(event => event.status), ['ready', 'smoke-passed', 'stopped']);
    assert.equal(events[0].config.operationalUrl, 'https://localhost:4613');
    assert.equal(events[0].dataDir, data);
    assert.equal(events[1].coreReady, true);
    assert.equal(events[1].portalReady, true);
    assert.equal(events[1].backup.receipt.count, 2);
    assert.equal(stderr, '');
    assert.ok(!stdout.includes('postgresql://') && !stdout.includes('operator_token'));
  } finally { await rm(data, { recursive: true, force: true }); }
});

// Explicit opt-in: the parent packager owns the final staged/installed verification.
test('real desktop supervision waits for stop acknowledgement before closing WinForms', { skip: !runtimeIntegration, timeout: 180_000 }, async () => {
  const stage = await stageRealRuntime();
  const harness = await compileHarness();
  const data = await mkdtemp(resolve(output, 'desktop-data-'));
  try {
    const { stdout, stderr } = await run(harness, [stage, 'ui', data], { windowsHide: true, timeout: 165_000 });
    assert.equal(stdout.trim(), 'launcher-tests: desktop-ui passed');
    assert.equal(stderr, '');
  } finally { await rm(data, { recursive: true, force: true }); }
});
