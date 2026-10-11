// Logic-only POSIX probe on Windows: real helpers, recorded chmod calls.
// This deliberately does NOT claim Linux/non-root runtime homologation.
import { mock } from 'node:test';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { fixture, removeFixture } from './helpers.ts';
const modes = [];
const actual = { ...fs };
mock.module('node:fs/promises', { namedExports: { ...actual, chmod: async (path, mode) => { modes.push({ directory: (await actual.lstat(path)).isDirectory(), mode }); await actual.chmod(path, mode); } } });
Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
const { secureAccountDirectory } = await import('../../../src/cloud/private-files.ts');
const { securePilotFile } = await import('../../../src/runtime/pilot-database.ts');
const dir = await fixture();
try {
  const file = join(dir, 'private.txt'); await actual.writeFile(file, 'synthetic bytes');
  await secureAccountDirectory(dir); await securePilotFile(file);
  console.log(JSON.stringify({ proof: 'logic-only-posix-modes-on-windows', directory0700: modes.some(x => x.directory && x.mode === 0o700), file0600: modes.some(x => !x.directory && x.mode === 0o600), directoryTraversable: modes.filter(x => x.directory).every(x => (x.mode & 0o100) !== 0) }));
} finally { await removeFixture(dir); mock.restoreAll(); }
