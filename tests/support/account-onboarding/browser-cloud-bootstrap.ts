import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, readdir, rm, access } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import net from 'node:net';
import pg from 'pg';
import assert from 'node:assert/strict';

import {pilotProjectRoot,openPilotDatabase} from '../../../src/runtime/pilot-database.js';
import {captureBrowserCluster,stopOwnedBrowserCluster} from './browser-isolation.js';
const edgeRoot=pilotProjectRoot,coreRoot=join(edgeRoot,'.runtime/onboarding/core');
const load=(path:string):Promise<any>=>import(pathToFileURL(join(coreRoot,path)).href);
const [{migrate},{Database},{hashPin},{CoreError}]=await Promise.all([load('src/db/migrate.ts'),load('src/db/database.ts'),load('src/modules/operational-access/domain/pin.ts'),load('src/errors.ts')]);
const exec = promisify(execFile);
export const ids = Object.fromEntries(['owner','third','store','otherStore','thirdStore','role','archivedRole','employee','employee2','missingPin','suspended','archived','person','person2','person3','person4','person5'].map(k => [k,randomUUID()])) as Record<string,string>;

/** FIXTURE ONLY: no cloud token, real login, account data or online API. */
export const fixtureAuth = {
  async authenticate(authorization:string|undefined) {
    const actor = authorization === 'Bearer fixture-owner' ? 'owner' : authorization === 'Bearer fixture-third' ? 'third' : null;
    if (!actor) throw new CoreError(401,'AUTH_REQUIRED');
    return fixtureIdentity(actor);
  },
};
export function fixtureIdentity(actor:'owner'|'third') {
  return {account:{id:ids[actor]!,email:actor+'@edge-bootstrap.fixture.invalid',emailVerified:true,displayName:'Proprietário FICTÍCIO '+actor},session:{id:randomUUID(),expiresAt:new Date(Date.now()+3600_000).toISOString(),aal:'aal1',amr:['fixture-only'],authTime:new Date().toISOString()}};
}
export async function assertPortFree(port:number) {
  await new Promise<void>((resolve,reject)=>{
    const socket=net.createServer();socket.once('error',reject);
    socket.listen(port,'127.0.0.1',()=>socket.close(error=>error?reject(error):resolve()));
  });
}
export async function openBootstrapFixture() {
  await assertPortFree(55604);
  await assertPortFree(4890);
  const directory=join(edgeRoot,'.data','edge-account-final-d-cloud-'+randomBytes(8).toString('hex'));
  // Dynamic readonly reference keeps the test out of the Edge source ownership.
  const options={dataDir:directory,port:55604,databaseName:'chefos_edge_test_bootstrap'};
  let database=await openPilotDatabase(options);
  let admin:pg.Pool=database.adminPool;
  try {
    console.log('FIXTURE baseline PostgreSQL '+(await admin.query('SHOW server_version')).rows[0].server_version);
    const baseline=(await admin.query('SELECT name FROM core_migrations.applied ORDER BY name')).rows.map(r=>r.name);
    const source=(await readdir(join(edgeRoot,'.runtime/core/database/migrations'))).filter(f=>f.endsWith('.sql')).sort();
    assert.deepEqual(baseline,source);
    // Provision only this worktree's additive authority via the fixture admin;
    // apply every new migration with the already restricted migration login.
    const client=await admin.connect();
    try {
      await client.query("SELECT set_config('chefos.migration_role','chefos_edge_migrator',false)");
      await client.query(await readFile(join(coreRoot,'database/provision-migration-role.sql'),'utf8'));
    } finally {client.release();}
    await migrate(database.migrationPool);
    await migrate(database.migrationPool);
    const applied=(await database.migrationPool.query('SELECT name,checksum FROM core_migrations.applied ORDER BY name')).rows;
    const expected=[];
    for(const name of (await readdir(join(coreRoot,'database/migrations'))).filter(f=>f.endsWith('.sql')).sort()) {
      expected.push({name,checksum:createHash('sha256').update(await readFile(join(coreRoot,'database/migrations',name))).digest('hex')});
    }
    assert.deepEqual(applied,expected);
    console.log('FIXTURE migrations/checksums verified '+JSON.stringify({baseline:baseline.length,feature:applied.length}));
    await new Database(database.runtimePool).ready();
    for (const actor of ['owner','third'] as const) {
      const a=fixtureIdentity(actor).account;
      await admin.query('INSERT INTO core_identity.accounts(id,email,email_verified,display_name) VALUES($1,$2,true,$3)',[a.id,a.email,a.displayName]);
    }
    for (const [store,owner] of [['store','owner'],['otherStore','owner'],['thirdStore','third']]) {
      await admin.query('INSERT INTO core_tenancy.stores(id,owner_account_id,name,company_name) VALUES($1,$2,$3,$4)',[ids[store!]!,ids[owner!]!,'Unidade FICTÍCIA '+store,'Empresa FICTÍCIA']);
    }
    // Even a privileged third-party ADMIN must not be treated as proprietor.
    await admin.query("INSERT INTO core_iam.memberships(store_id,account_id,access_level,email) VALUES($1,$2,'ADMIN',$3)",[ids.store,ids.third,fixtureIdentity('third').account.email]);
    await admin.query("INSERT INTO core_workforce.roles(id,store_id,name,permissions,denied_permissions,revision) VALUES($1,$2,'Cargo FICTÍCIO','[\"employee.self\",\"timeclock.report\",\"pos.use\"]','[\"orders.create\"]',3)",[ids.role,ids.store]);
    await admin.query("INSERT INTO core_workforce.roles(id,store_id,name,permissions,archived_at) VALUES($1,$2,'Arquivado FICTÍCIO','[]',now())",[ids.archivedRole,ids.store]);
    const hash=await hashPin('482691'); // Explicit synthetic PIN, never online data.
    for (const [index,employee,person,role,status,pin] of [
      [1,'employee','person','role','ACTIVE',true],
      [2,'employee2','person2','role','ACTIVE',true],
      [3,'missingPin','person3','role','ACTIVE',false],
      [4,'suspended','person4','role','SUSPENDED',true],
      [5,'archived','person5','archivedRole','ACTIVE',true],
    ] as const) {
      await admin.query('INSERT INTO core_workforce.people(id,store_id,display_name) VALUES($1,$2,$3)',[ids[person],ids.store,'Pessoa FICTÍCIA '+index]);
      await admin.query('INSERT INTO core_workforce.employees(id,store_id,person_id,role_id,name,matricula,status,salary_type,employment_kind,hire_date,revision) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,7)',[ids[employee],ids.store,ids[person],ids[role],'Funcionário FICTÍCIO '+index,'FIX-'+index,status,'mensal','CLT','2026-01-02']);
      if(pin)await admin.query('INSERT INTO core_access_private.pins(employee_id,pin_hash,version) VALUES($1,$2,4)',[ids[employee],hash]);
    }
    await admin.query('INSERT INTO core_workforce_private.details(employee_id,data) VALUES($1,$2)',[ids.employee,{cpf:'00000000000',salary:1234,phone:'FIXTURE_PRIVATE_SENTINEL',address:'PRIVATE_FIXTURE_ADDRESS'}]);
    let db=new Database(database.runtimePool);
    let ownership=await captureBrowserCluster(database,directory,55604);
    const cleanupEvidence:unknown[]=[];
    console.log('FIXTURE restricted runtime and migrations ready');
    return {cleanupEvidence,get db(){return db;},get admin(){return admin;},get migrationPool():pg.Pool{return database.migrationPool;},hash,directory,
      async allow(storeId:string=ids.store!) {
        // Policy is trusted server configuration, NOT an HTTP/client field.
        await database.migrationPool.query('INSERT INTO core_edge_bootstrap_private.allowed_stores(store_id,offline_seconds) VALUES($1,28800) ON CONFLICT(store_id) DO UPDATE SET enabled=true',[storeId]);
      },
      async restart() {
        cleanupEvidence.push(await stopOwnedBrowserCluster(()=>database.stop(),ownership));
        await assertPortFree(55604);
        database=await openPilotDatabase(options);
        await migrate(database.migrationPool);
        admin=database.adminPool;db=new Database(database.runtimePool);ownership=await captureBrowserCluster(database,directory,55604);
        await db.ready();
        console.log('FIXTURE native PostgreSQL restarted with existing durable state');
      },
      async stop() {
        cleanupEvidence.push(await stopOwnedBrowserCluster(()=>database.stop(),ownership,true));
        await assertPortFree(55604);await assertPortFree(4890);
        assert.equal(await access(directory).then(()=>true,()=>false),false);
        console.log('FIXTURE cleanup verified: own native PID exited, private cluster removed, port 55604 free');
      },
    };
  } catch(error) { try{const ownership=await captureBrowserCluster(database,directory,55604);await stopOwnedBrowserCluster(()=>database.stop(),ownership,true);}catch{}throw error; }
}
