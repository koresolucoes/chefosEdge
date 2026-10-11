import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,rm,readFile,writeFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {chromium,expect,type Page} from '@playwright/test';
import {fictionalIssuer,fictionalSnapshot,sealFixture} from './support/edge-account/envelopes.js';
import {createHash,createPublicKey} from 'node:crypto';
import {browserPorts,captureBrowserCluster,stopOwnedBrowserCluster,captureBrowserSources,browserAccountCounts,type BrowserClusterOwnership} from './support/account-onboarding/browser-isolation.js';

/** FICTITIOUS data only. The browser forbids all non-loopback network requests. */
test('real Chromium setup downloads request, imports encrypted fixture, pairs WEB and records the first local punch with cloud blocked; restart has no duplicate', {timeout:200_000},async()=>{
  await mkdir(resolve('.data'),{recursive:true});const dir=await mkdtemp(resolve('.data/edge-account-final-d-browser-'));
  const reports=resolve('test-results/account-onboarding/fixes/final-authorized/browser/edge-green');await mkdir(reports,{recursive:true});
  let server:Awaited<ReturnType<typeof import('../src/cloud/server.js')['startAccountServer']>>|undefined,browser:Awaited<ReturnType<typeof chromium.launch>>|undefined,page:Page|undefined;const evidence:{classification:string;steps:string[];external:string[];pageErrors:string[];punches?:number;employees?:number;receipts?:number}={classification:'EXPLICIT_FICTIONAL_OFFLINE_ISSUER_NOT_TESTE_MATRIZ',steps:[],external:[],pageErrors:[]};
  let ownership:BrowserClusterOwnership|undefined,originalFailure:unknown;
  const diagnostics={completed:false,sourceBefore:await captureBrowserSources(),sourceAfter:undefined as Awaited<ReturnType<typeof captureBrowserSources>>|undefined,sourcesStable:false,coreOrEdgeApiInterceptions:0,cleanup:[] as unknown[],bundleSha256:'',import:undefined as {status:number;employeeCount:number;roleCount:number}|undefined};
  try{
    const module=await import(pathToFileURL(resolve('src/cloud/server.ts')).href) as typeof import('../src/cloud/server.js');
    const {startAccountServer}=module;
    const issuer=await fictionalIssuer(),options={dataDir:dir,trust:issuer.trust,dbPort:browserPorts.edgeDb,databaseName:'chefos_edge_test_account_browser',ports:browserPorts.edge};
    server=await startAccountServer(options);ownership=await captureBrowserCluster(server.database,dir,browserPorts.edgeDb);
    browser=await chromium.launch({headless:true,executablePath:'C:/Users/Kores/AppData/Local/ms-playwright/chromium-1248/chrome-win64/chrome.exe'});const context=await browser.newContext({ignoreHTTPSErrors:true,serviceWorkers:'block',viewport:{width:1280,height:1000}});
    await context.route('**/*',async route=>{const u=new URL(route.request().url());if(!['localhost','127.0.0.1','[::1]'].includes(u.hostname)&&!['data:','blob:'].includes(u.protocol)){evidence.external.push(u.origin);await route.abort('blockedbyclient');return;}await route.continue();});
    page=await context.newPage();page.on('pageerror',e=>evidence.pageErrors.push(e.message));await page.goto(server.setupUrl);
    await expect(page.getByText('Não vinculado. Nenhum funcionário foi importado.')).toBeVisible();
    const downloaded=page.waitForEvent('download');await page.getByRole('button',{name:'Baixar solicitação pública'}).click();const download=await downloaded,downloadPath=await download.path();assert.ok(downloadPath);const request=JSON.parse(await readFile(downloadPath,'utf8'));
    assert.equal('d' in request.encryption_jwk,false);assert.equal(createPublicKey({key:request.encryption_jwk,format:'jwk'}).asymmetricKeyDetails?.modulusLength,3072);evidence.steps.push('Assistente real baixou pedido público RSA3072, chave privada permaneceu local');
    const fixture=await fictionalSnapshot(request,issuer.trust.storeId),bundle=await sealFixture(issuer,request,fixture.snapshot);
    await page.getByLabel('Bundle cifrado').setInputFiles({name:'FICTIONAL-encrypted-response.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify({version:1,bundle,summary:{store_id:fixture.snapshot.store.id,store_name:fixture.snapshot.store.name,employee_count:1,role_count:1,offline_until:fixture.snapshot.offline_until}}))});
    diagnostics.bundleSha256=createHash('sha256').update(bundle).digest('hex');
    assert.deepEqual(await browserAccountCounts(server.database),{bindings:0,receipts:0,employees:0,punches:0});
    const setupOrigin=new URL(server.setupUrl).origin;
    const importedReply=page.waitForResponse(r=>new URL(r.url()).origin===setupOrigin&&new URL(r.url()).pathname==='/edge/setup/bundle'&&r.request().method()==='POST');
    const stateReply=page.waitForResponse(r=>new URL(r.url()).origin===setupOrigin&&new URL(r.url()).pathname==='/edge/setup/state'&&r.request().method()==='GET');stateReply.catch(()=>{});
    await page.getByRole('button',{name:'Validar e vincular'}).click();
    const imported=await importedReply;assert.equal(imported.status(),200,'actual Edge import must finish, not just dispatch the click');const importedState=await imported.json();
    assert.equal(importedState.mode,'bound');assert.equal(importedState.store_id,fixture.snapshot.store.id);assert.equal(importedState.employee_count,1);assert.equal(importedState.role_count,1);
    diagnostics.import={status:imported.status(),employeeCount:importedState.employee_count,roleCount:importedState.role_count};
    assert.deepEqual(await browserAccountCounts(server.database),{bindings:1,receipts:1,employees:1,punches:0},'HTTP 200 must correspond to a committed binding without automatic punch');
    const refreshed=await stateReply;assert.equal(refreshed.status(),200);const refreshedState=await refreshed.json();assert.equal(refreshedState.mode,'bound');assert.equal(refreshedState.store_id,fixture.snapshot.store.id);assert.equal(refreshedState.employee_count,1);assert.equal(refreshedState.role_count,1);
    await expect(page.getByText(/Vinculado: FIXTURE FICTÍCIA restaurante/)).toBeVisible();await expect(page.locator('#binding')).toHaveText('Vinculado: FIXTURE FICTÍCIA restaurante / FIXTURE FICTÍCIA unidade · 1 funcionário(s), 1 cargo(s)');await expect(page.getByText('FIXTURE FICTÍCIA Alice · FIXTURE-001')).toBeVisible();await expect(page.getByRole('status')).toHaveText('Bundle validado e unidade vinculada neste banco novo. Nenhum ponto foi registrado.');
    await page.screenshot({path:join(reports,'setup-bound-fictional.png'),fullPage:true});
    assert.equal((await server.database.adminPool.query('SELECT count(*)::int n FROM core_attendance.punches')).rows[0].n,0);evidence.steps.push('Snapshot fictício importado atomicamente, sem CLOCK_IN');
    await page.getByRole('button',{name:'Gerar pareamento de ponto'}).click();await expect(page.locator('#pair-code')).toHaveText(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);const code=await page.locator('#pair-code').innerText();
    const operation=await context.newPage();operation.on('pageerror',e=>evidence.pageErrors.push(e.message));page=operation;
    await operation.goto(server.config.operationalUrl+'/pos');await expect(operation.getByRole('heading',{name:'Configurar dispositivo'})).toBeVisible();
    await operation.getByLabel('Código de configuração').fill(code);await operation.getByRole('button',{name:'Ativar dispositivo'}).click();await operation.getByRole('button',{name:'Identificar funcionário'}).click();
    await operation.getByLabel('Sua Identificação').fill('Alice');await operation.getByRole('button',{name:/FIXTURE FICTÍCIA Alice/}).click();for(const digit of fixture.pin)await operation.getByRole('button',{name:digit,exact:true}).click();await operation.getByRole('button',{name:'OK',exact:true}).click();
    await expect(operation.getByRole('heading',{name:'Identidade confirmada'})).toBeVisible();evidence.steps.push('Portal oficial pareou WEB e confirmou o mesmo PIN fictício, OFF_SHIFT');
    const cookies=await context.cookies(server.config.coreUrl);assert.ok(cookies.some(c=>c.name==='__Host-chefos-device'&&c.httpOnly&&c.secure&&c.sameSite==='Strict'));
    await operation.getByRole('button',{name:'Ver minha jornada',exact:true}).click();await expect(operation.getByRole('heading',{name:'Olá, FIXTURE FICTÍCIA Alice'})).toBeVisible();
    await operation.getByRole('button',{name:'Entrada',exact:true}).click();await operation.getByLabel('PIN para ponto').fill(fixture.pin);
    const reply=operation.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname==='/v1/operational/attendance/punch');
    await operation.getByRole('dialog',{name:'Confirmar entrada'}).getByRole('button',{name:'Confirmar',exact:true}).click();const punched=await reply;assert.equal(punched.status(),200);assert.equal((await punched.json()).action,'CLOCK_IN');
    await expect(operation.getByRole('dialog',{name:'Marcação registrada'})).toBeVisible();await operation.keyboard.press('Escape');await expect(operation.getByRole('heading',{name:'Olá, FIXTURE FICTÍCIA Alice'})).toBeVisible();await expect(operation.getByRole('button',{name:'Início do intervalo',exact:true})).toBeVisible();await operation.screenshot({path:join(reports,'point-first-punch-fictional.png'),fullPage:true});evidence.steps.push('Primeira entrada confirmada manualmente na UI, comando real Core/PostgreSQL e journal LIVE');
    const backup=await server.backupAttendance();assert.equal(backup.receipt.count,1);
    diagnostics.cleanup.push(await stopOwnedBrowserCluster(()=>server!.stop(),ownership!));server=await startAccountServer(options);ownership=await captureBrowserCluster(server.database,dir,browserPorts.edgeDb);
    await operation.reload();await expect(operation.getByRole('heading',{name:'Identidade confirmada'})).toBeVisible();await operation.getByRole('button',{name:'Ver minha jornada',exact:true}).click();await expect(operation.getByRole('heading',{name:'Olá, FIXTURE FICTÍCIA Alice'})).toBeVisible();evidence.steps.push('Restart conservou dispositivo/sessão locais e não reimportou nem registrou outra entrada');
    evidence.punches=(await server.database.adminPool.query('SELECT count(*)::int n FROM core_attendance.punches')).rows[0].n;evidence.employees=(await server.database.adminPool.query('SELECT count(*)::int n FROM core_workforce.employees')).rows[0].n;evidence.receipts=(await server.database.adminPool.query('SELECT count(*)::int n FROM edge_account_private.receipts')).rows[0].n;
    assert.equal(evidence.punches,1);assert.equal(evidence.employees,1);assert.equal(evidence.receipts,1);assert.deepEqual(evidence.external,[]);assert.deepEqual(evidence.pageErrors,[]);diagnostics.completed=true;
  }catch(e){originalFailure=e;if(page){await page.screenshot({path:join(reports,'browser-failure.png'),fullPage:true}).catch(()=>{});await writeFile(join(reports,'browser-failure-dom.txt'),(await page.locator('body').innerText().catch(()=>'unavailable')).replace(/[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}/g,'[PRIVATE PAIRING REDACTED]').replace(/473829/g,'[FIXTURE PIN REDACTED]'));}throw e;}
  finally{
    const cleanupErrors:unknown[]=[];try{await browser?.close();}catch(error){cleanupErrors.push(error);}
    try{if(server&&ownership)diagnostics.cleanup.push(await stopOwnedBrowserCluster(()=>server!.stop(),ownership,true));}catch(error){cleanupErrors.push(error);}
    diagnostics.sourceAfter=await captureBrowserSources();diagnostics.sourcesStable=JSON.stringify(diagnostics.sourceBefore.files)===JSON.stringify(diagnostics.sourceAfter.files);
    await writeFile(join(reports,'browser-evidence.json'),JSON.stringify({...evidence,diagnostics,cleanupConfirmed:cleanupErrors.length===0,originalFailurePreserved:originalFailure!==undefined},null,2));
    if(cleanupErrors.length&&!originalFailure)throw new AggregateError(cleanupErrors,'Browser fixture cleanup unconfirmed');
  }
});
