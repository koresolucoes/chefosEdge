import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, copyFile, readdir, lstat, readFile, writeFile, rm, access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
const args = process.argv.slice(2);
if (args.length > 1 || (args[0] && !['--runtime-only', '--finish'].includes(args[0]))) {
  process.stderr.write('EDGE_WINDOWS_BUILD_ARGUMENTS_INVALID\n'); process.exit(1);
}
const root = fileURLToPath(new URL('../', import.meta.url));
const stage = join(root, '.runtime/packages/windows-x64');
const output = join(root, 'release');
const core = join(root, '.runtime/core');
const commit = '7c580613fb3bdd0b486d2665d73e02ed4506a549';
const run = promisify(execFile);
async function command(file, parameters, cwd = root) {
  const result = await run(file, parameters, { cwd, windowsHide: true, timeout: 240_000, maxBuffer: 4 * 1024 * 1024 });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  return result;
}
async function copy(source, target) {
  const info = await lstat(source);
  if (info.isSymbolicLink()) throw new Error('EDGE_WINDOWS_BUILD_SOURCE_LINK');
  if (info.isDirectory()) {
    await mkdir(target, { recursive: true });
    for (const name of await readdir(source)) {
      if (name === '.bin') continue; // npm shell launchers are not used by the absolute Node entrypoint.
      await copy(join(source, name), join(target, name));
    }
  } else if (info.isFile()) { await mkdir(resolve(target, '..'), { recursive: true }); await copyFile(source, target); }
  else throw new Error('EDGE_WINDOWS_BUILD_SOURCE_INVALID');
}
async function dependencies(directory) {
  const npmCli = process.env.npm_execpath;
  if (!npmCli || !npmCli.endsWith('npm-cli.js')) throw new Error('EDGE_WINDOWS_BUILD_USE_NPM_SCRIPT');
  await command(process.execPath, [npmCli, 'ci', '--omit=dev', '--ignore-scripts', '--offline', '--no-audit', '--no-fund'], directory);
  const bins = [];
  async function removeBins(path) {
    for (const item of await readdir(path, { withFileTypes: true })) {
      if (item.name === '.bin') bins.push(join(path, item.name));
      else if (item.isDirectory()) await removeBins(join(path, item.name));
    }
  }
  await removeBins(join(directory, 'node_modules'));
  for (const path of bins) await rm(path, { recursive: true, force: true });
}
async function main() {
  if (process.platform !== 'win32' || process.arch !== 'x64' || process.versions.node !== '24.21.0') throw new Error('EDGE_WINDOWS_BUILD_PLATFORM_REQUIRED');
  const { recordCoreSnapshot, verifyCoreSnapshot, coreSourceFiles } = await import('../dist/src/runtime/core-snapshot.js');
  const { validateWindowsPayload } = await import('../dist/src/distribution/windows-payload.js');
  await mkdir(output, { recursive: true });
  if (args[0] !== '--finish') {
    const revision = await run('git', ['-C', core, 'rev-parse', 'HEAD'], { windowsHide: true });
    const changes = await run('git', ['-C', core, 'status', '--porcelain', '--', 'src', 'database', 'package.json', 'package-lock.json'], { windowsHide: true });
    if (revision.stdout.trim() !== commit || changes.stdout.trim()) throw new Error('EDGE_CORE_SNAPSHOT_MISMATCH');
    // Delete only this fixed, generated payload; never installation data or the source Core/Portal.
    await rm(stage, { recursive: true, force: true }); await mkdir(stage, { recursive: true });
    await copy(join(root, 'package.json'), join(stage, 'package.json'));
    await copy(join(root, 'package-lock.json'), join(stage, 'package-lock.json'));
    await copy(join(root, 'dist/src'), join(stage, 'dist/src'));
    await copy(join(root, 'README.md'), join(stage, 'README.md'));
    await copy(join(root, 'docs'), join(stage, 'docs'));
    await copy(join(root, '.runtime/portal'), join(stage, '.runtime/portal'));
    for (const name of ['node.exe', 'LICENSE']) await copy(join(root, '.runtime/node', name), join(stage, '.runtime/node', name));
    for (const name of ['openssl.exe', 'libssl-3-x64.dll', 'libcrypto-3-x64.dll', 'openssl.cnf', 'LICENSE']) await copy(join(root, '.runtime/openssl', name), join(stage, '.runtime/openssl', name));
    for (const path of await coreSourceFiles(core)) await copy(join(core, path), join(stage, '.runtime/core', path));
    await copy(join(core, 'package-lock.json'), join(stage, '.runtime/core/package-lock.json'));
    await recordCoreSnapshot(join(stage, '.runtime/core'), commit);
    await dependencies(stage); await dependencies(join(stage, '.runtime/core'));
    await access(join(stage, 'node_modules/@embedded-postgres/windows-x64/native/bin/postgres.exe'));
    for (const name of ['chefos.ico', 'chefos-symbol.png']) await copy(join(root, '.runtime/branding', name), join(stage, 'assets', name));
    await verifyCoreSnapshot(join(stage, '.runtime/core'), commit);
    const receipt = await validateWindowsPayload(stage);
    await writeFile(join(output, 'windows-runtime-receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
    if (args[0] === '--runtime-only') { console.log(JSON.stringify({ status: 'windows-runtime-staged', stage, ...receipt })); return; }
  }
  await verifyCoreSnapshot(join(stage, '.runtime/core'), commit);
  const compiler = join(process.env.SystemRoot ?? 'C:/Windows', 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
  await command(compiler, ['/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/reference:System.Windows.Forms.dll', '/reference:System.Drawing.dll', '/reference:System.Web.Extensions.dll', '/win32icon:' + join(stage, 'assets/chefos.ico'), '/win32manifest:' + join(root, 'packaging/windows/app.manifest'), '/out:' + join(stage, 'ChefOSEdge.exe'), join(root, 'packaging/windows/ChefOSEdge.cs')]);
  // Both native launcher and backend are exercised separately against this exact staged distribution.
  const receipt = await validateWindowsPayload(stage);
  const iscc = join(root, '.runtime/build-tools/node_modules/innosetup-compiler/bin/ISCC.exe');
  await command(iscc, ['/Q', '/DStage=' + stage, '/DOutput=' + output, join(root, 'packaging/windows/installer.iss')]);
  const installer = join(output, 'ChefOS-Edge-Setup-0.1.0-pilot.1-win-x64.exe');
  const artifact = await readFile(installer);
  const report = { status: 'built-not-yet-installation-verified', signed: false, installer, installerBytes: artifact.length, sha256: createHash('sha256').update(artifact).digest('hex'), coreCommit: commit, payload: receipt };
  await writeFile(join(output, 'windows-build.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report));
}
main().catch(error => { process.stderr.write((error instanceof Error ? error.message : 'EDGE_WINDOWS_BUILD_FAILED') + '\n'); process.exitCode = 1; });
