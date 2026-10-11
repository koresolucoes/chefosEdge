import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {openCloudFixture,type CloudFixture} from './support/account-onboarding/cloud-fixture.js';
import {removeStoppedEdgeFixture} from './support/account-onboarding/cleanup.js';
import {reserveAccountDirectory} from '../src/cloud/account.js';
import {openAccountDatabase,importAccountBundle,type AccountDatabase} from '../src/cloud/database.js';

/** Real Core PG/export + Edge PG/import. Only Auth and personnel are fictitious. */
test('real Core case-sensitive matriculas REV-A and rev-a export and import unchanged',{timeout:120_000},async()=>{
  const reports=resolve('test-results/account-onboarding/fixes/integration');await mkdir(reports,{recursive:true});
  await mkdir(resolve('.data'),{recursive:true});const directory=await mkdtemp(resolve('.data/edge-account-integrated-matricula-'));
  let cloud:CloudFixture|undefined,database:AccountDatabase|undefined;
  const evidence:any={classification:'FICTITIOUS_AUTH_REAL_CORE_EDGE_PG_HTTPS_NOT_TESTE_MATRIZ',completed:false,cleanup:{core:false,edge:false},coreOrEdgeApiInterceptions:0};
  try{
    cloud=await openCloudFixture();
    await cloud.fixture.admin.query('UPDATE core_workforce.employees SET matricula=$1 WHERE id=$2',['REV-A',cloud.ids.employee]);
    await cloud.fixture.admin.query('UPDATE core_workforce.employees SET matricula=$1 WHERE id=$2',['rev-a',cloud.ids.employee2]);
    const coreRows=(await cloud.fixture.admin.query('SELECT id,person_id,store_id,role_id,matricula FROM core_workforce.employees WHERE id=ANY($1::uuid[]) ORDER BY matricula',[ [cloud.ids.employee,cloud.ids.employee2] ])).rows;
    assert.deepEqual(coreRows.map((r:{matricula:string})=>r.matricula),['REV-A','rev-a']);
    // The baseline constraint rejects exact duplicates; no lower() is involved.
    await assert.rejects(()=>cloud!.fixture.admin.query('UPDATE core_workforce.employees SET matricula=$1 WHERE id=$2',['REV-A',cloud!.ids.employee2]),(error:any)=>error.code==='23505');
    assert.deepEqual((await cloud.fixture.admin.query('SELECT matricula FROM core_workforce.employees WHERE id=ANY($1::uuid[]) ORDER BY matricula',[[cloud.ids.employee,cloud.ids.employee2]])).rows.map((r:{matricula:string})=>r.matricula),['REV-A','rev-a']);
    const account=await reserveAccountDirectory({dataDir:directory,trust:cloud.trust});
    const request=await account.createRequest(),response=await cloud.bootstrap(request);
    assert.equal(response.status,200,'the real Core permits both matriculas');
    const bundle=response.json().bundle;
    const persisted=(await cloud.fixture.admin.query('SELECT bundle FROM core_edge_bootstrap_private.receipts WHERE request_id=$1',[request.request_id])).rows;
    assert.equal(persisted.length,1);assert.equal(persisted[0].bundle===bundle,true,'actual Core ciphertext is persisted');
    const verified=await account.verifyBundle(bundle);
    assert.deepEqual(verified.snapshot.employees.map(e=>e.matricula).sort(),['REV-A','rev-a']);
    database=await openAccountDatabase({account,port:55492,databaseName:'chefos_edge_test_account_integrated_matricula'});
    const imported=await importAccountBundle(database,account,bundle);assert.equal(imported.mode,'bound');
    const edgeRows=(await database.adminPool.query('SELECT id,person_id,store_id,role_id,matricula FROM core_workforce.employees ORDER BY matricula')).rows;
    assert.deepEqual(edgeRows,coreRows,'employee/person/store/role IDs and exact matriculas are preserved');
    const pins=(await database.adminPool.query('SELECT pin_hash,version FROM core_access_private.pins')).rows;
    assert.equal(pins.length,2);assert.equal(pins.every(p=>p.pin_hash===cloud!.fixture.hash&&p.version===4),true);
    const scoped=async(accountId:string)=>{
      const c=await database!.runtimePool.connect();try{
        await c.query('BEGIN');await c.query("SELECT set_config('chefos.account_id',$1,true)",[accountId]);
        return (await c.query("SELECT jsonb_array_length(core_workforce.directory($1)->'employees')::int n",[cloud!.ids.store])).rows[0].n;
      }finally{await c.query('ROLLBACK');c.release();}
    };
    assert.equal(await scoped(cloud.ids.owner!),2);
    await assert.rejects(()=>scoped(randomUUID()),(error:any)=>error.code==='P0001'&&error.message==='ACCESS_DENIED');
    await assert.rejects(()=>database!.runtimePool.query('SELECT id FROM core_workforce.employees'),(error:any)=>error.code==='42501');
    const rls=(await database.adminPool.query("SELECT relrowsecurity,relforcerowsecurity FROM pg_class WHERE oid='core_workforce.employees'::regclass")).rows[0];
    assert.deepEqual(rls,{relrowsecurity:true,relforcerowsecurity:true});
    const role=(await database.runtimePool.query("SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=session_user")).rows[0];
    assert.deepEqual(role,{rolsuper:false,rolbypassrls:false});
    const effects=(await database.adminPool.query('SELECT (SELECT count(*)::int FROM edge_account_private.receipts) receipts,(SELECT count(*)::int FROM core_attendance.punches) punches')).rows[0];
    assert.deepEqual(effects,{receipts:1,punches:0});
    Object.assign(evidence,{completed:true,coreExport:true,persistedCoreCiphertext:true,edgeImport:true,matriculas:['REV-A','rev-a'],identifiersPreserved:true,verifiersPreserved:true,coreExactDuplicateRejected:true,runtimeRls:{ownerCount:2,foreignAccessDenied:true,directTableReadDenied:true,enabled:true,forced:true,superuser:false,bypassRls:false},effects});
  }finally{
    try{if(cloud){await cloud.stop();evidence.cleanup.core=true;}}
    finally{try{if(database){await database.stop();await removeStoppedEdgeFixture(directory);}else await rm(directory,{recursive:true,force:true});evidence.cleanup.edge=true;}
    finally{await writeFile(join(reports,'matricula-evidence.json'),JSON.stringify(evidence,null,2));}}
  }
});
