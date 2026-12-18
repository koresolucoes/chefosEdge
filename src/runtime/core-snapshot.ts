import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
export const EDGE_CORE_REVISION = 'b1441210ad199cf2fa41823d4e4f7182395a75f8';

interface Snapshot { schemaVersion: 1; commit: string; files: { path: string; sha256: string }[]; }
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');
export async function coreSourceFiles(root: string): Promise<string[]> {
  const files = ['package-lock.json', 'package.json'];
  async function walk(relative: string): Promise<void> {
    const info = await lstat(join(root, relative));
    if (info.isSymbolicLink()) throw new Error('EDGE_CORE_SOURCE_LINK');
    if (info.isDirectory()) for (const name of (await readdir(join(root, relative))).sort()) await walk(relative + '/' + name);
    else if (info.isFile()) files.push(relative);
    else throw new Error('EDGE_CORE_SOURCE_INVALID');
  }
  if (!(await lstat(root)).isDirectory() || (await lstat(root)).isSymbolicLink()) throw new Error('EDGE_CORE_SOURCE_LINK');
  for (const file of files) {
    const info = await lstat(join(root, file));
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('EDGE_CORE_SOURCE_LINK');
  }
  await walk('src'); await walk('database'); return files.sort();
}
/** Build-time record, not a signature or entitlement to redistribute the private Core. */
export async function recordCoreSnapshot(root: string, commit: string): Promise<void> {
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error('EDGE_CORE_SNAPSHOT_MISMATCH');
  const files = await coreSourceFiles(root);
  const snapshot: Snapshot = { schemaVersion: 1, commit, files: await Promise.all(files.map(async path => ({ path, sha256: digest(await readFile(join(root, path))) }))) };
  await writeFile(join(root, '.edge-snapshot.json'), JSON.stringify(snapshot, null, 2) + '\n');
}
/** Installed distributions verify every source/SQL file; developer checkouts retain the Git pin. */
export async function verifyCoreSnapshot(root: string, expected: string): Promise<void> {
  let raw: string;
  try { raw = await readFile(join(root, '.edge-snapshot.json'), 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const result = await promisify(execFile)('git', ['-C', root, 'rev-parse', 'HEAD'], { windowsHide: true, timeout: 5000 });
    if (result.stdout.trim() !== expected) throw new Error('EDGE_CORE_SNAPSHOT_MISMATCH');
    return;
  }
  try {
    const snapshot = JSON.parse(raw) as Snapshot;
    if (snapshot.schemaVersion !== 1 || snapshot.commit !== expected || !Array.isArray(snapshot.files)) throw new Error();
    const actual = await coreSourceFiles(root);
    if (actual.length !== snapshot.files.length) throw new Error();
    for (let index = 0; index < actual.length; index++) {
      const entry = snapshot.files[index]!;
      if (entry.path !== actual[index] || !/^[a-f0-9]{64}$/.test(entry.sha256) || digest(await readFile(join(root, actual[index]!))) !== entry.sha256) throw new Error();
    }
  } catch { throw new Error('EDGE_CORE_SNAPSHOT_MISMATCH'); }
}
