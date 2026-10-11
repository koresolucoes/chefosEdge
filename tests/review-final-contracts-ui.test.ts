import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {compactDecrypt,importJWK,decodeProtectedHeader} from 'jose';
import {chromium,expect,type Page} from '@playwright/test';
import {reserveAccountDirectory} from '../src/cloud/account.js';
import {openAccountDatabase,readAccountStatus} from '../src/cloud/database.js';
import {startSetupAssistant} from '../src/cloud/assistant.js';
import {limits} from '../src/cloud/contracts.js';
import {pilotProjectRoot} from '../src/runtime/pilot-database.js';
import {openLargeCoreProducer,contractsPgPort,setupPort,setupOrigin,signingKid,assertContractPortFree,freshContractDirectory,removeStoppedContractDirectory} from './support/review-final-contracts/fixture.js';

/** Actual Core -> real HTTPS/PG producer -> pinned Edge crypto -> delivered browser
 * picker -> real Edge assistant -> SQL materialization. Auth alone is fictitious.
 * The separate exact-byte boundary inputs are deliberately invalid opaque ciphertext,
 * never advertised as valid Core exports or successful cryptographic imports. */
test('delivered setup browser forwards legitimate Core large bundle and confines exact 3 MiB upload bounds',{timeout:240_000},async t=>{
  const reports=join(pilotProjectRoot,'test-results/account-onboarding/fixes/final-authorized/contracts/proofs');
  const phase=process.env.FINAL_CONTRACTS_PHASE??'focused';await mkdir(reports,{recursive:true});
  let producer:Awaited<ReturnType<typeof openLargeCoreProducer>>|undefined;
  let directory:string|undefined,db:Awaited<ReturnType<typeof openAccountDatabase>>|undefined;
  let setup:Awaited<ReturnType<typeof startSetupAssistant>>|undefined,browser:Awaited<ReturnType<typeof chromium.launch>>|undefined;
  const evidence:any={phase,classification:'REAL_LOCAL_CORE_EXPORT_EDGE_PINNED_CRYPTO_HTTPS_PG_BROWSER_SQL_FICTITIOUS_AUTH_ONLY_NOT_ONLINE_ACCOUNT',production:false,apiInterceptions:0,outboundBlocked:[],pageErrors:0,boundaries:[],cleanup:{producer:null,browser:false,setup:false,receiver:null}};
  try{
    producer=await openLargeCoreProducer();
    directory=await freshContractDirectory('receiver');
    const account=await reserveAccountDirectory({dataDir:directory,trust:producer.trust});
    const request=await account.createRequest(),reply=await producer.bootstrap(request);
    assert.equal(reply.status,200,'ACTUAL_CORE_EXPORT_MUST_SUCCEED');
    const data=reply.json(),bundle:string=data.bundle;
    assert.equal(data.version,1);assert.equal(data.summary.employee_count,1000);assert.equal(data.summary.role_count,1000);
    const envelopeBytes=Buffer.byteLength(bundle);
    const persisted=(await producer.database.adminPool.query('SELECT bundle FROM core_edge_bootstrap_private.receipts WHERE request_id=$1',[request.request_id])).rows;
    assert.equal(persisted.length,1);assert.equal(persisted[0].bundle===bundle,true,'actual producer transaction persisted these exact encrypted bytes');
    const verified=await account.verifyBundle(bundle);
    assert.equal(verified.snapshot.employees.length,1000);assert.equal(verified.snapshot.roles.length,1000);
    assert.equal(verified.snapshot.employees.every(employee=>employee.pin.hash===producer!.hash&&employee.pin.version===4),true);
    const key=JSON.parse(await readFile(join(directory,'edge-private/identity.json'),'utf8')).private_jwk;
    const plaintext=await compactDecrypt(bundle,await importJWK(key,'RSA-OAEP-256'));
    const header=decodeProtectedHeader(new TextDecoder().decode(plaintext.plaintext));
    assert.equal(header.kid,signingKid,'128-character mixed-case signer kid survived the actual producer and pinned consumer literally');
    assert.equal(header.alg,'EdDSA');
    const snapshotBytes=Buffer.byteLength(JSON.stringify(verified.snapshot)),plaintextJwtBytes=plaintext.plaintext.length;
    const {limits:producerLimits}=await import(pathToFileURL(join(pilotProjectRoot,'.runtime/onboarding/core/src/modules/edge-bootstrap/contracts.ts')).href);
    assert.ok(envelopeBytes>2_500_000);assert.ok(envelopeBytes<=producerLimits.envelope);assert.ok(envelopeBytes<=limits.bundle);
    assert.ok(snapshotBytes<=producerLimits.payload);assert.ok(snapshotBytes<=limits.snapshot);assert.ok(plaintextJwtBytes<=limits.plaintext);
    const bundleSha256=createHash('sha256').update(bundle).digest('hex');
    evidence.producer={envelopeBytes,plaintextJwtBytes,snapshotBytes,employees:verified.snapshot.employees.length,roles:verified.snapshot.roles.length,bundleSha256,coreReceiptByteIdentical:true,edgeCryptoVerified:true,kidLength:signingKid.length,kidLiteralPreserved:true,engine:producer.engine,migrations:producer.migrations,producerLimit:producerLimits.envelope,edgeLimit:limits.bundle,producerSnapshotLimit:producerLimits.payload,edgeSnapshotLimit:limits.snapshot,edgePlaintextLimit:limits.plaintext};
    const tls=producer.tls;evidence.cleanup.producer=await producer.stop();producer=undefined;
    // Reuse reserved port only after the owned producer cluster and listener have
    // stopped. Receiver has a different owned data path and an initially empty DB.
    await assertContractPortFree(contractsPgPort);await assertContractPortFree(setupPort);
    db=await openAccountDatabase({account,port:contractsPgPort,databaseName:'chefos_edge_test_account_final_contracts_receiver'});
    setup=await startSetupAssistant({database:db,account,tls,port:setupPort,operationalOrigin:'https://localhost:4883'});
    const stateBefore=await readAccountStatus(db,account);assert.equal(stateBefore.mode,'unbound');
    evidence.receiverEngine=(await db.adminPool.query('SHOW server_version')).rows[0].server_version;
    browser=await chromium.launch({headless:true,executablePath:'C:/Users/Kores/AppData/Local/ms-playwright/chromium-1248/chrome-win64/chrome.exe'});
    evidence.browserVersion=browser.version();
    const context=await browser.newContext({ignoreHTTPSErrors:true,serviceWorkers:'block',viewport:{width:1440,height:1000}});
    await context.route('**/*',async route=>{
      const url=new URL(route.request().url());
      if(['data:','blob:'].includes(url.protocol))return route.continue();
      if(url.origin!==setupOrigin){evidence.outboundBlocked.push(url.origin);return route.abort('blockedbyclient');}
      return route.continue(); // Never fulfill, mock or replace Core or Edge responses.
    });
    await context.addInitScript(()=>{
      const original=File.prototype.text;
      (window as any).__contractFileReads=0;
      File.prototype.text=function(){(window as any).__contractFileReads++;return original.call(this);};
    });
    const page=await context.newPage();page.on('pageerror',()=>evidence.pageErrors++);
    const attempts:{bytes:number;bundleBytes:number;bundleSha256:string;csrfPresent:boolean;origin:string|null}[]=[];
    const responses:{status:number;code?:string}[]=[];
    page.on('request',request=>{
      if(new URL(request.url()).pathname!=='/edge/setup/bundle'||request.method()!=='POST')return;
      const body=request.postData()??'',parsed=JSON.parse(body);
      attempts.push({bytes:Buffer.byteLength(body),bundleBytes:Buffer.byteLength(parsed.bundle),bundleSha256:createHash('sha256').update(parsed.bundle).digest('hex'),csrfPresent:!!request.headers()['x-edge-csrf'],origin:request.headers().origin??null});
    });
    page.on('response',response=>{if(new URL(response.url()).pathname==='/edge/setup/bundle')responses.push({status:response.status()});});
    async function counts(){return (await db!.adminPool.query(`SELECT
      (SELECT count(*)::int FROM core_workforce.employees) employees,
      (SELECT count(*)::int FROM core_workforce.roles) roles,
      (SELECT count(*)::int FROM core_access_private.pins) pins,
      (SELECT count(*)::int FROM edge_account_private.receipts) receipts,
      (SELECT count(*)::int FROM core_attendance.punches) punches`)).rows[0];}
    async function openPage(){await page.goto(setup!.url);await expect(page.locator('#binding')).toHaveText(/Não vinculado|Vinculado:/);}
    async function selectAndClick(name:string,buffer:Buffer){
      await page.getByLabel('Bundle cifrado',{exact:true}).setInputFiles({name,mimeType:'application/octet-stream',buffer});
      assert.equal(await page.locator('#bundle').evaluate((input:HTMLInputElement)=>input.files?.[0]?.size),buffer.length);
      await page.getByRole('button',{name:'Validar e vincular',exact:true}).click();
      await expect(page.getByRole('button',{name:'Validar e vincular',exact:true})).toBeEnabled({timeout:90_000});
    }
    await t.test('actual Core export above old decimal ceiling imports from real browser into fresh Edge SQL',async()=>{
      await openPage();const before=attempts.length;
      await selectAndClick('actual-core-export.jwe',Buffer.from(bundle));
      evidence.largeBrowser={fileBytes:envelopeBytes,fileReads:await page.evaluate(()=>(window as any).__contractFileReads),forwarded:attempts.length-before,notice:await page.getByRole('status').innerText(),responseStatus:responses.at(-1)?.status??null};
      await page.screenshot({path:join(reports,phase+'-actual-core-upload.png'),fullPage:true});
      assert.equal(attempts.length-before,1,'VALID_CORE_BUNDLE_MUST_BE_FORWARDED_BY_DELIVERED_PICKER');
      const attempt=attempts.at(-1)!;assert.equal(attempt.bundleSha256,bundleSha256);assert.equal(attempt.bundleBytes,envelopeBytes);assert.equal(attempt.csrfPresent,true);assert.equal(attempt.origin,setupOrigin);
      assert.equal(responses.at(-1)?.status,200);
      await expect(page.locator('#binding')).toHaveText(/Vinculado: Empresa FICTÍCIA/);
      assert.equal(await page.locator('#bundle').inputValue(),'');
      const imported=await counts();evidence.actualImport=imported;
      assert.deepEqual(imported,{employees:1000,roles:1000,pins:1000,receipts:1,punches:0});
      const receipt=(await db!.adminPool.query('SELECT ciphertext FROM edge_account_private.receipts WHERE request_id=$1',[request.request_id])).rows;
      assert.equal(receipt.length,1);assert.equal(receipt[0].ciphertext===bundle,true,'actual browser import persisted the same Core ciphertext');
      const pins=(await db!.adminPool.query('SELECT pin_hash,version FROM core_access_private.pins')).rows;
      assert.equal(pins.length,1000);assert.equal(pins.every(pin=>pin.pin_hash===verified.snapshot.employees[0]!.pin.hash&&pin.version===4),true);
      evidence.importCiphertextByteIdentical=true;evidence.syntheticPinVerifiersPreserved=true;
    });
    await t.test('JSON Core response wrapper forwards original cipher without changing metadata/body contract',async()=>{
      await openPage();const before=attempts.length,countsBefore=await counts();
      await selectAndClick('actual-core-response.json',Buffer.from(JSON.stringify(data)));
      evidence.wrapperBrowser={fileBytes:Buffer.byteLength(JSON.stringify(data)),forwarded:attempts.length-before,status:responses.at(-1)?.status??null};
      assert.equal(attempts.length-before,1,'VALID_CORE_RESPONSE_WRAPPER_MUST_FORWARD_ORIGINAL_CIPHER');
      assert.equal(attempts.at(-1)!.bundleSha256,bundleSha256);
      if(countsBefore.receipts===1){assert.equal(responses.at(-1)?.status,409);await expect(page.getByRole('status')).toHaveText('EDGE_BUNDLE_REPLAY');assert.deepEqual(await counts(),countsBefore);}
      else assert.equal(responses.at(-1)?.status,200);
    });
    for(const boundary of [
      {name:'exact 3 MiB opaque UI boundary forwards then real crypto rejects, without SQL import',bytes:limits.bundle,forward:true},
      {name:'3 MiB plus one byte UI boundary rejects before file read or forwarding',bytes:limits.bundle+1,forward:false},
    ])await t.test(boundary.name,async()=>{
      await openPage();const before=attempts.length,countsBefore=await counts();
      await selectAndClick('UI-ONLY-INVALID-CIPHERTEXT-BOUNDARY.jwe',Buffer.alloc(boundary.bytes,65));
      const result={scope:'UI_ONLY_EXACT_FILE_BYTES_NOT_VALID_CORE_DATA_NOT_CRYPTO_ACCEPTANCE',fileBytes:boundary.bytes,fileReads:await page.evaluate(()=>(window as any).__contractFileReads),forwarded:attempts.length-before,notice:await page.getByRole('status').innerText(),status:attempts.length>before?responses.at(-1)?.status:null,sqlUnchanged:JSON.stringify(await counts())===JSON.stringify(countsBefore)};
      evidence.boundaries.push(result);
      assert.equal(result.forwarded,boundary.forward?1:0,'EXACT_UI_BYTE_LIMIT_FORWARDING');
      assert.equal(result.fileReads,boundary.forward?1:0);assert.equal(result.sqlUnchanged,true);
      if(boundary.forward){assert.equal(result.status,400);assert.equal(result.notice,'EDGE_ENVELOPE_INVALID');}
      else {assert.equal(result.notice,'EDGE_ENVELOPE_TOO_LARGE');assert.equal(result.status,null);}
    });
    evidence.network={attempts,responses};
    assert.equal(evidence.pageErrors,0);assert.deepEqual(evidence.outboundBlocked,[]);
  }finally{
    try{await browser?.close();evidence.cleanup.browser=true;}
    finally{try{await setup?.stop();evidence.cleanup.setup=true;await assertContractPortFree(setupPort);}
    finally{try{if(producer)evidence.cleanup.producer=await producer.stop();}
    finally{try{await db?.stop();if(directory)evidence.cleanup.receiver=await removeStoppedContractDirectory(directory);}
    finally{await writeFile(join(reports,phase+'-ui-evidence.json'),JSON.stringify(evidence,null,2)+'\n');}}}}
  }
});
