import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, realpath, readdir, chmod } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';

/** Check ancestors first: never inspect a subtree through a link/junction. */
export async function assertPrivatePath(path: string, options: { tree?: boolean; allowMissing?: boolean } = {}): Promise<void> {
  const target = resolve(path), chain: string[] = [];
  for (let current = target;; current = dirname(current)) {
    chain.push(current);
    if (dirname(current) === current) break;
  }
  const same = (a: string, b: string) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  async function check(current: string) {
    const stat = await lstat(current);
    if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1) || !same(resolve(await realpath(current)), current)) throw new Error('EDGE_DIRECTORY_LINK_FORBIDDEN');
    return stat;
  }
  for (const current of chain.reverse()) {
    try { await check(current); }
    catch (error) {
      if (options.allowMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  }
  if (options.tree) {
    async function visit(current: string): Promise<void> {
      if ((await check(current)).isDirectory()) {
        const names = await readdir(current);
        await check(current);
        for (const name of names) await visit(join(current, name));
      }
    }
    await visit(target);
  }
}

// Fixed script; the literal path is an environment value, never shell/code text.
// Construct only Access security: copying Get-Acl's SACL can require a privilege
// an ordinary service user does not have. No parent/user-home ACL is modified.
const windowsAclScript = `
$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';
function Assert-Physical([string]$path) {
  $chain=[System.Collections.Generic.List[string]]::new();$item=$path;
  while($item){$chain.Add($item);$parent=[System.IO.Path]::GetDirectoryName($item);if($parent -eq $item){break};$item=$parent};$chain.Reverse();
  foreach($item in $chain){if(([System.IO.File]::GetAttributes($item) -band [System.IO.FileAttributes]::ReparsePoint) -ne 0){throw 'EDGE_DIRECTORY_LINK_FORBIDDEN'}}
}
$path=[System.IO.Path]::GetFullPath($env:EDGE_PRIVATE_ACL_TARGET);Assert-Physical $path;
$sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User;
if($sid.Value -notmatch '^S-1-[0-9]+(-[0-9]+)+$'){throw 'EDGE_WINDOWS_IDENTITY_REQUIRED'};
$directory=$env:EDGE_PRIVATE_ACL_KIND -eq 'directory';
$flags=[System.Security.AccessControl.InheritanceFlags]::None;
if($directory){$acl=[System.Security.AccessControl.DirectorySecurity]::new();$flags=[System.Security.AccessControl.InheritanceFlags]3}
else{$acl=[System.Security.AccessControl.FileSecurity]::new()};
$acl.SetAccessRuleProtection($true,$false);
$rule=[System.Security.AccessControl.FileSystemAccessRule]::new($sid,[System.Security.AccessControl.FileSystemRights]::FullControl,$flags,[System.Security.AccessControl.PropagationFlags]::None,[System.Security.AccessControl.AccessControlType]::Allow);
$acl.AddAccessRule($rule);Assert-Physical $path;
if($directory){[System.IO.Directory]::SetAccessControl($path,$acl)}else{[System.IO.File]::SetAccessControl($path,$acl)};Assert-Physical $path;
$effective=Get-Acl -LiteralPath $path;$rules=@($effective.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]));
$verified=$effective.AreAccessRulesProtected -and $rules.Count -eq 1 -and $rules[0].IdentityReference.Value -eq $sid.Value -and $rules[0].AccessControlType -eq 'Allow' -and -not $rules[0].IsInherited -and [int]$rules[0].FileSystemRights -eq [int][System.Security.AccessControl.FileSystemRights]::FullControl -and [int]$rules[0].InheritanceFlags -eq [int]$flags -and [int]$rules[0].PropagationFlags -eq 0;
if(-not $verified){throw 'EDGE_PRIVATE_ACL_UNVERIFIED'};
[pscustomobject]@{verified=$true}|ConvertTo-Json -Compress;
`;

/** Apply and read back an exclusive service-user DACL, not an additive grant. */
export async function securePrivatePath(path: string, kind: 'file' | 'directory'): Promise<void> {
  await assertPrivatePath(path, { tree: kind === 'directory' });
  const stat = await lstat(path);
  if (kind === 'directory' ? !stat.isDirectory() : !stat.isFile()) throw new Error('EDGE_PRIVATE_PATH_TYPE_INVALID');
  await chmod(path, kind === 'directory' ? 0o700 : 0o600);
  if (process.platform !== 'win32') return;
  const system = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  try {
    const result = await promisify(execFile)(system, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(windowsAclScript, 'utf16le').toString('base64')], {
      env: { ...process.env, EDGE_PRIVATE_ACL_TARGET: resolve(path), EDGE_PRIVATE_ACL_KIND: kind }, windowsHide: true, timeout: 10_000, maxBuffer: 16_384,
    });
    if (JSON.parse(result.stdout.trim()).verified !== true) throw new Error();
  } catch { throw new Error('EDGE_PRIVATE_ACL_UNVERIFIED'); }
  await assertPrivatePath(path);
}

/** Directory ACEs inherit to both files AND subdirectories on Windows. */
export async function secureAccountDirectory(path: string): Promise<void> {
  await securePrivatePath(path, 'directory');
}
