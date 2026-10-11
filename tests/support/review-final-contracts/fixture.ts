import assert from 'node:assert/strict';
import {generateKeyPairSync,randomUUID,createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdir,mkdtemp,readFile,readdir,lstat,rm,access} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {join,resolve,dirname,basename} from 'node:path';
import {pathToFileURL} from 'node:url';
import net from 'node:net';
import type {AddressInfo} from 'node:net';
import {openPilotDatabase,pilotProjectRoot,securePilotFile} from '../../../src/runtime/pilot-database.js';
import {assertPrivatePath} from '../../../src/cloud/private-files.js';
import {ensureDevelopmentTls} from '../../../src/runtime/tls.js';
import {startHttpsProxy} from '../../../src/runtime/ingress.js';
import type {EdgeTrust} from '../../../src/cloud/contracts.js';
import {localHttps} from '../edge-account/https.js';

export const contractsPgPort=55603;
export const producerOrigin='https://localhost:4880';
export const fixtureManagementOrigin='https://localhost:4882';
export const setupPort=4884;
export const setupOrigin=`https://localhost:${setupPort}`;
export const signingKid=('Ab9_-'.repeat(26)).slice(0,128);
const core=join(pilotProjectRoot,'.runtime/onboarding/core');
const load=(path:string)=>import(pathToFileURL(join(core,path)).href);
const exec=promisify(execFile);
const require=createRequire(join(pilotProjectRoot,'package.json'));

export async function assertContractPortFree(port:number) {
  await new Promise<void>((accept,reject)=>{
    const server=net.createServer();server.once('error',reject);
    server.listen(port,'127.0.0.1',()=>server.close(error=>error?reject(error):accept()));
  });
}
export async function freshContractDirectory(suffix:string) {
  assert.match(suffix,/^[a-z]+$/);
  await mkdir(join(pilotProjectRoot,'.data'),{recursive:true});
  return mkdtemp(join(pilotProjectRoot,'.data',`edge-account-final-contracts-${suffix}-`));
}
export async function removeStoppedContractDirectory(directory:string) {
  const path=resolve(directory);
  assert.equal(dirname(path).toLowerCase(),resolve(pilotProjectRoot,'.data').toLowerCase());
  assert.match(basename(path),/^edge-account-final-contracts-[a-z]+-[A-Za-z0-9_-]+$/);
  assert.equal((await lstat(path)).isSymbolicLink(),false);
  await assertPrivatePath(path,{tree:true});
  const cluster=join(path,'postgres');
  let statusCode:number|null=null;
  if(await access(join(cluster,'PG_VERSION')).then(()=>true,()=>false)){
    const binary=await import(pathToFileURL(require.resolve('@embedded-postgres/windows-x64')).href);
    try{await exec(binary.pg_ctl,['-D',cluster,'status'],{windowsHide:true,timeout:5000});}
    catch(error){if((error as {code?:number}).code===3)statusCode=3;else throw new Error('CONTRACT_NATIVE_STATUS_UNCONFIRMED');}
    assert.equal(statusCode,3,'CONTRACT_OWNED_CLUSTER_MUST_BE_STOPPED');
  }
  await rm(path,{recursive:true,force:false,maxRetries:2,retryDelay:200});
  assert.equal(await access(path).then(()=>true,()=>false),false);
  await assertContractPortFree(contractsPgPort);
  return {ownedDirectoryRemoved:true,pgCtlStatus:statusCode,pgPortFree:true};
}

/** Actual restricted Core producer on new native PG17. No imported default fixture ports,
 * env-backed assets, real Auth account, .env, private cloud key, online API or compile. */
