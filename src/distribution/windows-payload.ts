import { lstat, readdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
function hasForbiddenSegment(path: string): boolean {
  return path.split('/').some(segment => ['.git', '.data', 'test-results', '.env'].includes(segment.toLowerCase()));
}
function permitted(path: string): boolean {
  if (hasForbiddenSegment(path) || /(?:^|\/)(?:settings|pilot-access)\.json$|\.(?:pem|key)$|(?:^|\/)\.env(?:\.|$)/i.test(path)) return false;
  return ['ChefOSEdge.exe', 'ChefOSEdge.exe.config', 'package.json', 'package-lock.json', 'README.md'].includes(path)
    || path.startsWith('node_modules/') || path.startsWith('dist/src/') || path.startsWith('docs/')
    || ['assets/chefos.ico', 'assets/chefos-symbol.png'].includes(path)
    || /^\.runtime\/core\/(?:src\/|database\/|node_modules\/|package(?:-lock)?\.json$|\.edge-snapshot\.json$)/.test(path)
    || /^\.runtime\/node\/(?:node\.exe|LICENSE)$/.test(path)
    || /^\.runtime\/openssl\/(?:openssl\.exe|libssl-3-x64\.dll|libcrypto-3-x64\.dll|openssl\.cnf|LICENSE)$/.test(path)
    || path.startsWith('.runtime/portal/');
}
/** A local-only installer may contain private code, but never an initialized installation or credentials. */
export async function validateWindowsPayload(root: string) {
  let files = 0, bytes = 0;
  const hash = createHash('sha256');
  async function walk(relative: string): Promise<void> {
    const info = await lstat(join(root, relative));
    if (info.isSymbolicLink() || hasForbiddenSegment(relative)) throw new Error('EDGE_WINDOWS_PAYLOAD_REJECTED:' + relative);
    if (info.isDirectory()) { for (const name of (await readdir(join(root, relative))).sort()) await walk(relative ? relative + '/' + name : name); return; }
    if (!info.isFile() || !permitted(relative)) throw new Error('EDGE_WINDOWS_PAYLOAD_REJECTED:' + relative);
    const data = await readFile(join(root, relative));
    hash.update(relative + '\0').update(createHash('sha256').update(data).digest()); files++; bytes += data.length;
  }
  await walk('');
  return { classification: 'PRIVATE_LOCAL_WINDOWS_INSTALLER' as const, files, bytes, payloadSha256: hash.digest('hex') };
}
