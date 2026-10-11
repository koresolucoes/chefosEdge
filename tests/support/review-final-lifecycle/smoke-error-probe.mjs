// LOGIC-ONLY PILOT DOUBLE. Actual Node HTTPS/CLI composition error boundary;
// this is not evidence of a PostgreSQL stop failure.
import {mock} from 'node:test';
import {pathToFileURL} from 'node:url';
import {resolve,join} from 'node:path';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {createServer} from 'node:https';
import {setTimeout as delay} from 'node:timers/promises';
import {ensureDevelopmentTls} from '../../../src/runtime/tls.ts';
import {secureAccountDirectory} from '../../../src/cloud/private-files.ts';
import {securePilotFile} from '../../../src/runtime/pilot-database.ts';
await mkdir(resolve('.data'),{recursive:true});
const directory=await mkdtemp(resolve('.data/edge-account-final-lifecycle-smoke-'));
await secureAccountDirectory(directory);
const tls=await ensureDevelopmentTls(join(directory,'tls'));
await securePilotFile(tls.keyFile);
const service=createServer(tls,(_request,response)=>{response.writeHead(503,{'content-type':'application/json'});response.end('{"status":"not-ready"}');});
await new Promise((accept,reject)=>{service.once('error',reject);service.listen(4870,'127.0.0.1',accept);});
let stopCalls=0,closed=false;
const errorCodes=[];
const write=process.stderr.write.bind(process.stderr);
process.stderr.write=function(text,...rest){if(typeof text==='string'&&/^(?:EDGE_|PILOT_)[A-Z0-9_]+\n$/.test(text))errorCodes.push(text.trim());return write(text,...rest);};
const url=pathToFileURL(resolve(process.env.EDGE_FINAL_CLI_VARIANT==='built'?'dist/src/runtime/pilot-server.js':'src/runtime/pilot-server.ts')).href;
mock.module(url,{namedExports:{startPilotServer:async()=>({config:{coreUrl:'https://localhost:4870',operationalUrl:'https://localhost:4870'},manifest:{classification:'LOGIC_ONLY_PILOT_DOUBLE'},dataDir:directory,attendanceBackfilled:0,stop:async()=>{
  stopCalls++;if(stopCalls<=2)throw new Error(stopCalls===1?'PILOT_FIRST_SHUTDOWN_FAILURE':'PILOT_SECOND_SHUTDOWN_FAILURE');
  await new Promise((accept,reject)=>service.close(error=>error?reject(error):accept()));closed=true;
}})}});
try{
  const {runPilotCli}=await import(pathToFileURL(resolve(process.env.EDGE_FINAL_CLI_VARIANT==='built'?'dist/src/server.js':'src/server.ts')).href);
  await runPilotCli(['--smoke']);
  const originalRetained=errorCodes.includes('EDGE_SMOKE_FAILED'),firstCleanupRetained=errorCodes.includes('PILOT_FIRST_SHUTDOWN_FAILURE'),secondReplacedFirst=errorCodes.includes('PILOT_SECOND_SHUTDOWN_FAILURE');
  process.emit('SIGTERM');const end=Date.now()+3000;while(!closed&&Date.now()<end)await delay(10);
  console.log(JSON.stringify({proof:'logic-only pilot double; real Node HTTPS requests; no PostgreSQL started',originalRetained,firstCleanupRetained,secondReplacedFirst,stopCalls,closed}));
}finally{if(!closed)await new Promise(accept=>{service.close(accept);service.closeAllConnections();});await rm(directory,{recursive:true,force:true});}
