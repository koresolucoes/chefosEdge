import { tmpdir } from 'node:os';
import { loadNativePostgresBinaries } from '../src/runtime/pilot-database.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdir,mkdtemp,readFile,writeFile,rm,access} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {createConnection} from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';
import {fictionalIssuer} from './support/edge-account/envelopes.js';
const run=promisify(execFile),evidence=resolve('test-results/account-onboarding/fixes/final-authorized/lifecycle');
async function until(f:()=>boolean|Promise<boolean>,ms:number,code:string){const end=Date.now()+ms;while(!await f()){if(Date.now()>=end)throw new Error(code);await delay(25);}}
async function listening(port:number):Promise<boolean>{return new Promise(accept=>{const s=createConnection({host:'127.0.0.1',port});const done=(b:boolean)=>{s.destroy();accept(b);};s.setTimeout(250);s.once('connect',()=>done(true));s.once('error',()=>done(false));s.once('timeout',()=>done(false));});}
test('native CLI: readiness error remains original when cleanup fails twice; supervisor can still stop real resources',{timeout:150000},async t=>{
  const ports=[55602,4870,4871,4872,4873,4874];for(const p of ports)assert.equal(await listening(p),false);
  await mkdir(resolve('.data'),{recursive:true});const directory=await mkdtemp(resolve('.data/edge-account-final-lifecycle-status-')),cluster=join(directory,'postgres');
  const trustPath=join(evidence,'trust-status.json');await mkdir(evidence,{recursive:true});await writeFile(trustPath,JSON.stringify((await fictionalIssuer()).trust));
  const cli=process.env.EDGE_FINAL_CLI_VARIANT==='original'?join(evidence,'original-server.ts'):resolve(process.env.EDGE_FINAL_CLI_VARIANT==='built'?'dist/src/server.js':'src/server.ts');
  const binary=await loadNativePostgresBinaries();
  const child=spawn(process.execPath,['--experimental-test-module-mocks','--disable-warning=ExperimentalWarning','--import','tsx','--import','./tests/support/review-final-lifecycle/status-fault.mjs',cli,'--desktop','--data-dir='+directory,'--db-port=55602','--port-base=4870','--database=chefos_edge_test_account_final_status','--account-trust='+trustPath],{stdio:['pipe','pipe','pipe'],windowsHide:true,env:{...process.env,TEMP:tmpdir(),TMP:tmpdir(),TMPDIR:tmpdir(),EDGE_FINAL_FAULT_KIND:'pgctl',EDGE_FINAL_FAULT_COUNT:'2',EDGE_FINAL_OWN_DIRECTORY:directory}});
  let output='',errors='',exit:number|null|undefined,primary:unknown,fallback=true;
  child.stdout.on('data',chunk=>output+=chunk.toString());child.stderr.on('data',chunk=>errors+=chunk.toString());for(const s of [child.stdin,child.stdout,child.stderr])s.on('error',()=>{});child.once('exit',code=>{exit=code;});
  async function running(){try{await run(binary.pg_ctl,['-D',cluster,'status'],{timeout:5000,windowsHide:true});return true;}catch(e:any){if(e.code===3)return false;throw e;}}
  const facts:any={proof:'real PostgreSQL / actual account composition / injected readiness rejection and pgCtl stop fault only',variant:process.env.EDGE_FINAL_CLI_VARIANT??'actual'};
  try{
    await until(()=>errors.includes('EDGE_STATUS_TEST_FAILURE')||errors.includes('EDGE_ACCOUNT_SHUTDOWN_FAILED'),90000,'STATUS_FAILURE_NOT_REPORTED');
    // A cleanup exception must never replace the readiness failure.
    facts.reportedOriginal=errors.includes('EDGE_STATUS_TEST_FAILURE');facts.initialCodes=errors.match(/\b(?:EDGE_|PILOT_)[A-Z0-9_]+\b/g);
    assert.equal(facts.reportedOriginal,true,'Readiness error was replaced by a cleanup failure');
    assert.equal(output.includes('"status":"stopped"'),false);assert.equal(output.includes('"status":"ready"'),false);
    assert.equal(await running(),true);const settings=await readFile(join(directory,'settings.json')),version=await readFile(join(cluster,'PG_VERSION'));
    child.stdin.write('stop\n');await until(async()=>!await running(),10000,'STATUS_SUPERVISOR_RETRY_NOT_REACHED');
    await until(()=>exit!==undefined,5000,'STATUS_CHILD_NOT_EXITED');assert.equal(exit,1);
    assert.equal(output.includes('"status":"stopped"'),false,'No stopped-after-ready protocol without a successful ready message');
    facts.attempts=(errors.match(/"event":"pgCtlStop"/g)??[]).length;assert.equal(facts.attempts,3);
    assert.equal((await readFile(join(directory,'settings.json'))).equals(settings),true);assert.equal((await readFile(join(cluster,'PG_VERSION'))).equals(version),true);
    for(const p of ports)assert.equal(await listening(p),false);facts.settingsPreserved=true;facts.portsClosed=true;facts.pgStatusStopped=true;fallback=false;
  }catch(error){primary=error;throw error;}finally{
    facts.fallbackRequired=fallback;facts.failure=primary instanceof Error?primary.message:null;
    try{
      if(await access(join(cluster,'PG_VERSION')).then(()=>true,()=>false)&&await running()){
        const state=(await readFile(join(cluster,'postmaster.pid'),'utf8')).split(/\r?\n/);assert.equal(state[3],'55602');
        await run(binary.pg_ctl,['-D',cluster,'-m','fast','-w','-t','15','stop'],{timeout:20000,windowsHide:true});
      }
      assert.equal(await listening(55602),false);if(exit===undefined)child.kill();await until(()=>exit!==undefined,5000,'STATUS_RESCUE_EXIT_TIMEOUT');for(const s of [child.stdin,child.stdout,child.stderr])s.destroy();
      for(const p of ports)assert.equal(await listening(p),false);facts.cleanupConfirmed=true;await rm(directory,{recursive:true,force:true});await rm(trustPath,{force:true});
    }catch(cleanupError:any){facts.cleanupConfirmed=false;facts.cleanupError=cleanupError.code??cleanupError.message;if(!primary)throw cleanupError;}
    await writeFile(join(evidence,`cli-status-${process.env.EDGE_FINAL_PHASE??'result'}.json`),JSON.stringify(facts,null,2));t.diagnostic(JSON.stringify(facts));
  }
});
