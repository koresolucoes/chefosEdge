import {before,after,test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {fictionalIssuer,fictionalSnapshot,sealFixture} from './support/edge-account/envelopes.js';
import {reserveAccountDirectory,type AccountDirectory} from '../src/cloud/account.js';
import {openAccountDatabase,importAccountBundle,type AccountDatabase} from '../src/cloud/database.js';
import {removeStoppedEdgeFixture} from './support/account-onboarding/cleanup.js';
let account:AccountDirectory,database:AccountDatabase,directory:string;
let issuer:Awaited<ReturnType<typeof fictionalIssuer>>,request:any,snapshot:any;
before(async()=>{
  await mkdir(resolve('.data'),{recursive:true});directory=await mkdtemp(resolve('.data/edge-account-integrated-security-'));
  issuer=await fictionalIssuer();account=await reserveAccountDirectory({dataDir:directory,trust:issuer.trust});
  database=await openAccountDatabase({account,port:55492,databaseName:'chefos_edge_test_account_integrated_security'});
  request=await account.createRequest();snapshot=(await fictionalSnapshot(request,issuer.trust.storeId)).snapshot;
});
after(async()=>{await database?.stop();if(database)await removeStoppedEdgeFixture(directory);else if(directory)await rm(directory,{recursive:true,force:true});});
async function effects(){return (await database.adminPool.query(`SELECT
 (SELECT count(*)::int FROM edge_account_private.receipts) receipts,
 (SELECT count(*)::int FROM edge_account_private.binding) bindings,
 (SELECT count(*)::int FROM core_tenancy.stores) stores,
 (SELECT count(*)::int FROM core_workforce.employees) employees,
 (SELECT count(*)::int FROM core_attendance.punches) punches`)).rows[0];}
test('exact duplicate matricula is rejected before any PostgreSQL effect',async()=>{
  const before=await effects(),changed=structuredClone(snapshot);
  changed.employees[0].matricula='REV-A';
  changed.employees.push({...structuredClone(changed.employees[0]),id:randomUUID(),person_id:randomUUID()});
  const bundle=await sealFixture(issuer,request,changed);
  await assert.rejects(()=>importAccountBundle(database,account,bundle),{code:'EDGE_DUPLICATE_REFERENCE'});
  assert.deepEqual(await effects(),before);
});
for(const target of ['employee UUID','person UUID','role name'] as const)test(`case-insensitive ${target} uniqueness remains unchanged without PostgreSQL effects`,async()=>{
  const before=await effects(),changed=structuredClone(snapshot);
  if(target==='role name')changed.roles.push({...structuredClone(changed.roles[0]),id:randomUUID(),name:changed.roles[0].name.toUpperCase()});
  else{
    const key=target==='employee UUID'?'id':'person_id';
    changed.employees[0][key]='abcdef12-1234-4abc-8def-123456789abc';
    const other={...structuredClone(changed.employees[0]),id:randomUUID(),person_id:randomUUID(),matricula:'OTHER'};
    other[key]=changed.employees[0][key].toUpperCase();changed.employees.push(other);
  }
  const bundle=await sealFixture(issuer,request,changed);
  await assert.rejects(()=>importAccountBundle(database,account,bundle),{code:'EDGE_DUPLICATE_REFERENCE'});assert.deepEqual(await effects(),before);
});
test('signed UUID subject different from snapshot owner is rejected before any PostgreSQL effect',async()=>{
  const before=await effects();const bundle=await sealFixture(issuer,request,snapshot,{claims:{sub:randomUUID()}});
  await assert.rejects(()=>importAccountBundle(database,account,bundle),{code:'EDGE_SCOPE_MISMATCH'});
  assert.deepEqual(await effects(),before);
});
for(const entry of [
  {name:'missing JWT type',overrides:{header:{typ:undefined}},code:'EDGE_HEADER_INVALID'},
  {name:'wrong JWT type',overrides:{header:{typ:'JOSE'}},code:'EDGE_HEADER_INVALID'},
  {name:'extra protected header',overrides:{header:{jku:'https://attacker.invalid/keys'}},code:'EDGE_HEADER_INVALID'},
  {name:'missing subject',overrides:{claims:{sub:undefined}},code:'EDGE_CLAIMS_INVALID'},
  {name:'non UUID subject',overrides:{claims:{sub:'owner'}},code:'EDGE_CLAIMS_INVALID'},
  {name:'extra claims',overrides:{claims:{admin:true}},code:'EDGE_CLAIMS_INVALID'},
])test(`${entry.name} is rejected without binding, receipt, employee or punch`,async()=>{
  const before=await effects();const bundle=await sealFixture(issuer,request,snapshot,entry.overrides);
  await assert.rejects(()=>importAccountBundle(database,account,bundle),{code:entry.code});assert.deepEqual(await effects(),before);
});
for(const target of ['store','role','employee','owner'] as const)test(`${target} tenant mismatch cannot create PostgreSQL effects`,async()=>{
  const before=await effects(),changed=structuredClone(snapshot);
  if(target==='store')changed.store.id=randomUUID();
  if(target==='owner')changed.store.owner_account_id=randomUUID();
  if(target==='role')changed.roles[0].store_id=randomUUID();
  if(target==='employee')changed.employees[0].store_id=randomUUID();
  const bundle=await sealFixture(issuer,request,changed);
  await assert.rejects(()=>importAccountBundle(database,account,bundle),{code:target==='role'||target==='employee'?'EDGE_REFERENCE_INVALID':'EDGE_SCOPE_MISMATCH'});assert.deepEqual(await effects(),before);
});
