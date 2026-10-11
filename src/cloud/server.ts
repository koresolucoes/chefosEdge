import {createServer} from 'node:https';
import {createServer as probe} from 'node:net';
import type {AddressInfo} from 'node:net';
import {join} from 'node:path';
import {mkdir,readFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {pilotProjectRoot,securePilotFile} from '../runtime/pilot-database.js';
import {ensureDevelopmentTls} from '../runtime/tls.js';
import {startHttpsProxy} from '../runtime/ingress.js';
import {startPortal,type PortalConfig} from '../portal/server.js';
import {installSessionFence} from '../runtime/session-fence.js';
import {installAttendanceJournal,backupAttendanceJournal} from '../runtime/attendance-journal.js';
import {reserveAccountDirectory,type AccountDirectoryOptions} from './account.js';
import {openAccountDatabase,readAccountStatus} from './database.js';
import {createBoundCore} from './runtime.js';
import {startSetupAssistant} from './assistant.js';
import {EdgeAccountError} from './contracts.js';
import {assertPrivatePath,secureAccountDirectory} from './private-files.js';

export interface AccountPorts {core:number;auth:number;management:number;operational:number;setup:number;}
export interface AccountServerOptions extends AccountDirectoryOptions {dbPort:number;databaseName:string;ports?:AccountPorts;}
async function free(port:number):Promise<void>{
  const server=probe();await new Promise<void>((accept,reject)=>{server.once('error',()=>reject(new EdgeAccountError('EDGE_PORT_OCCUPIED',409)));server.listen(port,'127.0.0.1',()=>server.close(e=>e?reject(e):accept()));});
}
/** Standalone, opt-in linked runtime. Never calls seedPilot or changes baseline startup/lifecycle. */
export async function startAccountServer(options:AccountServerOptions){
  if(process.versions.node.split('.')[0]!=='24')throw new EdgeAccountError('EDGE_NODE_24_REQUIRED');
  const ports=options.ports??{core:4790,auth:4791,management:4792,operational:4793,setup:4794};
  if(Object.keys(ports).length!==5||Object.values(ports).some(p=>!Number.isInteger(p)||p<1024||p>65535)||new Set([...Object.values(ports),options.dbPort]).size!==6)throw new EdgeAccountError('EDGE_DISTINCT_LOCAL_PORTS_REQUIRED');
  await Promise.all([...Object.values(ports),options.dbPort].map(free));
  const account=await reserveAccountDirectory(options),root=join(pilotProjectRoot,'.runtime/portal');
  await readFile(join(root,'manifest.json'),'utf8');
  const config:PortalConfig={coreUrl:`https://localhost:${ports.core}`,authUrl:`https://localhost:${ports.auth}`,managementUrl:`https://localhost:${ports.management}`,operationalUrl:`https://localhost:${ports.operational}`};
  const cleanups:(()=>Promise<void>)[]=[];
  async function cleanup(){
    const failures:unknown[]=[];
    for(const stop of [...cleanups].reverse()){
      try{await stop();cleanups.splice(cleanups.indexOf(stop),1);}
      catch(e){failures.push(e);}
    }
    if(failures.length)throw new EdgeAccountError('EDGE_ACCOUNT_SHUTDOWN_FAILED',503);
  }
  try{
    const database=await openAccountDatabase({account,port:options.dbPort,databaseName:options.databaseName});cleanups.push(()=>database.stop());
    await readAccountStatus(database,account);
    await installSessionFence(database.adminPool);await installAttendanceJournal(database.adminPool);
    await assertPrivatePath(account.dataDir,{tree:true});
    const tlsDir=join(account.dataDir,'tls');
    await mkdir(tlsDir,{recursive:true,mode:0o700});await secureAccountDirectory(tlsDir);
    const tls=await ensureDevelopmentTls(tlsDir);await securePilotFile(tls.keyFile);
    await assertPrivatePath(account.dataDir,{tree:true});
    const app=await createBoundCore({database,account,origins:{management:config.managementUrl,operational:config.operationalUrl},assetsDirectory:join(account.dataDir,'media')});cleanups.push(()=>app.close());
    await app.listen({host:'127.0.0.1',port:0});
    const proxy=await startHttpsProxy({upstream:`http://127.0.0.1:${(app.server.address() as AddressInfo).port}`,tls,port:ports.core,origins:[config.managementUrl,config.operationalUrl]});cleanups.push(()=>proxy.stop());
    const auth=createServer({...tls,minVersion:'TLSv1.2'},(request,response)=>{const live=request.url==='/health/live';response.writeHead(live?200:403,{'content-type':'application/json','cache-control':'no-store'});response.end(JSON.stringify(live?{status:'ok',management:'disabled'}:{error:{code:'EDGE_MANAGEMENT_DISABLED'}}));});
    await new Promise<void>((accept,reject)=>{auth.once('error',reject);auth.listen(ports.auth,'127.0.0.1',accept);});cleanups.push(()=>new Promise<void>((accept,reject)=>{auth.close(e=>e?reject(e):accept());auth.closeAllConnections();}));
    for(const name of ['management','operational'] as const){const portal=await startPortal({root,host:'127.0.0.1',port:ports[name],config,tls});cleanups.push(()=>portal.stop());}
    const setup=await startSetupAssistant({database,account,tls,port:ports.setup,operationalOrigin:config.operationalUrl});cleanups.push(()=>setup.stop());
    let stopping:Promise<void>|undefined,closing=false;
    return{account,database,config,setupUrl:setup.url,dataDir:account.dataDir,
      status:()=>readAccountStatus(database,account),
      async backupAttendance(){
        if(closing)throw new EdgeAccountError('EDGE_ACCOUNT_CLOSING');
        await assertPrivatePath(account.dataDir,{tree:true});
        const directory=join(account.dataDir,'backups');
        await mkdir(directory,{recursive:true,mode:0o700});await secureAccountDirectory(directory);
        const path=join(directory,`attendance-${Date.now()}-${randomUUID()}.json`);
        return{path,receipt:await backupAttendanceJournal(database.adminPool,path)};
      },
      stop:()=>{closing=true;return stopping??=cleanup().catch(error=>{stopping=undefined;throw error;});},
    };
  }catch(e){try{await cleanup();}catch{await cleanup();}throw e;}
}
