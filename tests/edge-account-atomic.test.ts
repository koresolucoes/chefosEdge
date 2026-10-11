import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { reserveAccountDirectory } from '../src/cloud/account.js';
import { openAccountDatabase, importAccountBundle, readAccountStatus } from '../src/cloud/database.js';
import { fictionalIssuer, fictionalSnapshot, sealFixture } from './support/edge-account/envelopes.js';

const count = async (db: any, table: string) => (await db.adminPool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;
test('real import rollback, occupied tenant, durable concurrent replay, renewal and revision rollback', { timeout: 150_000 }, async t => {
  await mkdir(resolve('.data'), { recursive: true });
  const dir = await mkdtemp(resolve('.data/edge-account-atomic-'));
  let database: any;
  try {
    const issuer = await fictionalIssuer();
    const account = await reserveAccountDirectory({ dataDir: dir, trust: issuer.trust });
    let request = await account.createRequest();
    const fixture = await fictionalSnapshot(request, issuer.trust.storeId);
    let snapshot = fixture.snapshot, bundle = await sealFixture(issuer, request, snapshot);
    database = await openAccountDatabase({ account, port: 55492, databaseName: 'chefos_edge_test_account_atomic' });
    const assertEmpty = async () => {
      for (const name of ['core_identity.accounts','core_tenancy.stores','core_workforce.roles','core_workforce.people','core_workforce.employees','core_access_private.pins','edge_account_private.receipts','edge_account_private.binding']) assert.equal(await count(database,name),0,name);
    };
    await t.test('failure late in binding rolls back every imported row and receipt', async () => {
      await database.adminPool.query(`CREATE FUNCTION public.fixture_fail_binding() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'FICTIONAL_FAILURE'; END $$;
        CREATE TRIGGER fixture_fail BEFORE INSERT ON edge_account_private.binding FOR EACH ROW EXECUTE FUNCTION public.fixture_fail_binding()`);
      await assert.rejects(importAccountBundle(database,account,bundle), { code: 'EDGE_IMPORT_FAILED' }); await assertEmpty();
      await database.adminPool.query('DROP TRIGGER fixture_fail ON edge_account_private.binding; DROP FUNCTION public.fixture_fail_binding()');
    });
    await t.test('unknown existing tenant is never adopted', async () => {
      const owner=randomUUID(), store=randomUUID();
      await database.adminPool.query("INSERT INTO core_identity.accounts(id,email,email_verified) VALUES($1,'occupied-fixture@example.invalid',true)",[owner]);
      await database.adminPool.query("INSERT INTO core_tenancy.stores(id,owner_account_id,name,company_name) VALUES($1,$2,'FICTIONAL occupied','FICTIONAL occupied')",[store,owner]);
      await assert.rejects(importAccountBundle(database,account,bundle), { code: 'EDGE_DATABASE_OCCUPIED' });
      assert.equal(await count(database,'edge_account_private.receipts'),0);
      await database.adminPool.query('TRUNCATE core_identity.accounts CASCADE'); await assertEmpty();
    });
    await t.test('concurrent replay yields one commit and one durable refusal', async () => {
      const result = await Promise.allSettled([importAccountBundle(database,account,bundle),importAccountBundle(database,account,bundle)]);
      assert.equal(result.filter(r=>r.status==='fulfilled').length,1);
      assert.equal((result.find(r=>r.status==='rejected') as PromiseRejectedResult).reason.code,'EDGE_BUNDLE_REPLAY');
      assert.equal(await count(database,'edge_account_private.receipts'),1); assert.equal(await count(database,'core_workforce.employees'),1);
      await assert.rejects(importAccountBundle(database,account,bundle), { code: 'EDGE_BUNDLE_REPLAY' });
    });
    await t.test('renewal advances only the signed grant; lower revisions are rejected without receipt', async () => {
      request=await account.createRequest();
      const renewed=structuredClone(snapshot);
      Object.assign(renewed,{request_id:request.request_id,nonce:request.nonce,issued_at:new Date().toISOString(),import_until:request.expires_at,offline_until:new Date(Date.now()+7200_000).toISOString()});
      const rollback=structuredClone(renewed); rollback.roles[0].revision=2;
      await assert.rejects(importAccountBundle(database,account,await sealFixture(issuer,request,rollback)), { code:'EDGE_SNAPSHOT_ROLLBACK' });
      assert.equal(await count(database,'edge_account_private.receipts'),1);
      const status = await importAccountBundle(database,account,await sealFixture(issuer,request,renewed));
      assert.equal(status.offline_until,renewed.offline_until); assert.equal(await count(database,'core_workforce.employees'),1); assert.equal(await count(database,'edge_account_private.receipts'),2);
    });
    await t.test('restart keeps binding and consumed request IDs', async () => {
      await database.stop(); database=await openAccountDatabase({ account,port:55492,databaseName:'chefos_edge_test_account_atomic' });
      assert.equal((await readAccountStatus(database,account)).mode,'bound'); assert.equal(await count(database,'edge_account_private.receipts'),2);
      await assert.rejects(importAccountBundle(database,account,await sealFixture(issuer,request,structuredClone({ ...snapshot,request_id:request.request_id,nonce:request.nonce,issued_at:new Date().toISOString(),import_until:request.expires_at }))), {code:'EDGE_BUNDLE_REPLAY'});
    });
  } finally { await database?.stop(); await rm(dir,{recursive:true,force:true}); }
});
