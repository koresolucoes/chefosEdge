import { tmpdir } from 'node:os';
import { loadNativePostgresBinaries } from '../src/runtime/pilot-database.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createConnection } from 'node:net';
import https from 'node:https';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import {fictionalIssuer} from './support/edge-account/envelopes.js';
const run=promisify(execFile),root=resolve('.'),evidence=resolve('test-results/account-onboarding/fixes/final-authorized/lifecycle');
async function listening(port:number):Promise<boolean>{return new Promise(accept=>{const s=createConnection({host:'127.0.0.1',port});const done=(x:boolean)=>{s.destroy();accept(x);};s.setTimeout(250);s.once('connect',()=>done(true));s.once('error',()=>done(false));s.once('timeout',()=>done(false));});}
async function until(check:()=>boolean|Promise<boolean>,timeout:number,code:string){const end=Date.now()+timeout;while(!await check()){if(Date.now()>=end)throw new Error(code);await delay(25);}}
function alive(pid:number){try{process.kill(pid,0);return true;}catch(e:any){if(e.code==='ESRCH')return false;throw e;}}
for(const kind of ['pool','pgctl'] as const)for(const count of [1,2]){
  test(`native CLI ${kind} failure x${count}: bounded retry, explicit retry and stopped only after confirmation`,{timeout:150_000},async t=>{
    const ports=[55602,4860,4861,4862,4863,4864];
    for(const port of ports)assert.equal(await listening(port),false,'Reserved worker port already in use: '+port);
    await mkdir(resolve('.data'),{recursive:true});
    const directory=await mkdtemp(resolve('.data/edge-account-final-lifecycle-retry-'));
    const cluster=join(directory,'postgres');
    const trustPath=join(evidence,`trust-${kind}-${count}.json`);
    await mkdir(evidence,{recursive:true});
    await writeFile(trustPath,JSON.stringify((await fictionalIssuer()).trust));
    const binary=await loadNativePostgresBinaries();
    const child=spawn(process.execPath,['--import','tsx','--import','./tests/support/review-final-lifecycle/retry-fault.mjs',resolve(process.env.EDGE_FINAL_CLI_VARIANT==='built'?'dist/src/server.js':'src/server.ts'),'--desktop','--data-dir='+directory,'--db-port=55602','--port-base=4860','--database=chefos_edge_test_account_final_lifecycle','--account-trust='+trustPath],{
      cwd:root,stdio:['pipe','pipe','pipe'],windowsHide:true,env:{...process.env,TEMP:tmpdir(),TMP:tmpdir(),TMPDIR:tmpdir(),EDGE_FINAL_OWN_DIRECTORY:directory,EDGE_FINAL_FAULT_KIND:kind,EDGE_FINAL_FAULT_COUNT:String(count)},
    });
    let output='',errors='',exit:{code:number|null;signal:NodeJS.Signals|null}|undefined;
    child.stdout.on('data',chunk=>output+=chunk.toString());child.stderr.on('data',chunk=>errors+=chunk.toString());
    for(const stream of [child.stdin,child.stdout,child.stderr])stream.on('error',()=>{});
    child.once('exit',(code,signal)=>{exit={code,signal};});
    let pid=0,primary:unknown,needsFallback=true;
    const facts:any={kind,count,entrypoint:process.env.EDGE_FINAL_CLI_VARIANT==='built'?'dist/src/server.js':'src/server.ts',proof:'native PostgreSQL17 / Node24 / actual CLI / private loopback TLS',sourceMocked:false};
    async function running(){try{await run(binary.pg_ctl,['-D',cluster,'status'],{timeout:5000,windowsHide:true});return true;}catch(e:any){if(e.code===3)return false;throw e;}}
    try{
      await until(()=>{assert.ok(!exit,'CLI exited before ready');return output.includes('"status":"ready"');},90_000,'FINAL_CLI_READY_TIMEOUT');
      pid=Number((await readFile(join(cluster,'postmaster.pid'),'utf8')).split(/\r?\n/)[0]);assert.ok(pid>0);
      const settingsBefore=await readFile(join(directory,'settings.json')),versionBefore=await readFile(join(cluster,'PG_VERSION'));
      const settings=JSON.parse(settingsBefore.toString());const target=new URL(settings.connectionStrings.runtime);
      assert.equal(target.hostname,'127.0.0.1');assert.equal(target.port,'55602');assert.equal(target.pathname,'/chefos_edge_test_account_final_lifecycle');assert.equal(target.search,'');assert.equal(target.hash,'');
      const pool=new pg.Pool({connectionString:target.href,connectionTimeoutMillis:3000,query_timeout:3000});pool.on('error',()=>{});
      try{assert.equal((await pool.query('SELECT 1 AS value')).rows[0].value,1);facts.sqlReady=true;}finally{await pool.end();}
      const ca=await readFile(join(directory,'tls/cert.pem'));
      assert.equal(await new Promise<number|undefined>((accept,reject)=>{const request=https.get({hostname:'localhost',port:4861,path:'/health/live',ca,timeout:3000},response=>{response.resume();response.once('end',()=>accept(response.statusCode));response.once('error',reject);});request.once('error',reject);request.once('timeout',()=>request.destroy(new Error('FINAL_HEALTH_TIMEOUT')));}),200);facts.tlsHealth=true;
      child.stdin.write('__arm_stop_fault__\n');await until(()=>errors.includes('"event":"armed"'),3000,'FINAL_FAULT_NOT_ARMED');
      child.stdin.write('stop\n');
      if(count===2){
        await until(()=>errors.includes('EDGE_ACCOUNT_SHUTDOWN_FAILED'),10_000,'FINAL_FIRST_FAILURE_NOT_REPORTED');
        facts.runningAfterFailure=await running();facts.pidAliveAfterFailure=alive(pid);facts.stoppedBeforeRetry=output.includes('"status":"stopped"');
        assert.equal(facts.runningAfterFailure,true);assert.equal(facts.pidAliveAfterFailure,true);assert.equal(facts.stoppedBeforeRetry,false);
        child.stdin.write('stop\n');
      }
      await until(()=>output.includes('"status":"stopped"'),10_000,'FINAL_CLI_RETRY_NOT_REACHED');
      facts.stoppedSeen=true;facts.pgStatusStopped=!(await running());facts.ownPidExited=!alive(pid);
      facts.portsClosed=(await Promise.all(ports.map(listening))).every(value=>!value);
      facts.settingsPreserved=(await readFile(join(directory,'settings.json'))).equals(settingsBefore);
      facts.clusterMarkerPreserved=(await readFile(join(cluster,'PG_VERSION'))).equals(versionBefore);
      facts.attempts=(errors.match(/"event":"(?:poolEnd|pgCtlStop)"/g)??[]).length;
      facts.injections=(errors.match(/"event":"injected"/g)??[]).length;
      assert.equal(facts.attempts,count+1,'Retry must reach the actual failed native resource');assert.equal(facts.injections,count);
      assert.equal(facts.pgStatusStopped,true);assert.equal(facts.ownPidExited,true);assert.equal(facts.portsClosed,true);assert.equal(facts.settingsPreserved,true);assert.equal(facts.clusterMarkerPreserved,true);
      await until(()=>Boolean(exit),5000,'FINAL_CLI_EXIT_TIMEOUT');assert.equal(exit!.code,count===1?0:1,'Report durable failure even if a later explicit retry succeeds');assert.equal(exit!.signal,null);
      assert.deepEqual(output.trim().split(/\r?\n/).map(line=>JSON.parse(line).status),['ready','stopped']);
      assert.ok(!output.includes('postgresql://')&&!errors.includes('postgresql://'));needsFallback=false;
    }catch(error){primary=error;throw error;}
    finally{
      facts.fallbackRequired=needsFallback;
      facts.failure=primary instanceof Error?primary.message:null;
      try{
        // Test rescue is never acceptance evidence. Only the exact owned cluster.
        if(await access(join(cluster,'PG_VERSION')).then(()=>true,()=>false)&&await running()){
          const state=(await readFile(join(cluster,'postmaster.pid'),'utf8')).split(/\r?\n/);assert.equal(state[3],'55602');
          await run(binary.pg_ctl,['-D',cluster,'-m','fast','-w','-t','15','stop'],{timeout:20000,windowsHide:true});
        }
        assert.equal(await listening(55602),false);if(pid)assert.equal(alive(pid),false);
        if(!exit)child.kill();await until(()=>Boolean(exit),5000,'FINAL_RESCUE_NODE_EXIT_TIMEOUT');
        for(const stream of [child.stdin,child.stdout,child.stderr])stream.destroy();
        for(const port of ports)assert.equal(await listening(port),false);
        facts.cleanupConfirmed=true;await rm(directory,{recursive:true,force:true});await rm(trustPath,{force:true});
      }catch(cleanupError:any){facts.cleanupConfirmed=false;facts.cleanupError=cleanupError.code??cleanupError.message;if(!primary)throw cleanupError;}
      await writeFile(join(evidence,`cli-${kind}-${count}-${process.env.EDGE_FINAL_PHASE??'result'}.json`),JSON.stringify(facts,null,2)+'\n');
      t.diagnostic(JSON.stringify(facts));
    }
  });
}
