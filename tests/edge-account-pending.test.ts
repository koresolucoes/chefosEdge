import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {resolve} from 'node:path';
import {reserveAccountDirectory} from '../src/cloud/account.js';
import {openAccountDatabase,importAccountBundle} from '../src/cloud/database.js';
import {fictionalIssuer,fictionalSnapshot,sealFixture} from './support/edge-account/envelopes.js';
const wait=(ms:number)=>new Promise(r=>setTimeout(r,ms));

test('pending nonce cannot rotate while import is awaiting a real PostgreSQL transaction; expiry is rechecked after lock', {timeout:140_000},async t=>{
  await mkdir(resolve('.data'),{recursive:true});const dir=await mkdtemp(resolve('.data/edge-account-pending-'));let db:any,observer:pg.Pool|undefined;
  try{
    const issuer=await fictionalIssuer(),account=await reserveAccountDirectory({dataDir:dir,trust:issuer.trust});let request=await account.createRequest();const fixture=await fictionalSnapshot(request,issuer.trust.storeId);
    db=await openAccountDatabase({account,port:55492,databaseName:'chefos_edge_test_account_pending'});observer=new pg.Pool({connectionString:db.connectionStrings.admin,max:1,connectionTimeoutMillis:5000});
    const blocker=await observer.connect();let importing:Promise<unknown>|undefined,importError:unknown;
    try{
      await blocker.query('BEGIN');await blocker.query('SELECT pg_advisory_xact_lock(30103009)');
      importing=importAccountBundle(db,account,await sealFixture(issuer,request,fixture.snapshot));
      await wait(150); // Confirmation below is SQL, not a guessed sleep/readiness result.
      const probe=new pg.Pool({connectionString:db.connectionStrings.admin,max:1,connectionTimeoutMillis:5000});
      try{
        let blocked=false;for(let i=0;i<60;i++){if((await probe.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event='advisory'")).rowCount){blocked=true;break;}await wait(50);}assert.equal(blocked,true,'import must actually be awaiting PostgreSQL advisory lock');
      }finally{await probe.end();}
      await assert.rejects(account.createRequest(),{code:'EDGE_ACCOUNT_BUSY'});
      assert.equal((await account.pendingRequest()).nonce,request.nonce);
    }finally{await blocker.query('ROLLBACK');blocker.release();if(importing)await importing.catch(e=>{importError=e;});}
    assert.equal(importError,undefined);    assert.equal((await db.adminPool.query('SELECT count(*)::int n FROM edge_account_private.receipts')).rows[0].n,1);
    await t.test('expired bundle waiting behind SQL cannot materialize or consume',async()=>{
      request=await account.createRequest();const renewed=structuredClone(fixture.snapshot);Object.assign(renewed,{request_id:request.request_id,nonce:request.nonce,issued_at:new Date().toISOString(),import_until:new Date(Date.now()+1200).toISOString()});
      const bundle=await sealFixture(issuer,request,renewed),c=await observer!.connect();let operation:Promise<unknown>|undefined;
      try{await c.query('BEGIN');await c.query('SELECT pg_advisory_xact_lock(30103009)');operation=importAccountBundle(db,account,bundle);const rejection=assert.rejects(operation,{code:'EDGE_BUNDLE_EXPIRED'});await wait(1500);await c.query('ROLLBACK');await rejection;}
      finally{await c.query('ROLLBACK');c.release();await operation?.catch(()=>{});}
      assert.equal((await db.adminPool.query('SELECT count(*)::int n FROM edge_account_private.receipts')).rows[0].n,1);assert.equal((await db.adminPool.query('SELECT count(*)::int n FROM core_workforce.employees')).rows[0].n,1);
    });
  }finally{await observer?.end();await db?.stop();await rm(dir,{recursive:true,force:true});}
});
