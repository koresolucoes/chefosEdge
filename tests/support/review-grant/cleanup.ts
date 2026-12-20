import { loadNativePostgresBinaries } from '../../../src/runtime/pilot-database.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { freePort } from './fixture.js';

// Never scan or stop other fixtures, pilots, ports, or a cluster reached through a link.
const root = resolve('.data'), prefix = 'edge-account-review-grant-';
const exec = promisify(execFile), { pg_ctl } = await loadNativePostgresBinaries();
const exists = (path: string) => lstat(path).then(() => true,error => { if(error.code==='ENOENT') return false; throw error; });
let removed = 0, stopped = 0, uninitialized = 0;
for (const entry of await readdir(root,{withFileTypes:true})) {
  if (!entry.name.startsWith(prefix)) continue;
  assert.equal(entry.isDirectory() && !entry.isSymbolicLink(),true);
  const directory = join(root,entry.name), cluster = join(directory,'postgres');
  assert.equal((await realpath(directory)).toLowerCase(),directory.toLowerCase());
  if (await exists(cluster)) assert.equal((await lstat(cluster)).isSymbolicLink(),false);
  const initialized = await exists(join(cluster,'PG_VERSION'));
  let running = false, status: number | undefined;
  try { await exec(pg_ctl,['-D',cluster,'status'],{windowsHide:true,timeout:5000}); running=true; }
  catch (error) { status=(error as {code?:number}).code; }
  if (initialized) {
    const settings=JSON.parse(await readFile(join(directory,'settings.json'),'utf8'));
    assert.equal(settings.host==='127.0.0.1' && settings.port===55494 && settings.databaseName==='chefos_edge_test_account_review_grant',true);
    assert.equal((await readFile(join(cluster,'PG_VERSION'),'utf8')).trim(),'17');
    if (running) {
      await exec(pg_ctl,['-D',cluster,'-m','fast','-w','-t','15','stop'],{windowsHide:true,timeout:20_000});
      try { await exec(pg_ctl,['-D',cluster,'status'],{windowsHide:true,timeout:5000}); throw new Error('REVIEW_GRANT_CLUSTER_STILL_ACTIVE'); }
      catch(error) { status=(error as {code?:number}).code; }
    }
    assert.equal(status,3,'native status must prove stopped before rm'); stopped++;
  } else {
    assert.equal(running,false); assert.equal([3,4].includes(status!),true);
    assert.equal(await exists(join(cluster,'postmaster.pid')),false); uninitialized++;
  }
  await rm(directory,{recursive:true,force:false,maxRetries:2,retryDelay:200}); removed++;
}
for (const port of [55494,4830,4831,4832,4833,4834]) await freePort(port);
console.log(JSON.stringify({removedOwnDirectories:removed,nativeStoppedDirectories:stopped,neverInitializedDirectories:uninitialized,ownPortsFree:true,otherFixturesUntouched:true},null,2));
