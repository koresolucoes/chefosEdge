import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdir,mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {fictionalIssuer,fictionalSnapshot,sealFixture} from './support/edge-account/envelopes.js';
const exec=promisify(execFile),node=resolve('.runtime/node/node.exe');

test('Node24 CLI runs real public request, encrypted import and durable status without printing any credential', {timeout:150_000},async()=>{
  await mkdir(resolve('.data'),{recursive:true});const dir=await mkdtemp(resolve('.data/edge-account-cli-')),fixtureDir=await mkdtemp(resolve('.data/edge-account-cli-fixture-'));
  try{
    const run=(...args:string[])=>exec(node,['--import','tsx','scripts/edge-account.ts',...args],{cwd:resolve('.'),windowsHide:true,timeout:100_000});
    const help=await run('--help');assert.ok(help.stdout.includes('serve'));
    const issuer=await fictionalIssuer(),trustFile=join(fixtureDir,'FICTIONAL-trusted-public-issuer.json');await writeFile(trustFile,JSON.stringify(issuer.trust));
    const common=['--data-dir',dir,'--trust',trustFile],db=['--db-port','55492','--database','chefos_edge_test_account_cli'];
    const requestResult=JSON.parse((await run('request',...common)).stdout);assert.equal(requestResult.mode,'request_created');
    const request=JSON.parse(await readFile(requestResult.request_file,'utf8')),fiction=await fictionalSnapshot(request,issuer.trust.storeId),bundle=await sealFixture(issuer,request,fiction.snapshot),bundleFile=join(fixtureDir,'FICTIONAL-encrypted-response.json');
    await writeFile(bundleFile,JSON.stringify({version:1,bundle,summary:{store_id:fiction.snapshot.store.id,store_name:fiction.snapshot.store.name,employee_count:1,role_count:1,offline_until:fiction.snapshot.offline_until}}));
    const imported=await run('import',...common,...db,'--bundle',bundleFile);const summary=JSON.parse(imported.stdout);assert.equal(summary.store_id,fiction.snapshot.store.id);assert.equal(summary.employee_count,1);
    const status=JSON.parse((await run('status',...common,...db)).stdout);assert.equal(status.mode,'bound');assert.equal(status.employee_count,1);
    for(const text of [help.stdout,imported.stdout,imported.stderr,JSON.stringify(status)]){assert.equal(text.includes(fiction.pin),false);assert.equal(text.includes(fiction.snapshot.employees[0].pin.hash),false);assert.equal(text.includes('private_jwk'),false);}
    await assert.rejects(run('import',...common,...db,'--bundle',bundleFile),(e:any)=>e.stderr.includes('EDGE_BUNDLE_REPLAY'));
  }finally{await rm(dir,{recursive:true,force:true});await rm(fixtureDir,{recursive:true,force:true});}
});
