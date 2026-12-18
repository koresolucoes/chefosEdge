import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, readdir, rm, lstat, symlink } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { createServer } from 'node:net';

export const exec = promisify(execFile);
export const root = resolve('.');
export const data = join(root, '.data');
export const node = process.platform === 'win32' ? join(root, '.runtime/node/node.exe') : process.execPath;
export const evidence = join(root, 'test-results/account-onboarding/fixes/files');
export async function fixture(prefix = 'edge-account-review-files-') {
  assert.ok(['edge-account-review-files-', 'review-cleanup-'].includes(prefix));
  await mkdir(data, { recursive: true });
  return mkdtemp(join(data, prefix));
}
export async function removeFixture(path: string) {
  const rel = relative(data, resolve(path));
  assert.ok(!isAbsolute(rel) && !rel.includes('..') && /^(edge-account-review-files-|review-cleanup-)[^/\\]+$/.test(rel), 'cleanup is fixture-owned');
  await rm(path, { recursive: true, force: true });
}
export async function junction(path: string, target: string) {
  await symlink(target, path, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal((await lstat(path)).isSymbolicLink(), true, 'real filesystem link exists');
}
function owned(path: string) {
  const rel = relative(data, resolve(path));
  if (isAbsolute(rel) || rel.startsWith('..') || !/^(edge-account-review-files-|review-cleanup-)/.test(rel)) throw new Error('REVIEW_FIXTURE_REQUIRED');
}
export async function powershell(path: string, script: string) {
  owned(path);
  return exec(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from("$ErrorActionPreference='Stop';" + script, 'utf16le').toString('base64')],
    { env: { ...process.env, EDGE_REVIEW_TARGET: resolve(path) }, windowsHide: true, timeout: 15_000 });
}
export async function aclSnapshot(path: string): Promise<string> {
  if (process.platform !== 'win32') return String((await lstat(path)).mode & 0o777);
  return (await powershell(path, "(Get-Acl -LiteralPath $env:EDGE_REVIEW_TARGET).Sddl")).stdout.trim();
}
export async function addPublicRead(path: string) {
  if (process.platform !== 'win32') return;
  owned(path);
  await exec(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/icacls.exe'), [path, '/grant', '*S-1-1-0:(RX)', '*S-1-5-32-545:(RX)'], { windowsHide: true, timeout: 5000 });
}
export async function aclFacts(path: string): Promise<{ serviceOnly: boolean; protected: boolean; inheritable: boolean; inheritedOnly: boolean }> {
  const output = await powershell(path, "$sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value;$a=Get-Acl -LiteralPath $env:EDGE_REVIEW_TARGET;$r=@($a.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]));[pscustomobject]@{serviceOnly=($r.Count -eq 1 -and $r[0].IdentityReference.Value -eq $sid -and $r[0].AccessControlType -eq 'Allow' -and ($r[0].FileSystemRights -band [System.Security.AccessControl.FileSystemRights]::FullControl) -eq [System.Security.AccessControl.FileSystemRights]::FullControl);protected=$a.AreAccessRulesProtected;inheritable=($r.Count -eq 1 -and [int]$r[0].InheritanceFlags -eq 3 -and [int]$r[0].PropagationFlags -eq 0);inheritedOnly=($r.Count -eq 1 -and $r[0].IsInherited)}|ConvertTo-Json -Compress");
  return JSON.parse(output.stdout.trim());
}
export async function portFree(port: number) {
  return new Promise<boolean>(accept => {
    const server = createServer();
    server.once('error', () => accept(false));
    server.listen(port, '127.0.0.1', () => server.close(error => accept(!error)));
  });
}
export async function assertFree(ports: number[]) {
  for (const port of ports) assert.equal(await portFree(port), true, `fixture port ${port} is free`);
}
export async function bytesSnapshot(path: string): Promise<Map<string, Buffer>> {
  const result = new Map<string, Buffer>();
  async function visit(dir: string) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      if (entry.isDirectory()) await visit(file);
      else if (entry.isFile()) result.set(relative(path, file), await readFile(file));
    }
  }
  await visit(path); return result;
}
export function bytesEqual(a: Map<string, Buffer>, b: Map<string, Buffer>) {
  return a.size === b.size && [...a].every(([name, bytes]) => bytes.equals(b.get(name) ?? Buffer.alloc(0)));
}
