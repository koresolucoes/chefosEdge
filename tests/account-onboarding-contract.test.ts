import {after,before,test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {createHash} from 'node:crypto';
import {openCloudFixture,type CloudFixture} from './support/account-onboarding/cloud-fixture.js';
import {reserveAccountDirectory,type AccountDirectory} from '../src/cloud/account.js';

const evidence=resolve('test-results/account-onboarding/fixes/integration');
let cloud:CloudFixture,account:AccountDirectory,directory:string;
before(async()=>{
  await mkdir(evidence,{recursive:true});await mkdir(resolve('.data'),{recursive:true});
  cloud=await openCloudFixture();directory=await mkdtemp(resolve('.data/edge-account-integrated-contract-'));
  account=await reserveAccountDirectory({dataDir:directory,trust:cloud.trust});
});
after(async()=>{await cloud?.stop();if(directory)await rm(directory,{recursive:true,force:true});});

test('actual Core HTTPS signed bundle is accepted strictly by Edge with Auth owner subject',{timeout:90_000},async()=>{
  const request=await account.createRequest();const response=await cloud.bootstrap(request);
  assert.equal(response.status,200);assert.equal(response.headers['cache-control'],'no-store');
  const data=response.json();assert.equal(data.summary.employee_count,2);assert.equal(data.summary.role_count,1);
  const verified=await account.verifyBundle(data.bundle);
  assert.equal(verified.snapshot.owner.id,cloud.ids.owner);
  assert.equal(verified.snapshot.store.owner_account_id,cloud.ids.owner);
  assert.deepEqual(verified.snapshot.employees.map(e=>e.id).sort(),[cloud.ids.employee,cloud.ids.employee2].sort());
  assert.equal(verified.snapshot.employees.every(e=>e.pin.hash===cloud.fixture.hash&&e.pin.version===4),true,'synthetic verifier material preserved');
  assert.deepEqual(verified.snapshot.roles[0]!.denied_permissions,['orders.create']);
  await writeFile(join(evidence,'core-edge-observed.json'),JSON.stringify({scope:'FICTITIOUS_LOCAL_CORE_HTTPS_TO_EDGE_NOT_REAL_CLOUD',coreExport:true,edgeAccepted:true,employees:data.summary.employee_count,roles:data.summary.role_count,verifierPreserved:true,ciphertextSha256:createHash('sha256').update(data.bundle).digest('hex'),publicSignerFields:Object.keys(cloud.trust.signingPublicJwk).sort(),signerInjectedOnlyInServerConfig:true,subjectEqualsOwner:true},null,2));
});

async function cloudEffects(){return (await cloud.fixture.admin.query(`SELECT (SELECT count(*)::int FROM core_edge_bootstrap_private.receipts) receipts,(SELECT count(*)::int FROM core_edge_bootstrap_private.edge_bindings) bindings`)).rows[0];}
for(const entry of [
  {name:'third-party administrator is not proprietor',options:{actor:'third' as const},status:403},
  {name:'other owner unit is outside service allowlist',options:{storeId:'otherStore'},status:403},
  {name:'caller cannot supply signing key',options:{extra:{signingKey:'FICTITIOUS_ATTACK_INPUT'}},status:400},
])test(`real Core HTTPS: ${entry.name} without export effects`,async()=>{
  const request=await account.createRequest(),before=await cloudEffects();
  const options:{actor?:'owner'|'third';storeId?:string;extra?:Record<string,unknown>}={...entry.options};if(options.storeId==='otherStore')options.storeId=cloud.ids.otherStore;
  const response=await cloud.bootstrap(request,options);
  assert.equal(response.status,entry.status);assert.deepEqual(await cloudEffects(),before);
  assert.equal(response.body.includes('FICTITIOUS_ATTACK_INPUT'),false);
});
test('real Core HTTPS rejects forbidden origin before upstream forwarding',async()=>{
  const request=await account.createRequest(),before=await cloudEffects(),forwarded=cloud.forwarded;
  const response=await cloud.bootstrap(request,{origin:'https://attacker.fixture.invalid'});
  assert.equal(response.status,403);assert.equal(cloud.forwarded,forwarded);assert.deepEqual(await cloudEffects(),before);
});
test('real Core HTTPS retry returns identical durable ciphertext for one request',async()=>{
  const request=await account.createRequest(),replies=await Promise.all(Array.from({length:6},()=>cloud.bootstrap(request)));
  assert.equal(replies.every(r=>r.status===200),true);const bundle=replies[0]!.json().bundle;
  assert.equal(replies.every(r=>r.json().bundle===bundle),true);
  const persisted=(await cloud.fixture.admin.query('SELECT bundle FROM core_edge_bootstrap_private.receipts WHERE request_id=$1',[request.request_id])).rows;
  assert.equal(persisted.length,1);assert.equal(persisted[0].bundle===bundle,true);
  const verified=await account.verifyBundle(bundle);assert.equal(verified.snapshot.employees.length,2);
});

test('large actual Core export above old Edge decimal limits is accepted with distinct snapshot and JWT bounds',{timeout:90_000},async()=>{
  // Legal existing domain rows: 1000 exportable employees and 1000 active roles.
  const name='界'.repeat(150);
  await cloud.fixture.admin.query(`INSERT INTO core_workforce.roles(id,store_id,name,permissions,denied_permissions,revision)
    SELECT gen_random_uuid(),$1,$2||g::text,'["employee.self","timeclock.report","pos.use"]','["orders.create"]',3 FROM generate_series(1,999) g`,[cloud.ids.store,name]);
  await cloud.fixture.admin.query(`WITH people AS (
    INSERT INTO core_workforce.people(id,store_id,display_name) SELECT gen_random_uuid(),$1,$2||g::text FROM generate_series(1,998) g RETURNING id,store_id,display_name
  ), employees AS (
    INSERT INTO core_workforce.employees(id,person_id,store_id,role_id,name,matricula,status,salary_type,employment_kind,hire_date,revision)
    SELECT gen_random_uuid(),id,store_id,$3,display_name,'LARGE-'||row_number() over(),'ACTIVE','mensal','CLT','2026-01-02',7 FROM people RETURNING id
  ) INSERT INTO core_access_private.pins(employee_id,pin_hash,version) SELECT id,$4,4 FROM employees`,[cloud.ids.store,name,cloud.ids.role,cloud.fixture.hash]);
  const request=await account.createRequest(),response=await cloud.bootstrap(request);
  assert.equal(response.status,200,'real Core must produce the large allowed envelope');
  const data=response.json(),envelopeBytes=Buffer.byteLength(data.bundle);
  const plaintextJwtBytes=Buffer.from(data.bundle.split('.')[3],'base64url').length;
  console.log('FIXTURE nonsecret large export bytes '+JSON.stringify({envelopeBytes,plaintextJwtBytes}));
  assert.ok(envelopeBytes>2_500_000,'exercises the incompatible old envelope bound');
  assert.ok(plaintextJwtBytes>1_500_000,'exercises the incompatible old JWT bound');
  const verified=await account.verifyBundle(data.bundle);
  const snapshotBytes=Buffer.byteLength(JSON.stringify(verified.snapshot));
  assert.equal(verified.snapshot.employees.length,1000);assert.equal(verified.snapshot.roles.length,1000);
  assert.ok(snapshotBytes<=2*1024*1024);assert.ok(envelopeBytes<=3*1024*1024);
  await writeFile(join(evidence,'large-core-edge-sizes.json'),JSON.stringify({fixture_only:true,envelopeBytes,plaintextJwtBytes,snapshotBytes,employees:1000,roles:1000,coreExport:true,edgeAccepted:true},null,2));
});