export async function openLargeCoreProducer() {
  await assertContractPortFree(contractsPgPort);await assertContractPortFree(4880);
  const directory=await freshContractDirectory('producer');
  let database:Awaited<ReturnType<typeof openPilotDatabase>>|undefined;
  let app:any,proxy:Awaited<ReturnType<typeof startHttpsProxy>>|undefined;
  try{
    database=await openPilotDatabase({dataDir:directory,port:contractsPgPort,databaseName:'chefos_edge_test_final_contracts_producer'});
    const admin=database.adminPool;
    const [{migrate},{Database},{hashPin},{createApp},{PrivateAssets},{FilesystemStore}]=await Promise.all([
      load('src/db/migrate.ts'),load('src/db/database.ts'),load('src/modules/operational-access/domain/pin.ts'),load('src/app.ts'),
      load('src/modules/files/application/private-assets.ts'),load('src/modules/files/infrastructure/filesystem-store.ts'),
    ]);
    const baseline=(await admin.query('SELECT name FROM core_migrations.applied ORDER BY name')).rows.map(row=>row.name);
    const baselineNames=(await readdir(join(pilotProjectRoot,'.runtime/core/database/migrations'))).filter(n=>n.endsWith('.sql')).sort();
    assert.deepEqual(baseline,baselineNames);
    const client=await admin.connect();
    try{
      await client.query("SELECT set_config('chefos.migration_role','chefos_edge_migrator',false)");
      await client.query(await readFile(join(core,'database/provision-migration-role.sql'),'utf8'));
    }finally{client.release();}
    await migrate(database.migrationPool);await migrate(database.migrationPool);
    const expected=[];
    for(const name of (await readdir(join(core,'database/migrations'))).filter(n=>n.endsWith('.sql')).sort())expected.push({name,checksum:createHash('sha256').update(await readFile(join(core,'database/migrations',name))).digest('hex')});
    const applied=(await database.migrationPool.query('SELECT name,checksum FROM core_migrations.applied ORDER BY name')).rows;
    assert.deepEqual(applied,expected);
    const db=new Database(database.runtimePool);await db.ready();
    const engine=(await admin.query('SHOW server_version')).rows[0].server_version;assert.match(engine,/^17\./);
    const ids={owner:randomUUID(),store:randomUUID(),role:randomUUID()};
    const identity={account:{id:ids.owner,email:'owner@final-contracts.fixture.invalid',emailVerified:true,displayName:'Proprietário FICTÍCIO'},session:{id:randomUUID(),expiresAt:new Date(Date.now()+3600_000).toISOString(),aal:'aal1',amr:['fixture-only'],authTime:new Date().toISOString()}};
    await admin.query('INSERT INTO core_identity.accounts(id,email,email_verified,display_name) VALUES($1,$2,true,$3)',[ids.owner,identity.account.email,identity.account.displayName]);
    await admin.query('INSERT INTO core_tenancy.stores(id,owner_account_id,name,company_name) VALUES($1,$2,$3,$4)',[ids.store,ids.owner,'Unidade FICTÍCIA','Empresa FICTÍCIA']);
    await admin.query("INSERT INTO core_workforce.roles(id,store_id,name,permissions,denied_permissions,revision) VALUES($1,$2,'Cargo FICTÍCIO','[\"employee.self\",\"timeclock.report\",\"pos.use\"]','[\"orders.create\"]',3)",[ids.role,ids.store]);
    const hash=await hashPin('482691');
    for(let g=1;g<=2;g++){
      const person=randomUUID(),employee=randomUUID();
      await admin.query('INSERT INTO core_workforce.people(id,store_id,display_name) VALUES($1,$2,$3)',[person,ids.store,'Pessoa FICTÍCIA '+g]);
      await admin.query("INSERT INTO core_workforce.employees(id,store_id,person_id,role_id,name,matricula,status,salary_type,employment_kind,hire_date,revision) VALUES($1,$2,$3,$4,$5,$6,'ACTIVE','mensal','CLT','2026-01-02',7)",[employee,ids.store,person,ids.role,'Funcionário FICTÍCIO '+g,'FIX-'+g]);
      await admin.query('INSERT INTO core_access_private.pins(employee_id,pin_hash,version) VALUES($1,$2,4)',[employee,hash]);
    }
    // Legal domain rows, not padded/forged snapshots or boundary-size fake Core exports.
    // This is the existing accepted 1000-role/1000-employee domain scenario.
    const name='界'.repeat(150);
    await admin.query(`INSERT INTO core_workforce.roles(id,store_id,name,permissions,denied_permissions,revision)
      SELECT gen_random_uuid(),$1,$2||g::text,'["employee.self","timeclock.report","pos.use"]','["orders.create"]',3 FROM generate_series(1,999) g`,[ids.store,name]);
    await admin.query(`WITH people AS (
      INSERT INTO core_workforce.people(id,store_id,display_name) SELECT gen_random_uuid(),$1,$2||g::text FROM generate_series(1,998) g RETURNING id,store_id,display_name
    ), employees AS (
      INSERT INTO core_workforce.employees(id,person_id,store_id,role_id,name,matricula,status,salary_type,employment_kind,hire_date,revision)
      SELECT gen_random_uuid(),id,store_id,$3,display_name,'LARGE-'||row_number() over(),'ACTIVE','mensal','CLT','2026-01-02',7 FROM people RETURNING id
    ) INSERT INTO core_access_private.pins(employee_id,pin_hash,version) SELECT id,$4,4 FROM employees`,[ids.store,name,ids.role,hash]);
    await database.migrationPool.query('INSERT INTO core_edge_bootstrap_private.allowed_stores(store_id,offline_seconds) VALUES($1,28800)',[ids.store]);
    const signer=generateKeyPairSync('ed25519'),jwk=signer.publicKey.export({format:'jwk'});
    const trust:EdgeTrust={issuer:producerOrigin,kid:signingKid,storeId:ids.store,signingPublicJwk:{kty:'OKP',crv:'Ed25519',x:jwk.x!}};
    const tls=await ensureDevelopmentTls(join(directory,'tls'));await securePilotFile(tls.keyFile);
    const assets=new PrivateAssets(new FilesystemStore(join(directory,'assets'))); // explicit local fixture authority, never inherited cloud/env assets
    const auth={async authenticate(authorization?:string){assert.equal(authorization,'Bearer final-contracts-owner','FICTITIOUS_AUTH_ONLY');return identity;}};
    app=createApp(auth,db,false,{assets,origins:{management:fixtureManagementOrigin,operational:'https://localhost:4883'},edgeBootstrap:{enabled:true,issuer:producerOrigin,kid:signingKid,signingKey:signer.privateKey,allowStoreIds:[ids.store]}});
    await app.listen({host:'127.0.0.1',port:0});
    proxy=await startHttpsProxy({upstream:`http://127.0.0.1:${(app.server.address() as AddressInfo).port}`,tls,port:4880,origins:[fixtureManagementOrigin]});
    let stopped=false;
    return {directory,database,trust,tls,ids,hash,engine,migrations:{baseline:baseline.length,feature:applied.length,checksumsMatch:true},
      async bootstrap(request:unknown){return localHttps(`${producerOrigin}/v1/stores/${ids.store}/edge/bootstrap`,tls.cert,{method:'POST',headers:{authorization:'Bearer final-contracts-owner',origin:fixtureManagementOrigin},body:{request}});},
      async stop(){
        if(stopped)return;
        await proxy?.stop();await app?.close();await database!.stop();
        const cleanup=await removeStoppedContractDirectory(directory);await assertContractPortFree(4880);stopped=true;
        return {...cleanup,httpsPortFree:true};
      },
    };
  }catch(error){
    await proxy?.stop();await app?.close();await database?.stop();await removeStoppedContractDirectory(directory);throw error;
  }
}
