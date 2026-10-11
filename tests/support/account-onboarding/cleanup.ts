import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {join} from 'node:path';
import {rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
import {pilotProjectRoot} from '../../../src/runtime/pilot-database.js';

export async function removeStoppedEdgeFixture(directory:string){
  assert.equal(directory.startsWith(join(pilotProjectRoot,'.data','edge-account-integrated-')),true,'cleanup belongs only to this integration');
  const require=createRequire(join(pilotProjectRoot,'package.json'));
  const {pg_ctl}=await import(pathToFileURL(require.resolve('@embedded-postgres/windows-x64')).href);
  let stopped=false;
  try{await promisify(execFile)(pg_ctl,['-D',join(directory,'postgres'),'status'],{windowsHide:true,timeout:5000});}
  catch(error){stopped=(error as {code?:number}).code===3;}
  assert.equal(stopped,true,'native PostgreSQL status must confirm stopped before removal');
  await rm(directory,{recursive:true,force:false,maxRetries:2,retryDelay:200});
}
