import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { reserveAccountDirectory } from '../src/cloud/account.js';
import { writePilotJson } from '../src/runtime/pilot-database.js';
import { openAccountDatabase, importAccountBundle, readAccountStatus } from '../src/cloud/database.js';
import { fictionalIssuer, fictionalSnapshot, sealFixture } from './support/edge-account/envelopes.js';

test('private keystore and pending request reject replacement and lost keys, and have Windows user-only ACLs', { timeout: 60_000 }, async t => {
  await mkdir(resolve('.data'),{recursive:true});const dir=await mkdtemp(resolve('.data/edge-account-private-'));
  try {
    const issuer=await fictionalIssuer(), account=await reserveAccountDirectory({dataDir:dir,trust:issuer.trust});const request=await account.createRequest();
    const pendingPath=join(dir,'edge-private','pending.json');const pending=JSON.parse(await readFile(pendingPath,'utf8'));
    await t.test('pending cannot substitute key or Edge identity',async()=>{
      await writePilotJson(pendingPath,{...pending,request:{...request,edge_id:issuer.trust.storeId}});
      await assert.rejects(account.pendingRequest(),{code:'EDGE_PENDING_INVALID'});await writePilotJson(pendingPath,pending);
      await writePilotJson(pendingPath,{...pending,request:{...request,encryption_jwk:{...request.encryption_jwk,n:request.encryption_jwk.n.slice(1)}}});
      await assert.rejects(account.pendingRequest(),{code:'EDGE_PENDING_INVALID'});await writePilotJson(pendingPath,pending);
    });
    await t.test('Windows private ACLs contain exactly the service user',async()=>{
      if(process.platform!=='win32')return;
      const exec=promisify(execFile),system=join(process.env.SystemRoot??'C:\\Windows','System32');
      const identity=await exec(join(system,'whoami.exe'),['/user','/fo','csv','/nh']);const user=identity.stdout.split(',')[0].replaceAll('"','').trim();
      for(const file of ['identity.json','pending.json']){
        const acl=await exec(join(system,'icacls.exe'),[join(dir,'edge-private',file)]);
        assert.ok(acl.stdout.toLowerCase().includes(user.toLowerCase()),acl.stdout);assert.equal((acl.stdout.match(/\(F\)/g)??[]).length,1,acl.stdout);
        assert.equal(acl.stdout.includes('(I)'),false,acl.stdout);
      }
    });
    await t.test('missing existing keystore is fail closed, never silently regenerated',async()=>{
      await unlink(join(dir,'edge-private','identity.json'));
      await assert.rejects(reserveAccountDirectory({dataDir:dir,trust:issuer.trust}),{code:'EDGE_KEYSTORE_MISSING'});
    });
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('resume validates the durable encrypted receipt and cloud-signed authority, not mutable owner/expiry columns', { timeout: 120_000 }, async t=>{
  await mkdir(resolve('.data'),{recursive:true});const dir=await mkdtemp(resolve('.data/edge-account-receipt-'));let db:any;
  try{
    const issuer=await fictionalIssuer(),account=await reserveAccountDirectory({dataDir:dir,trust:issuer.trust});const request=await account.createRequest(),fixture=await fictionalSnapshot(request,issuer.trust.storeId);
    db=await openAccountDatabase({account,port:55492,databaseName:'chefos_edge_test_account_receipt'});
    const bundle=await sealFixture(issuer,request,fixture.snapshot);await importAccountBundle(db,account,bundle);
    await t.test('owner metadata cannot confer bootstrap authority',async()=>{
      await db.adminPool.query('UPDATE edge_account_private.binding SET owner_id=$1',[fixture.snapshot.store.id]);
      await assert.rejects(readAccountStatus(db,account),{code:'EDGE_BINDING_MISMATCH'});
      await db.adminPool.query('UPDATE edge_account_private.binding SET owner_id=$1',[fixture.snapshot.owner.id]);
    });
    await t.test('expiry metadata cannot extend cloud grant',async()=>{
      await db.adminPool.query("UPDATE edge_account_private.binding SET offline_until=issued_at+interval '7 hours'");
      await assert.rejects(readAccountStatus(db,account),{code:'EDGE_BINDING_MISMATCH'});
      await db.adminPool.query('UPDATE edge_account_private.binding SET offline_until=$1',[fixture.snapshot.offline_until]);
    });
    await t.test('tampered ciphertext fails after restart and before pairing',async()=>{
      const segments=bundle.split('.');segments[3]=(segments[3][0]==='A'?'B':'A')+segments[3].slice(1);
      await db.adminPool.query('UPDATE edge_account_private.receipts SET ciphertext=$1',[segments.join('.')]);
      await assert.rejects(readAccountStatus(db,account),{code:'EDGE_ENVELOPE_INVALID'});
      await db.adminPool.query('UPDATE edge_account_private.receipts SET ciphertext=$1',[bundle]);
      assert.equal((await readAccountStatus(db,account)).mode,'bound');
    });
  }finally{await db?.stop();await rm(dir,{recursive:true,force:true});}
});
