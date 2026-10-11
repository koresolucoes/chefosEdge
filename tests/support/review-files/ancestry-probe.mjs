import { mock } from 'node:test';
import * as fs from 'node:fs/promises';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
const project = resolve(process.argv[2]), target = join(project, '.data/edge-account-negative');
const rel = relative(resolve('.data'), project);
if (isAbsolute(rel) || rel.startsWith('..') || !rel.startsWith('edge-account-review-files-')) throw new Error('REVIEW_SPARSE_FIXTURE_REQUIRED');
const actual = { ...fs }, namedExports = { ...actual }; let touches = 0, watching = false;
for (const method of ['mkdir', 'open', 'readFile', 'chmod', 'rename', 'unlink']) namedExports[method] = async (...args) => {
  if (watching && args.some(x => typeof x === 'string' && resolve(x).toLowerCase().startsWith(join(project, '.data').toLowerCase()))) touches++;
  return actual[method](...args);
};
mock.module('node:fs/promises', { namedExports });
const { reserveAccountDirectory } = await import(pathToFileURL(join(project, 'src/cloud/account.ts')).href);
let guard = false; watching = true;
try { await reserveAccountDirectory({ dataDir: target, trust: JSON.parse(process.env.EDGE_REVIEW_PUBLIC_TRUST) }); }
catch (error) { guard = error.message === 'EDGE_DIRECTORY_LINK_FORBIDDEN'; }
watching = false;
console.log(JSON.stringify({ guard, noExternalIO: touches === 0 }));
mock.restoreAll();
