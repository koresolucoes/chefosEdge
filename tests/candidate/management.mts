import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {createRequire} from 'node:module';
import {generateKeyPairSync,randomBytes,randomUUID} from 'node:crypto';
import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';

// This test creates and deletes disposable databases and uses fictional accounts.
const dbURL = new URL(process.env.TEST_DATABASE_URL ?? 'https://invalid');
if (dbURL.protocol !== 'postgresql:' || dbURL.hostname !== '127.0.0.1' ||
    dbURL.pathname !== '/integration' || !dbURL.port || dbURL.port === '5432') {
  throw new Error('Use o PostgreSQL descartável criado pelo runner desta prova.');
}
const [core, edge, portal] = process.argv.slice(2);
if (!core || !edge || !portal) throw new Error('Informe os checkouts Core, Edge e Portal.');
const load = (base:string,path:string)=>import(pathToFileURL(join(base,path)).href);
const portalRequire=createRequire(join(portal,'package.json'));
await import(pathToFileURL(portalRequire.resolve('@angular/compiler')).href);
const {EdgeBootstrapState}=await load(portal,'src/core/edge-bootstrap/edge-bootstrap-state.ts');
const {syncFixture}=await load(core,'tests/support/edge-sync-fixture.ts');
const {CompanyRepository}=await load(core,'src/modules/tenancy/repository/company-repository.ts');
const {WorkforceRepository}=await load(core,'src/modules/workforce/repository/workforce-repository.ts');
const {employeeInput}=await load(core,'src/modules/workforce/domain/contracts.ts');
const {hashPin}=await load(core,'src/modules/operational-access/domain/pin.ts');
const {Database}=await load(core,'src/db/database.ts');
const {CoreError}=await load(core,'src/errors.ts');
const {createApp}=await load(core,'src/app.ts');
const {reserveAccountDirectory}=await load(edge,'src/cloud/account.ts');
const {openAccountDatabase,importAccountBundle}=await load(edge,'src/cloud/database.ts');
const {createInitialPairing,createBoundCore}=await load(edge,'src/cloud/runtime.ts');
const {installSessionFence}=await load(edge,'src/runtime/session-fence.ts');
const {installAttendanceJournal}=await load(edge,'src/runtime/attendance-journal.ts');

