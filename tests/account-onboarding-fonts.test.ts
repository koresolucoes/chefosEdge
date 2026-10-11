import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {chromium} from '@playwright/test';
import {ensureDevelopmentTls} from '../src/runtime/tls.js';
import {openFeaturePortal} from './support/account-onboarding/feature-portal.js';
import {featurePortalOrigin,type CloudFixture} from './support/account-onboarding/cloud-fixture.js';
import {localHttps} from './support/edge-account/https.js';
import {createHash} from 'node:crypto';

/** Static/visual fixture evidence only: this test has NO Core/Edge backend. */
test('official Angular fixture actually loads official local fonts with outbound access blocked',{timeout:120_000},async()=>{
  const reports=resolve('test-results/account-onboarding/fixes/integration');await mkdir(reports,{recursive:true});
  await mkdir(resolve('.data'),{recursive:true});const directory=await mkdtemp(resolve('.data/edge-account-integrated-fonts-'));
  let feature:Awaited<ReturnType<typeof openFeaturePortal>>|undefined,browser:Awaited<ReturnType<typeof chromium.launch>>|undefined;
  const evidence:any={classification:'STATIC_OFFICIAL_ANGULAR_TLS_FONT_BYTES_AND_VISUAL_ONLY_NO_CORE_EDGE_NO_TESTE_MATRIZ',completed:false,externalRequests:[],fonts:[]};
  try{
    const tls=await ensureDevelopmentTls(join(directory,'tls'));
    const cloud={tls,fixtureIdentity:()=>({account:{id:'11111111-1111-4111-8111-111111111111',email:'fonts@explicit-fixture.invalid'}})} as unknown as CloudFixture;
    feature=await openFeaturePortal(cloud);
    browser=await chromium.launch({headless:true,executablePath:'C:/Users/Kores/AppData/Local/ms-playwright/chromium-1248/chrome-win64/chrome.exe'});
    evidence.browserVersion=browser.version();
    const context=await browser.newContext({ignoreHTTPSErrors:true,serviceWorkers:'block',viewport:{width:1440,height:1000}});
    await context.route('**/*',route=>{
      const u=new URL(route.request().url());
      if(['data:','blob:'].includes(u.protocol))return route.continue();
      if(!['localhost','127.0.0.1','[::1]'].includes(u.hostname)){evidence.externalRequests.push(u.origin);return route.abort('blockedbyclient');}
      return route.continue();
    });
    const page=await context.newPage();await page.goto(featurePortalOrigin+'/settings?tab=edge');
    const loaded=await page.evaluate(async()=>{
      const checks=[['Material Symbols Outlined','hub'],['Inter','ChefOS'],['Space Grotesk','ChefOS'],['JetBrains Mono','ChefOS']];
      const result=[];
      for(const [family,text] of checks){const faces=await document.fonts.load('24px "'+family+'"',text);result.push({family,loaded:faces.some(face=>face.status==='loaded')});}
      return result;
    });
    assert.equal(loaded.find(f=>f.family==='Material Symbols Outlined')?.loaded,true,'official Material Symbols font must actually load locally');
    assert.equal(loaded.every(f=>f.loaded),true,'all four official families must actually load locally');
    assert.deepEqual(evidence.externalRequests,[],'there must be no Google Fonts or other outbound request');
    const entries=await page.evaluate(()=>performance.getEntriesByType('resource').filter(r=>new URL(r.name).pathname.endsWith('.woff2')).map(r=>new URL(r.name).pathname));
    assert.ok(entries.length>=4,'real fonts were requested by Chromium');
    for(const path of [...new Set(entries)]){
      // TLS client uses the fixture CA and validates hostname/SAN, no global override.
      const reply=await localHttps(featurePortalOrigin+path,tls.cert);assert.equal(reply.status,200);assert.equal(reply.headers['content-type'],'font/woff2');assert.match(String(reply.headers['cache-control']),/immutable/);
      const response=await context.request.get(featurePortalOrigin+path),bytes=await response.body();
      assert.equal(bytes.subarray(0,4).toString(),'wOF2');assert.ok(bytes.length>1024,'a fake signature-only WOFF2 is not a font');
      const official=await readFile(resolve('.runtime/portal/dist',path.slice(1)));
      assert.equal(bytes.equals(official),true,'served bytes match existing official runtime fonts');
      evidence.fonts.push({path,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),caValidated:true,mime:'font/woff2'});
    }
    evidence.loaded=loaded;evidence.officialRuntimeHashes=feature.hashes;
    evidence.featureBuild={manifestPath:join(feature.stage,'manifest.json'),sourceSnapshotSha256:feature.manifest.source.sha256,liveSourceMatchesAtBuildEnd:feature.manifest.source.liveSourceMatchesAtBuildEnd,fontPacks:feature.manifest.fonts.packs};
    evidence.completed=true;
    await page.screenshot({path:join(reports,'official-local-fonts-static-fixture.png'),fullPage:true});
  }finally{
    await browser?.close();await feature?.stop();await rm(directory,{recursive:true,force:true});
    await writeFile(join(reports,'font-evidence.json'),JSON.stringify(evidence,null,2));
  }
});
