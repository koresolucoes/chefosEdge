import {generateKeyPairSync} from 'node:crypto';
import {join} from 'node:path';
import type {AddressInfo} from 'node:net';
import {pathToFileURL} from 'node:url';
import {ensureDevelopmentTls} from '../../../src/runtime/tls.js';
import {securePilotFile,pilotProjectRoot} from '../../../src/runtime/pilot-database.js';
import {startHttpsProxy} from '../../../src/runtime/ingress.js';
import type {EdgeTrust} from '../../../src/cloud/contracts.js';
import {localHttps} from '../edge-account/https.js';

const coreRoot=join(pilotProjectRoot,'.runtime/onboarding/core');
const load=(path:string)=>import(pathToFileURL(join(coreRoot,path)).href);
export const cloudOrigin='https://localhost:4810';
export const featurePortalOrigin='https://localhost:4812';

/** Only explicit synthetic Auth/PG data. No env, vault or online endpoints. */
export async function openCloudFixture(){
  const [{openBootstrapFixture,fixtureAuth,fixtureIdentity,ids},{createApp}]=await Promise.all([
    load('tests/support/edge-bootstrap-fixture.ts'),load('src/app.ts'),
  ]);
  const fixture=await openBootstrapFixture();
  let app:any,proxy:Awaited<ReturnType<typeof startHttpsProxy>>|undefined;
  let forwarded=0,stopped=false;
  try{
    await fixture.allow();
    const signer=generateKeyPairSync('ed25519');
    const key=signer.publicKey.export({format:'jwk'});
    const trust:EdgeTrust={issuer:cloudOrigin,kid:'LOCAL-FICTITIOUS-CORE-INTEGRATION',storeId:ids.store,signingPublicJwk:{kty:'OKP',crv:'Ed25519',x:key.x!}};
    const tls=await ensureDevelopmentTls(join(fixture.directory,'integration-tls'));await securePilotFile(tls.keyFile);
    app=createApp(fixtureAuth,fixture.db,false,{origins:{management:featurePortalOrigin,operational:'https://localhost:4813'},edgeBootstrap:{enabled:true,issuer:cloudOrigin,kid:trust.kid,signingKey:signer.privateKey,allowStoreIds:[ids.store]}});
    app.addHook('onRequest',async()=>{forwarded++;});
    await app.listen({host:'127.0.0.1',port:0});
    proxy=await startHttpsProxy({upstream:`http://127.0.0.1:${(app.server.address() as AddressInfo).port}`,tls,port:4810,origins:[featurePortalOrigin]});
    async function stop(){if(stopped)return;stopped=true;await proxy?.stop();await app?.close();await fixture.stop();}
    return {fixture,ids,trust,tls,fixtureIdentity,get forwarded(){return forwarded;},
      async bootstrap(request:unknown,options:{actor?:'owner'|'third';storeId?:string;origin?:string;extra?:Record<string,unknown>}={}){
        return localHttps(`${cloudOrigin}/v1/stores/${options.storeId??ids.store}/edge/bootstrap`,tls.cert,{method:'POST',headers:{authorization:'Bearer fixture-'+(options.actor??'owner'),origin:options.origin??featurePortalOrigin},body:{request,...options.extra}});
      },stop};
  }catch(error){await proxy?.stop();await app?.close();await fixture.stop();throw error;}
}
export type CloudFixture=Awaited<ReturnType<typeof openCloudFixture>>;
