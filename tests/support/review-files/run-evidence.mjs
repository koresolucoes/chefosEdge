import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
const [label, ...args] = process.argv.slice(2);
if (!/^[a-z0-9-]+$/.test(label ?? '') || args.length === 0) throw new Error('EVIDENCE_ARGUMENTS_REQUIRED');
const out = resolve('test-results/account-onboarding/fixes/files');
await mkdir(out, { recursive: true });
if (args.includes('--test')) args.splice(args.indexOf('--test') + 1, 0, '--test-reporter=tap');
const command = [process.execPath, ...args];
let log = '';
const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
child.stdout.on('data', x => { log += x.toString(); });
child.stderr.on('data', x => { log += x.toString(); });
const code = await new Promise((accept, reject) => { child.once('error', reject); child.once('exit', accept); });
await writeFile(join(out, label + '.tap'), log);
const totals = {};
for (const key of ['tests', 'suites', 'pass', 'fail', 'cancelled', 'skipped', 'todo']) {
  const values = [...log.matchAll(new RegExp('^# ' + key + ' (\\d+)\\r?$', 'gm'))].map(x => Number(x[1]));
  totals[key] = values.length === 1 ? values[0] : null;
}
await writeFile(join(out, label + '.json'), JSON.stringify({ label, command, exitCode: code, totals }, null, 2) + '\n');
console.log(JSON.stringify({ label, exitCode: code, totals }));
process.exitCode = code;
