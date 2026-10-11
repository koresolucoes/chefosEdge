// Real Windows DACL; suppress only the setter to ensure the subsequent effective
// ACL read, rather than a command's apparent success, controls acceptance.
import { mock } from 'node:test';
import * as childProcess from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { fixture, removeFixture, addPublicRead, aclFacts } from './helpers.ts';
const dir = await fixture(), path = join(dir, 'segredo [ação] ; $null.json');
let setterSuppressed = false;
const wrapped = (...args) => childProcess.execFile(...args);
wrapped[promisify.custom] = async (binary, args, options) => {
  const position = args.indexOf('-EncodedCommand');
  if (position >= 0 && options?.env?.EDGE_PRIVATE_ACL_TARGET === path) {
    const script = Buffer.from(args[position + 1], 'base64').toString('utf16le');
    if (script.includes('[System.IO.File]::SetAccessControl($path,$acl)')) {
      const unchanged = script.replace('if($directory){[System.IO.Directory]::SetAccessControl($path,$acl)}else{[System.IO.File]::SetAccessControl($path,$acl)};', '# setter deliberately suppressed by test\n');
      args = [...args]; args[position + 1] = Buffer.from(unchanged, 'utf16le').toString('base64'); setterSuppressed = true;
    }
  }
  return promisify(childProcess.execFile)(binary, args, options);
};
mock.module('node:child_process', { namedExports: { ...childProcess, execFile: wrapped } });
const { securePilotFile } = await import('../../../src/runtime/pilot-database.ts');
try {
  await writeFile(path, 'synthetic private bytes\n'); await addPublicRead(path);
  let rejected = false;
  try { await securePilotFile(path); } catch (error) { rejected = error.message === 'EDGE_PRIVATE_ACL_UNVERIFIED'; }
  console.log(JSON.stringify({ proof: 'windows-real-effective-dacl-with-noop-setter', setterSuppressed, rejected, extraAceStillObserved: !(await aclFacts(path)).serviceOnly }));
} finally { await removeFixture(dir); mock.restoreAll(); }
