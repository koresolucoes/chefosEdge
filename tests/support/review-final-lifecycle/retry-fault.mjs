import { join } from 'node:path';
// Fault injection only; actual pools, PostgreSQL, CLI and TLS are unchanged.
import cp from 'node:child_process';
import {promisify} from 'node:util';
import {syncBuiltinESMExports} from 'node:module';
import pg from 'pg';
const kind=process.env.EDGE_FINAL_FAULT_KIND;
const limit=Number(process.env.EDGE_FINAL_FAULT_COUNT??'1');
if(!['pool','pgctl'].includes(kind)||![1,2].includes(limit))throw new Error('OWN_FAULT_REQUIRED');
let armed=false,injected=0,attempts=0;
const report=event=>process.stderr.write('[retry-fault] '+JSON.stringify({event,kind,attempts,injected})+'\n');
export function arm(){armed=true;report('armed');}
process.stdin.on('data',chunk=>{if(chunk.toString().trim()==='__arm_stop_fault__')arm();});
const end=pg.Pool.prototype.end;
pg.Pool.prototype.end=function(...args){
  const target=this.options.connectionString?new URL(this.options.connectionString):undefined;
  if(armed&&kind==='pool'&&target?.username==='chefos_edge_runtime'&&target.hostname==='127.0.0.1'&&target.port==='55602'){
    attempts++;report('poolEnd');if(injected<limit){injected++;report('injected');return Promise.reject(new Error('PILOT_POOL_SHUTDOWN_FAILED'));}
  }
  return end.apply(this,args);
};
const exec=cp.execFile;
cp.execFile=function(binary,args,...rest){
  if(armed&&kind==='pgctl'&&/pg_ctl(?:\.exe)?$/i.test(binary)&&args.includes('stop')){
    const own=process.env.EDGE_FINAL_OWN_DIRECTORY;
    if(!own||args[args.indexOf('-D')+1]!==join(own,'postgres'))throw new Error('OWN_PGCTL_TARGET_REQUIRED');
    attempts++;report('pgCtlStop');
    if(injected<limit){injected++;report('injected');const callback=rest.at(-1);queueMicrotask(()=>callback(Object.assign(new Error('PILOT_POSTGRES_SHUTDOWN_FAILED'),{code:1}),'',''));return undefined;}
  }
  return exec.call(this,binary,args,...rest);
};
cp.execFile[promisify.custom]=(...args)=>new Promise((accept,reject)=>cp.execFile(...args,(error,stdout,stderr)=>error?reject(error):accept({stdout,stderr})));
syncBuiltinESMExports();
