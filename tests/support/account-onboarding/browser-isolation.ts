import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import {readFile,rm,lstat} from 'node:fs/promises';
import {resolve,join,dirname,basename} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createRequire} from 'node:module';
import net from 'node:net';
import type {PilotDatabase} from '../../../src/runtime/pilot-types.js';
import {pilotProjectRoot} from '../../../src/runtime/pilot-database.js';

const exec=promisify(execFile),digest=(value:Buffer)=>createHash('sha256').update(value).digest('hex');
export const browserPorts={cloudDb:55604,edgeDb:55605,cloudCore:4890,cloudAuth:4891,cloudManagement:4892,cloudOperational:4893,edge:{core:4900,auth:4901,management:4902,operational:4903,setup:4904}} as const;
export async function assertBrowserPortFree(port:number):Promise<void>{
  await new Promise<void>((accept,reject)=>{const server=net.createServer();server.once('error',reject);server.listen(port,'127.0.0.1',()=>server.close(error=>error?reject(error):accept()));});
}
function assertOwnedDirectory(directory:string){
  assert.equal(dirname(resolve(directory)).toLowerCase(),resolve(pilotProjectRoot,'.data').toLowerCase());
  assert.match(basename(directory),/^edge-account-final-d-[a-zA-Z0-9_-]+$/);
}
export interface BrowserClusterOwnership{directory:string;port:number;nativePid:number;nativeDataPath:string;database:string;version:string;}
export async function captureBrowserCluster(database:PilotDatabase,directory:string,port:number):Promise<BrowserClusterOwnership>{
  assertOwnedDirectory(directory);
  const data=(await database.adminPool.query("SELECT host(inet_server_addr()) AS host,current_setting('port') AS port,current_database() AS db,current_setting('server_version') AS version")).rows[0];
  assert.equal(data.host,'127.0.0.1');assert.equal(data.port,String(port));assert.match(data.db,/^chefos_edge_test_/);assert.match(data.version,/^17\./);
  const pid=(await readFile(join(directory,'postgres/postmaster.pid'),'utf8')).split(/\r?\n/);
  assert.equal(resolve(pid[1]!).toLowerCase(),resolve(directory,'postgres').toLowerCase());assert.match(pid[0]!,/^[1-9][0-9]*$/);
  return{directory:resolve(directory),port,nativePid:Number(pid[0]),nativeDataPath:pid[1]!,database:data.db,version:data.version};
}
export async function stopOwnedBrowserCluster(stop:()=>Promise<void>,ownership:BrowserClusterOwnership,remove=false){
  assertOwnedDirectory(ownership.directory);
  const settingsPath=join(ownership.directory,'settings.json'),pgPath=join(ownership.directory,'postgres/PG_VERSION');
  const before={settings:digest(await readFile(settingsPath)),pgVersion:digest(await readFile(pgPath))};
  await stop();
  const require=createRequire(join(pilotProjectRoot,'package.json'));
  const {pg_ctl}=await import(pathToFileURL(require.resolve('@embedded-postgres/windows-x64')).href) as {pg_ctl:string};
  let status:number|undefined;
  try{await exec(pg_ctl,['-D',join(ownership.directory,'postgres'),'status'],{windowsHide:true,timeout:5000});status=0;}catch(error){if((error as {code?:unknown}).code===3)status=3;else throw error;}
  assert.equal(status,3,'native status must confirm stopped before removal');
  let pidExited=false;try{process.kill(ownership.nativePid,0);}catch(error){pidExited=(error as NodeJS.ErrnoException).code==='ESRCH';}
  assert.equal(pidExited,true,'owned native PID must have exited');await assertBrowserPortFree(ownership.port);
  assert.equal(digest(await readFile(settingsPath)),before.settings,'settings preserved across native shutdown');assert.equal(digest(await readFile(pgPath)),before.pgVersion,'PG_VERSION preserved across native shutdown');
  if(remove)await rm(ownership.directory,{recursive:true,force:false,maxRetries:2,retryDelay:200});
  return{...ownership,nativeStatus:status,pidExited,portFree:true,settingsPreserved:true,pgVersionPreserved:true,settingsSha256:before.settings,pgVersionSha256:before.pgVersion,removed:remove};
}
export async function removeStoppedBrowserFixture(directory:string){
  assertOwnedDirectory(directory);
  const require=createRequire(join(pilotProjectRoot,'package.json'));const {pg_ctl}=await import(pathToFileURL(require.resolve('@embedded-postgres/windows-x64')).href) as {pg_ctl:string};
  let stopped=false;try{await exec(pg_ctl,['-D',join(directory,'postgres'),'status'],{windowsHide:true,timeout:5000});}catch(error){stopped=(error as {code?:unknown}).code===3;}
  assert.equal(stopped,true,'do not remove an active or unconfirmed PostgreSQL fixture');await rm(directory,{recursive:true,force:false,maxRetries:2,retryDelay:200});
}
export async function captureBrowserSources(){
  const manifestPath=join(pilotProjectRoot,'test-results/account-onboarding/parent-final/review-snapshot/manifest.json');
  let bytes:Buffer;try{bytes=await readFile(manifestPath);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return{classification:'NO_PARENT_SOURCE_MANIFEST_AVAILABLE',files:[]};throw error;}
  const manifest=JSON.parse(bytes.toString('utf8')) as {files:{kind:string;path:string;sourcePath:string;sha256:string}[]};
  const files=[];for(const file of manifest.files){const info=await lstat(file.sourcePath);assert.equal(info.isSymbolicLink(),false);files.push({kind:file.kind,path:file.path,sha256:digest(await readFile(file.sourcePath)),frozenSha256:file.sha256});}
  return{classification:'ACTUAL_CURRENT_SOURCE_HASHES_PROVISIONAL_UNTIL_PARENT_STABLE_RERUN',manifestSha256:digest(bytes),files};
}
export async function browserAccountCounts(database:PilotDatabase){
  return (await database.adminPool.query(`SELECT (SELECT count(*)::int FROM edge_account_private.binding) bindings,(SELECT count(*)::int FROM edge_account_private.receipts) receipts,(SELECT count(*)::int FROM core_workforce.employees) employees,(SELECT count(*)::int FROM core_attendance.punches) punches`)).rows[0] as {bindings:number;receipts:number;employees:number;punches:number};
}
