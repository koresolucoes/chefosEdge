import { readFile, open, rename } from 'node:fs/promises';
import { securePilotFile } from '../../../src/runtime/pilot-database.ts';
import { fixture, removeFixture, powershell } from './helpers.ts';
const dir = await fixture();
const temporary = dir + '/state.tmp', path = dir + '/state.json';
try {
  const handle = await open(temporary, 'wx', 0o600);
  try { await securePilotFile(temporary); await handle.writeFile('{}'); await handle.sync(); }
  finally { await handle.close(); }
  await rename(temporary, path);
  const source = await readFile('src/cloud/private-files.ts', 'utf8');
  const script = /const windowsAclScript = `([\s\S]*?)`;/.exec(source)[1];
  try {
    const result = await powershell(path, script.replace('$env:EDGE_PRIVATE_ACL_TARGET', '$env:EDGE_REVIEW_TARGET').replace("$env:EDGE_PRIVATE_ACL_KIND -eq 'directory'", '$false'));
    console.log(JSON.stringify({ diagnostic: 'second-ACL-after-rename', verified: JSON.parse(result.stdout).verified === true }));
  } catch (error) {
    const text = String(error.stderr ?? '');
    console.log(JSON.stringify({ diagnostic: 'second-ACL-after-rename', verified: false, privilege: text.includes('SeSecurityPrivilege'), accessDenied: /denied|negado/i.test(text), validationFailure: text.includes('EDGE_PRIVATE_ACL_UNVERIFIED'), reparseFailure: text.includes('EDGE_DIRECTORY_LINK_FORBIDDEN') }));
  }
} finally { await removeFixture(dir); }
