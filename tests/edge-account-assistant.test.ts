import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {reserveAccountDirectory} from '../src/cloud/account.js';
import {openAccountDatabase} from '../src/cloud/database.js';
import {ensureDevelopmentTls} from '../src/runtime/tls.js';
import {fictionalIssuer,fictionalSnapshot,sealFixture} from './support/edge-account/envelopes.js';
import {localHttps} from './support/edge-account/https.js';

test('loopback setup HTTPS confines Host/Origin/CSRF and offers functional public request and encrypted upload', {timeout:140_000},async t=>{
  await mkdir(resolve('.data'),{recursive:true});const dir=await mkdtemp(resolve('.data/edge-account-assistant-'));let db:any,server:any;
  try{
    const module=await import(pathToFileURL(resolve('src/cloud/assistant.ts')).href);
    const issuer=await fictionalIssuer(),account=await reserveAccountDirectory({dataDir:dir,trust:issuer.trust});
    db=await openAccountDatabase({account,port:55492,databaseName:'chefos_edge_test_account_assistant'});
    const tls=await ensureDevelopmentTls(join(dir,'tls'));const origin='https://localhost:4794';
    server=await module.startSetupAssistant({database:db,account,tls,port:4794,operationalOrigin:'https://localhost:4793'});
    const home=await localHttps(origin+'/edge/setup',tls.cert);
    assert.equal(home.status,200);assert.ok(home.body.includes('Vincular conta'));assert.ok(home.headers['content-security-policy']?.includes("frame-ancestors 'none'"));
    const csrf=/name="edge-csrf" content="([A-Za-z0-9_-]+)"/.exec(home.body)![1];const cookie=String(home.headers['set-cookie']![0]).split(';')[0];
    const headers={origin,cookie,'x-edge-csrf':csrf};
    await t.test('wrong host rejected before issuing a request',async()=>{const response=await localHttps(origin+'/edge/setup/request',tls.cert,{method:'POST',headers:{...headers,host:'attacker.invalid'},body:{}});assert.equal(response.status,403);});
    await t.test('wrong origin rejected before issuing a request',async()=>{const response=await localHttps(origin+'/edge/setup/request',tls.cert,{method:'POST',headers:{...headers,origin:'https://attacker.invalid'},body:{}});assert.equal(response.status,403);});
    await t.test('missing or wrong CSRF rejected',async()=>{for(const invalid of [{origin,cookie},{origin,cookie,'x-edge-csrf':'attacker'},{origin,'x-edge-csrf':csrf}] as Record<string,string>[])assert.equal((await localHttps(origin+'/edge/setup/request',tls.cert,{method:'POST',headers:invalid,body:{}})).status,403);});
    await assert.rejects(account.pendingRequest(),{code:'EDGE_PENDING_REQUIRED'});
    const downloaded=await localHttps(origin+'/edge/setup/request',tls.cert,{method:'POST',headers,body:{}});assert.equal(downloaded.status,200);assert.ok(downloaded.headers['content-disposition']?.includes('attachment'));
    const request=downloaded.json();assert.equal(request.version,1);assert.equal('d' in request.encryption_jwk,false);
    const fixture=await fictionalSnapshot(request,issuer.trust.storeId),bundle=await sealFixture(issuer,request,fixture.snapshot);
    for(const invalid of [{bundle,admin:true},{bundle:'NOT_A_JWE'}])assert.equal((await localHttps(origin+'/edge/setup/bundle',tls.cert,{method:'POST',headers,body:invalid})).status,400);
    assert.equal((await db.adminPool.query('SELECT count(*)::int n FROM core_tenancy.stores')).rows[0].n,0);
    const imported=await localHttps(origin+'/edge/setup/bundle',tls.cert,{method:'POST',headers,body:{bundle}});assert.equal(imported.status,200,imported.body);assert.equal(imported.json().employee_count,1);assert.equal(imported.body.includes('scrypt:'),false);
    const reread=await localHttps(origin+'/edge/setup/state',tls.cert,{headers:{cookie,'x-edge-csrf':csrf}});assert.equal(reread.status,200);assert.equal(reread.json().store_id,fixture.snapshot.store.id);
    const paired=await localHttps(origin+'/edge/setup/pairing',tls.cert,{method:'POST',headers,body:{}});assert.equal(paired.status,200,paired.body);assert.equal(paired.json().transport,'WEB');assert.ok(paired.json().code);
    assert.equal((await localHttps(origin+'/edge/setup/bundle',tls.cert,{method:'POST',headers,body:{bundle}})).status,409);
    const leak=await localHttps(origin+'/edge-private/identity.json',tls.cert);assert.equal(leak.status,404);
  }finally{await server?.stop();await db?.stop();await rm(dir,{recursive:true,force:true});}
});
