import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {createHash,createPublicKey} from 'node:crypto';
import {chromium,expect,type Page} from '@playwright/test';
import {startAccountServer} from '../src/cloud/server.js';
import {openCloudFixture,featurePortalOrigin,cloudOrigin,type CloudFixture} from './support/account-onboarding/browser-cloud-fixture.js';
import {openFeaturePortal} from './support/account-onboarding/browser-feature-portal.js';
import {browserPorts,captureBrowserCluster,stopOwnedBrowserCluster,captureBrowserSources,browserAccountCounts,type BrowserClusterOwnership} from './support/account-onboarding/browser-isolation.js';

/** Actual Core/Edge APIs, TLS, PG and official Angular UIs. Only Auth is fictitious. */
test('official Portal exports actual Core JWE, Edge imports downloaded file, WEB PIN punch survives offline native restart',{timeout:240_000},async()=>{
  const base=resolve('test-results/account-onboarding/fixes/final-authorized/browser/integrated-green');await mkdir(base,{recursive:true});
  const reports=await mkdtemp(join(base,'browser-diagnostic-'));
  await mkdir(resolve('.data'),{recursive:true});const directory=await mkdtemp(resolve('.data/edge-account-final-d-integrated-'));
  let cloud:CloudFixture|undefined,feature:Awaited<ReturnType<typeof openFeaturePortal>>|undefined,edge:Awaited<ReturnType<typeof startAccountServer>>|undefined,browser:Awaited<ReturnType<typeof chromium.launch>>|undefined,page:Page|undefined;
  const evidence:any={classification:'FICTITIOUS_AUTH_LOCAL_CORE_EDGE_REAL_HTTPS_PG_OFFICIAL_UI_NOT_TESTE_MATRIZ',revisionGate:'DIAGNOSTIC_ONLY_UNTIL_PARENT_RERUNS_AFTER_PARALLEL_FIXES',completed:false,steps:[],network:[],outsideLoopback:[],pageErrors:0,cloudDisabled:false,coreOrEdgeApiInterceptions:0,cleanup:{browser:false,feature:false,cloud:false,edge:false}};
  let ownership:BrowserClusterOwnership|undefined,originalFailure:unknown;
  evidence.sourceBefore=await captureBrowserSources();evidence.nativeShutdowns=[];
  try{
    cloud=await openCloudFixture();feature=await openFeaturePortal(cloud);evidence.officialRuntimeHashes=feature.hashes;
    evidence.featureBuild={manifestPath:join(feature.stage,'manifest.json'),sourceSnapshotSha256:feature.manifest.source.sha256,liveSourceMatchesAtBuildEnd:feature.manifest.source.liveSourceMatchesAtBuildEnd,fontPacks:feature.manifest.fonts.packs};
    const options={dataDir:directory,trust:cloud.trust,dbPort:browserPorts.edgeDb,databaseName:'chefos_edge_test_account_integrated_browser',ports:browserPorts.edge};
    edge=await startAccountServer(options);ownership=await captureBrowserCluster(edge.database,directory,browserPorts.edgeDb);
    browser=await chromium.launch({headless:true,executablePath:'C:/Users/Kores/AppData/Local/ms-playwright/chromium-1248/chrome-win64/chrome.exe'});evidence.browserVersion=browser.version();
    const context=await browser.newContext({ignoreHTTPSErrors:true,serviceWorkers:'block',acceptDownloads:true,viewport:{width:1440,height:1000}});
    await context.route('**/*',async route=>{
      const u=new URL(route.request().url());
      if(['data:','blob:'].includes(u.protocol))return route.continue();
      if(!['localhost','127.0.0.1','[::1]'].includes(u.hostname)){evidence.outsideLoopback.push(u.origin);return route.abort('blockedbyclient');}
      if(evidence.cloudDisabled&&['4890','4891','4892','4893'].includes(u.port))return route.abort('blockedbyclient');
      return route.continue(); // Never fulfill, replace or mock a Core/Edge API.
    });
    context.on('page',p=>p.on('pageerror',()=>evidence.pageErrors++));
    context.on('response',r=>{const u=new URL(r.url());if(u.pathname.startsWith('/v1/')||u.pathname.startsWith('/edge/setup/'))evidence.network.push({origin:u.origin,path:u.pathname,method:r.request().method(),status:r.status()});});
    const setup=await context.newPage();page=setup;await setup.goto(edge.setupUrl);
    await expect(setup.getByText('Não vinculado. Nenhum funcionário foi importado.')).toBeVisible();
    const downloadRequest=setup.waitForEvent('download');await setup.getByRole('button',{name:'Baixar solicitação pública'}).click();
    const publicDownload=await downloadRequest,requestPath=join(reports,'public-request.json');await publicDownload.saveAs(requestPath);
    const request=JSON.parse(await readFile(requestPath,'utf8'));assert.equal('d' in request.encryption_jwk,false);assert.equal(createPublicKey({key:request.encryption_jwk,format:'jwk'}).asymmetricKeyDetails?.modulusLength,3072);
    evidence.steps.push('Edge assistant downloaded public RSA request; private recipient key remained local');

    const management=await context.newPage();page=management;await management.goto(featurePortalOrigin+'/settings?tab=edge');
    const workspace=management.locator('app-core-edge-bootstrap');
    await expect(workspace.getByRole('heading',{name:'Servidor Edge',exact:true})).toBeVisible();
    await expect(management.locator('.material-symbols-outlined').first()).toHaveCSS('font-family',/Material Symbols Outlined/);
    evidence.loadedFonts=await management.evaluate(async()=>{
      const families=[['Material Symbols Outlined','hub'],['Inter','ChefOS'],['Space Grotesk','ChefOS'],['JetBrains Mono','ChefOS']],loaded=[];
      for(const [family,text] of families){const faces=await document.fonts.load('24px "'+family+'"',text);loaded.push({family,loaded:faces.some(face=>face.status==='loaded')});}
      return loaded;
    });
    assert.equal(evidence.loadedFonts.length,4);assert.equal(evidence.loadedFonts.every((font:{loaded:boolean})=>font.loaded),true,'all four official font families must actually load locally');
    await expect(workspace.locator('dd').getByText('Empresa FICTÍCIA',{exact:true})).toBeVisible();
    await expect(workspace.locator('dd').getByText('Unidade FICTÍCIA store',{exact:true})).toBeVisible();
    const authorize=workspace.getByRole('button',{name:'Autorizar vínculo e baixar bundle',exact:true});await expect(authorize).toBeDisabled();
    const exportsBefore=(await cloud.fixture.admin.query('SELECT count(*)::int n FROM core_edge_bootstrap_private.receipts')).rows[0].n;
    await management.getByLabel('Solicitação pública do Edge',{exact:true}).setInputFiles(requestPath);
    await expect(workspace.getByText('Solicitação pública validada.',{exact:true})).toBeVisible();await expect(authorize).toBeDisabled();
    assert.equal((await cloud.fixture.admin.query('SELECT count(*)::int n FROM core_edge_bootstrap_private.receipts')).rows[0].n,exportsBefore);
    await workspace.getByRole('checkbox').check();await expect(authorize).toBeEnabled();
    await management.screenshot({path:join(reports,'official-portal-confirm-fixture.png'),fullPage:true});
    const downloadBundle=management.waitForEvent('download'),bootstrapReply=management.waitForResponse(r=>new URL(r.url()).origin===cloudOrigin&&new URL(r.url()).pathname.endsWith('/edge/bootstrap')&&r.request().method()==='POST');
    await authorize.click();const bootstrap=await bootstrapReply;assert.equal(bootstrap.status(),200,'official browser POST must reach actual Core');const exportReply=await bootstrap.json();assert.equal(exportReply.version,1);assert.equal(exportReply.summary.store_id,cloud.ids.store);assert.equal(exportReply.summary.employee_count,2);assert.equal(exportReply.summary.role_count,1);assert.equal(bootstrap.headers()['x-edge-bootstrap-excluded-employees'],'2');evidence.exportSummary={httpStatus:bootstrap.status(),employees:exportReply.summary.employee_count,roles:exportReply.summary.role_count,excludedEmployees:2};
    const bundleDownload=await downloadBundle;assert.equal(bundleDownload.suggestedFilename().endsWith('.jwe'),true);
    const bundlePath=join(reports,'downloaded.jwe');await bundleDownload.saveAs(bundlePath);const bundle=await readFile(bundlePath,'utf8');
    assert.equal(bundle.startsWith('{'),false);assert.equal(bundle.split('.').length,5);
    const receipt=(await cloud.fixture.admin.query('SELECT bundle FROM core_edge_bootstrap_private.receipts WHERE request_id=$1',[request.request_id])).rows[0];
    assert.equal(bundle===receipt.bundle,true,'download is the actual persisted Core ciphertext, never manually sealed');
    const verified=await edge.account.verifyBundle(bundle);
    assert.equal(verified.snapshot.owner.id,cloud.ids.owner);assert.equal(verified.snapshot.store.owner_account_id,cloud.ids.owner);
    assert.equal(verified.snapshot.employees.length,2,'verified signed payload has the same two employees counted by the actual Core HTTP response');assert.equal(verified.snapshot.employees.every(e=>e.pin.hash===cloud!.fixture.hash&&e.pin.version===4),true);
    evidence.bundleSha256=createHash('sha256').update(bundle).digest('hex');evidence.verifierPreserved=true;evidence.subjectEqualsOwner=true;
    await expect(workspace.getByText('2 funcionários exportados',{exact:true})).toBeVisible();await expect(workspace.getByText('1 cargos',{exact:true})).toBeVisible();
    await management.screenshot({path:join(reports,'official-portal-core-export-fixture.png'),fullPage:true});
    evidence.steps.push('Official built Angular settings confirmed unit and downloaded ciphertext from actual Core TLS/PG receipt');

    page=setup;await setup.getByLabel('Bundle cifrado').setInputFiles(bundlePath);
    const setupOrigin=new URL(edge.setupUrl).origin;
    const imported=setup.waitForResponse(r=>new URL(r.url()).origin===setupOrigin&&new URL(r.url()).pathname==='/edge/setup/bundle'&&r.request().method()==='POST');
    const refreshedState=setup.waitForResponse(r=>new URL(r.url()).origin===setupOrigin&&new URL(r.url()).pathname==='/edge/setup/state'&&r.request().method()==='GET');refreshedState.catch(()=>{});
    await setup.getByRole('button',{name:'Validar e vincular'}).click();const importResponse=await imported;assert.equal(importResponse.status(),200);const importState=await importResponse.json();assert.equal(importState.mode,'bound');assert.equal(importState.store_id,cloud.ids.store);assert.equal(importState.employee_count,2);assert.equal(importState.role_count,1);
    assert.deepEqual(await browserAccountCounts(edge.database),{bindings:1,receipts:1,employees:2,punches:0},'actual HTTP import committed exactly two employees without an automatic punch');
    const stateResponse=await refreshedState;assert.equal(stateResponse.status(),200);const state=await stateResponse.json();assert.equal(state.mode,'bound');assert.equal(state.store_id,cloud.ids.store);assert.equal(state.employee_count,2);assert.equal(state.role_count,1);
    await expect(setup.getByText(/Vinculado: Empresa FICTÍCIA/)).toBeVisible();await expect(setup.locator('#binding')).toHaveText('Vinculado: Empresa FICTÍCIA / Unidade FICTÍCIA store · 2 funcionário(s), 1 cargo(s)');await expect(setup.getByText('Funcionário FICTÍCIO 1 · FIX-1')).toBeVisible();await expect(setup.getByText('Funcionário FICTÍCIO 2 · FIX-2')).toBeVisible();
    await setup.screenshot({path:join(reports,'edge-actual-core-bound-fixture.png'),fullPage:true});
    const pins=(await edge.database.adminPool.query('SELECT pin_hash,version FROM core_access_private.pins ORDER BY employee_id')).rows;
    assert.equal(pins.length,2);assert.equal(pins.every(p=>p.pin_hash===cloud!.fixture.hash&&p.version===4),true);
    const role=(await edge.database.adminPool.query('SELECT permissions,denied_permissions,revision FROM core_workforce.roles WHERE id=$1',[cloud.ids.role])).rows[0];
    assert.deepEqual(role.permissions,verified.snapshot.roles[0]!.permissions);assert.deepEqual(role.denied_permissions,['orders.create']);assert.equal(role.revision,3);
    assert.equal((await edge.database.adminPool.query('SELECT count(*)::int n FROM core_attendance.punches')).rows[0].n,0);
    await setup.getByLabel('Bundle cifrado').setInputFiles(bundlePath);const replay=setup.waitForResponse(r=>new URL(r.url()).pathname==='/edge/setup/bundle'&&r.request().method()==='POST');
    await setup.getByRole('button',{name:'Validar e vincular'}).click();assert.equal((await replay).status(),409);await expect(setup.getByRole('status')).toHaveText('EDGE_BUNDLE_REPLAY');
    assert.equal((await edge.database.adminPool.query('SELECT count(*)::int n FROM edge_account_private.receipts')).rows[0].n,1);
    evidence.steps.push('Headerless downloaded .jwe imported via actual Edge assistant; two verifier/role rows preserved, replay rejected, zero automatic punches');

    await setup.getByRole('button',{name:'Gerar pareamento de ponto'}).click();await expect(setup.locator('#pair-code')).toHaveText(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);const code=await setup.locator('#pair-code').innerText();
    const operation=await context.newPage();page=operation;await operation.goto(edge.config.operationalUrl+'/pos');
    await expect(operation.getByRole('heading',{name:'Configurar dispositivo'})).toBeVisible();
    await operation.getByLabel('Código de configuração').fill(code);await operation.getByRole('button',{name:'Ativar dispositivo'}).click();
    await operation.getByRole('button',{name:'Identificar funcionário'}).click();await operation.getByLabel('Sua Identificação').fill('FICTÍCIO 1');
    await operation.getByRole('button',{name:/Funcionário FICTÍCIO 1/}).click();
    const fixturePin='482691';for(const digit of fixturePin)await operation.getByRole('button',{name:digit,exact:true}).click();await operation.getByRole('button',{name:'OK',exact:true}).click();
    await expect(operation.getByRole('heading',{name:'Identidade confirmada'})).toBeVisible();
    const cookies=await context.cookies(edge.config.coreUrl);assert.ok(cookies.some(c=>c.name==='__Host-chefos-device'&&c.httpOnly&&c.secure&&c.sameSite==='Strict'));
    evidence.steps.push('Official offline Portal paired WEB cookie and confirmed existing fictitious PIN; no cloud device/session copied');
    await management.close();await feature.stop();feature=undefined;evidence.cleanup.feature=true;await cloud.stop();evidence.nativeShutdowns.push(...cloud.fixture.cleanupEvidence);cloud=undefined;evidence.cleanup.cloud=true;evidence.cloudDisabled=true;
    await operation.getByRole('button',{name:'Ver minha jornada',exact:true}).click();await expect(operation.getByRole('heading',{name:'Olá, Funcionário FICTÍCIO 1'})).toBeVisible();
    await operation.getByRole('button',{name:'Entrada',exact:true}).click();await operation.getByLabel('PIN para ponto').fill(fixturePin);
    const punchedReply=operation.waitForResponse(r=>new URL(r.url()).pathname==='/v1/operational/attendance/punch'&&r.request().method()==='POST');
    await operation.getByRole('dialog',{name:'Confirmar entrada'}).getByRole('button',{name:'Confirmar',exact:true}).click();
    const punched=await punchedReply;assert.equal(punched.status(),200);assert.equal((await punched.json()).action,'CLOCK_IN');
    await expect(operation.getByRole('dialog',{name:'Marcação registrada'})).toBeVisible();await operation.keyboard.press('Escape');
    await expect(operation.getByRole('button',{name:'Início do intervalo',exact:true})).toBeVisible();
    await operation.screenshot({path:join(reports,'official-offline-first-punch-fixture.png'),fullPage:true});
    const backup=await edge.backupAttendance();assert.equal(backup.receipt.count,1);evidence.steps.push('First explicit CLOCK_IN completed through actual local Core/PG/journal while cloud Core/Auth/Portal and cloud PG were stopped');
    evidence.nativeShutdowns.push(await stopOwnedBrowserCluster(()=>edge!.stop(),ownership!));edge=await startAccountServer(options);ownership=await captureBrowserCluster(edge.database,directory,browserPorts.edgeDb);
    await operation.reload();await expect(operation.getByRole('heading',{name:'Identidade confirmada'})).toBeVisible();
    await operation.getByRole('button',{name:'Ver minha jornada',exact:true}).click();await expect(operation.getByRole('heading',{name:'Olá, Funcionário FICTÍCIO 1'})).toBeVisible();await expect(operation.getByRole('button',{name:'Início do intervalo',exact:true})).toBeVisible();
    evidence.final=(await edge.database.adminPool.query(`SELECT (SELECT count(*)::int FROM core_attendance.punches) punches,(SELECT count(*)::int FROM core_workforce.employees) employees,(SELECT count(*)::int FROM edge_account_private.receipts) receipts`)).rows[0];
    assert.deepEqual(evidence.final,{punches:1,employees:2,receipts:1});assert.equal(evidence.pageErrors,0);assert.deepEqual(evidence.outsideLoopback,[]);
    evidence.steps.push('Native Edge PG and server restart retained WEB session and one punch/two employees/one import receipt, without cloud or reimport');evidence.completed=true;
  }catch(error){
    originalFailure=error;
    if(page)await writeFile(join(reports,'browser-failure-safe-dom.txt'),(await page.locator('body').innerText().catch(()=>'unavailable')).replace(/[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}/g,'[PRIVATE PAIRING REDACTED]').replace(/482691/g,'[FIXTURE PIN REDACTED]'));
    throw error;
  }finally{
    const cleanupErrors:unknown[]=[];
    try{await browser?.close();evidence.cleanup.browser=true;}catch(error){cleanupErrors.push(error);}
    try{await feature?.stop();evidence.cleanup.feature=true;}catch(error){cleanupErrors.push(error);}
    try{if(cloud){await cloud.stop();evidence.nativeShutdowns.push(...cloud.fixture.cleanupEvidence);}evidence.cleanup.cloud=true;}catch(error){cleanupErrors.push(error);}
    try{if(edge&&ownership)evidence.nativeShutdowns.push(await stopOwnedBrowserCluster(()=>edge!.stop(),ownership,true));evidence.cleanup.edge=true;}catch(error){cleanupErrors.push(error);}
    evidence.sourceAfter=await captureBrowserSources();evidence.sourcesStable=JSON.stringify(evidence.sourceBefore.files)===JSON.stringify(evidence.sourceAfter.files);evidence.cleanupConfirmed=cleanupErrors.length===0;evidence.originalFailurePreserved=originalFailure!==undefined;
    await writeFile(join(reports,'browser-integration-evidence.json'),JSON.stringify(evidence,null,2));console.log('FIXTURE diagnostic browser evidence '+join(reports,'browser-integration-evidence.json'));
    if(cleanupErrors.length&&!originalFailure)throw new AggregateError(cleanupErrors,'Browser fixture cleanup unconfirmed');
  }
});