const f=await syncFixture();
const issuer='https://localhost:4910';
const kid='edge-rebuild-lab';
const origin='https://localhost:4912';
const operational='https://localhost:4913';
const management=origin;
const pin='785216';
let cloud:any, local:any, db:any, directory:string|undefined;
try {
 const owner=randomUUID(), outsider=randomUUID();
 for(const id of [owner,outsider]){
   await f.admin.query('INSERT INTO core_identity.accounts(id,email,email_verified) VALUES($1,$2,true)',[id,id+'@edge-lab.invalid']);
 }
 const store=(await new CompanyRepository(f.runtime).create(owner,{name:'Unidade Edge Fictícia',company_name:'Laboratório',cnpj:'',phone:'',address:''})).id;
 const workforce=new WorkforceRepository(f.runtime,hashPin);
 const role=await workforce.role(owner,store,null,{name:'Ponto',permissions:['employee.self']});
 const employee=await workforce.save(owner,store,null,employeeInput.parse({name:'Pessoa Fictícia',role_id:role.id,matricula:'EDGE-TESTE',pin}),randomUUID());
 await f.admin.query('INSERT INTO core_edge_bootstrap_private.allowed_stores(store_id,enabled) VALUES($1,true)',[store]);
 const signer=generateKeyPairSync('ed25519');
 const publicKey=signer.publicKey.export({format:'jwk'});
 const auth={authenticate:async (header:string|undefined)=>{
   const id=header==='Bearer owner'?owner:header==='Bearer outsider'?outsider:null;
   if(!id)throw new CoreError(401,'AUTH_REQUIRED');
   const now=new Date();
   return {account:{id,email:id+'@edge-lab.invalid',emailVerified:true,displayName:null},
     session:{id,aal:'aal2',amr:['pwd','totp'],authTime:now.toISOString(),expiresAt:new Date(now.getTime()+300000).toISOString()}};
 }};
 cloud=createApp(auth,new Database(f.runtime),false,{origins:{management,operational},
   edgeBootstrap:{enabled:true,issuer,kid,signingKey:signer.privateKey,allowStoreIds:[store]}});
 const path='/v1/stores/'+store;
 await mkdir(join(edge,'.data'),{recursive:true});
 directory=await mkdtemp(join(edge,'.data/edge-account-rebuild-lab-'));
 const account=await reserveAccountDirectory({dataDir:directory,trust:{issuer,kid,storeId:store,
   signingPublicJwk:{kty:'OKP',crv:'Ed25519',x:publicKey.x}}});
 const request=await account.createRequest();
 const denied=await cloud.inject({method:'POST',url:path+'/edge/bootstrap',headers:{authorization:'Bearer outsider',origin},payload:{request}});
 assert.equal(denied.statusCode,403);
 let downloaded:Blob|undefined;
 const state=new EdgeBootstrapState({
  permissions:async (id:string)=>{
    const response=await cloud.inject({url:'/v1/stores/'+id+'/memberships',headers:{authorization:'Bearer owner',origin}});
    assert.equal(response.statusCode,200,'Gestão deve consultar permissões');
    return response.json();
  },
  bootstrap:async (id:string,data:unknown)=>{
    const response=await cloud.inject({method:'POST',url:'/v1/stores/'+id+'/edge/bootstrap',headers:{authorization:'Bearer owner',origin},payload:{request:data}});
    assert.equal(response.statusCode,200,'Core deve emitir o pacote para proprietário autorizado');
    return {response:response.json(),excludedEmployees:Number(response.headers['x-edge-bootstrap-excluded-employees'])};
  }
 }, (file:{blob:Blob})=>{downloaded=file.blob;});
 await state.selectUnit(store);
 assert.equal(state.allowed(),true);
 const requestText=JSON.stringify(request);
 await state.loadRequest({size:Buffer.byteLength(requestText),text:async()=>requestText});
 state.confirmed.set(true);
 assert.equal(state.canAuthorize(),true);
 await state.authorize();
 assert.ok(downloaded,'Gestão deve preparar o download do pacote cifrado');
 assert.equal(state.summary()?.employee_count,1);
 db=await openAccountDatabase({account,port:55581,databaseName:'chefos_edge_test_account_release'});
 assert.equal((await importAccountBundle(db,account,await downloaded.text())).store_id,store);
 await installSessionFence(db.adminPool);
 await installAttendanceJournal(db.adminPool);
 const pairing=await createInitialPairing(db,account,operational);
 assert.equal(pairing.operational_profile,'TIMECLOCK');
 local=await createBoundCore({account,database:db,origins:{management,operational},assetsDirectory:join(directory,'media')});
 const enrollment_secret=randomBytes(32).toString('base64url');
 const claim=await local.inject({method:'POST',url:'/v1/devices/claim',headers:{origin:operational},
  payload:{code:pairing.code.replaceAll('-',''),transport:'WEB',enrollment_secret,metadata:{}}});
 assert.equal(claim.statusCode,201,'terminal local deve consumir pareamento autorizado');
 const cookie=String(claim.headers['set-cookie']).split(';')[0];
 const login=await local.inject({method:'POST',url:'/v1/operational/login',headers:{origin:operational,cookie},
  payload:{employee_id:employee.id,pin}});
 assert.equal(login.statusCode,200,'PIN real da massa de teste preservado no terminal');
 state.dispose();
 console.log('MANAGEMENT_OWNER_EXPORT_IMPORT_PAIRING_LOGIN_OK');
} finally {
 await local?.close();
 await db?.stop();
 await cloud?.close();
 await f.close();
 if(directory)await rm(directory,{recursive:true,force:true});
}
