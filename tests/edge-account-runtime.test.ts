import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { reserveAccountDirectory } from '../src/cloud/account.js';
import { openAccountDatabase, importAccountBundle } from '../src/cloud/database.js';
import { fictionalIssuer, fictionalSnapshot, sealFixture } from './support/edge-account/envelopes.js';

test('official WEB pairing, same fictional PIN and attendance run locally; durable expiry guards prevent runtime effects', { timeout: 150_000 }, async t => {
  await mkdir(resolve('.data'), {recursive:true}); const dir=await mkdtemp(resolve('.data/edge-account-runtime-'));
  let db:any, app:any;
  try {
    const runtime=await import(pathToFileURL(resolve('src/cloud/runtime.ts')).href);
    const issuer=await fictionalIssuer(), account=await reserveAccountDirectory({dataDir:dir,trust:issuer.trust});
    const request=await account.createRequest(), fixture=await fictionalSnapshot(request,issuer.trust.storeId);
    db=await openAccountDatabase({account,port:55492,databaseName:'chefos_edge_test_account_runtime'});
    await importAccountBundle(db,account,await sealFixture(issuer,request,fixture.snapshot));
    const origins={management:'https://localhost:4792',operational:'https://localhost:4793'};
    app=await runtime.createBoundCore({database:db,account,origins,assetsDirectory:join(dir,'media')});
    const pairing=await runtime.createInitialPairing(db,account,origins.operational);
    assert.equal(pairing.transport,'WEB'); assert.equal(pairing.operational_profile,'TIMECLOCK');
    assert.equal((await runtime.createInitialPairing(db,account,origins.operational)).pairing_id,pairing.pairing_id);
    const secret=randomBytes(32).toString('base64url');
    const claimed=await app.inject({method:'POST',url:'/v1/devices/claim',headers:{origin:origins.operational},payload:{code:pairing.code,enrollment_secret:secret,transport:'WEB',metadata:{app_version:'FICTIONAL_EDGE_TEST'}}});
    assert.equal(claimed.statusCode,201,claimed.body); assert.equal(claimed.json().approval_required,false);
    let cookie=`__Host-chefos-device=${secret}`;
    const directory=await app.inject({method:'POST',url:'/v1/operational/directory',headers:{origin:origins.operational,cookie},payload:{search:'Alice'}});
    assert.equal(directory.statusCode,200,directory.body); assert.equal(directory.json().employees[0].id,fixture.snapshot.employees[0].id);
    const login=await app.inject({method:'POST',url:'/v1/operational/login',headers:{origin:origins.operational,cookie},payload:{employee_id:fixture.snapshot.employees[0].id,pin:fixture.pin}});
    assert.equal(login.statusCode,200,login.body); assert.equal(login.json().status,'OFF_SHIFT');
    cookie+='; '+String(login.headers['set-cookie']).split(';')[0];
    const punch=await app.inject({method:'POST',url:'/v1/operational/attendance/punch',headers:{origin:origins.operational,cookie,'idempotency-key':randomUUID()},payload:{action:'CLOCK_IN',sequence:0}});
    assert.equal(punch.statusCode,200,punch.body); assert.equal(punch.json().status,'WORKING');
    assert.equal((await db.adminPool.query('SELECT count(*)::int n FROM core_attendance.punches')).rows[0].n,1);
    await t.test('human management is never impersonated',async()=>{assert.equal((await app.inject({url:'/v1/identity/context',headers:{authorization:'Bearer FICTIONAL_NOT_A_HUMAN_SESSION'}})).statusCode,401);});
    await t.test('DB trigger rejects effects even when HTTP hook is bypassed',async()=>{
      await db.adminPool.query("UPDATE edge_account_private.binding SET offline_until=clock_timestamp()-interval '1 second'");
      const before=(await db.adminPool.query('SELECT count(*)::int n FROM core_access_private.attempts')).rows[0].n;
      await assert.rejects(db.runtimePool.query("SELECT core_access.login_slot('FICTIONAL_BLOCKED',10,300)"),{message:'EDGE_OFFLINE_GRANT_EXPIRED'});
      assert.equal((await db.adminPool.query('SELECT count(*)::int n FROM core_access_private.attempts')).rows[0].n,before);
      const denied=await app.inject({method:'POST',url:'/v1/operational/attendance/punch',headers:{origin:origins.operational,cookie,'idempotency-key':randomUUID()},payload:{action:'CLOCK_OUT',sequence:1}});
      assert.equal(denied.statusCode,403,denied.body); assert.equal(denied.json().error.code,'EDGE_OFFLINE_GRANT_EXPIRED');
      assert.equal((await db.adminPool.query('SELECT count(*)::int n FROM core_attendance.punches')).rows[0].n,1);
    });
    await t.test('durable clock rollback cannot regain access',async()=>{
      await db.adminPool.query("UPDATE edge_account_private.binding SET offline_until=issued_at+interval '2 hours',last_seen_at=clock_timestamp()+interval '1 hour'");
      await assert.rejects(runtime.assertOfflineGrant(db.runtimePool),{code:'EDGE_CLOCK_ROLLBACK'});
      const denied=await app.inject({method:'POST',url:'/v1/operational/login',headers:{origin:origins.operational,cookie},payload:{employee_id:fixture.snapshot.employees[0].id,pin:fixture.pin}});
      assert.equal(denied.statusCode,403); assert.equal(denied.json().error.code,'EDGE_CLOCK_ROLLBACK');
    });
    await assert.rejects(db.runtimePool.query('UPDATE edge_account_private.binding SET offline_until=clock_timestamp()+interval \'8 hours\''),{code:'42501'});
  } finally {await app?.close();await db?.stop();await rm(dir,{recursive:true,force:true});}
});
