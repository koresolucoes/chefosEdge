import {createServer} from 'node:https';
import {startPortal} from '../../../src/portal/server.js';
import {prepareFeaturePortal} from './browser-feature-build.js';
import {cloudOrigin,featurePortalOrigin,type CloudFixture} from './browser-cloud-fixture.js';

/** Actual official runtime handlers/build; only Auth session is synthetic. */
export async function openFeaturePortal(cloud:Pick<CloudFixture,'tls'|'fixtureIdentity'>){
  const packaged=await prepareFeaturePortal();
  const {root,hashes}=packaged;
  const auth=createServer({...cloud.tls,minVersion:'TLSv1.2'},(request,response)=>{
    const origin=request.headers.origin;
    if(origin&&origin!==featurePortalOrigin){response.writeHead(403);response.end();return;}
    response.setHeader('cache-control','no-store');response.setHeader('content-type','application/json');
    response.setHeader('access-control-allow-origin',featurePortalOrigin);response.setHeader('access-control-allow-credentials','true');
    response.setHeader('access-control-allow-headers','Authorization,Content-Type,X-CSRF-Token');response.setHeader('access-control-allow-methods','GET,POST,OPTIONS');
    if(request.method==='OPTIONS'){response.writeHead(204);response.end();return;}
    const identity=cloud.fixtureIdentity('owner');
    const session={csrf_token:'explicit-local-auth-fixture-only',user:{id:identity.account.id,email:identity.account.email,aal:'aal1',is_anonymous:false,app_metadata:{principal_type:'human'},user_metadata:{name:'Proprietário FICTÍCIO — Auth fixture'}}};
    const body=request.url==='/v1/browser/session'?session:request.url==='/v1/browser/token'?{access_token:'fixture-owner',expires_in:300}:request.url==='/v1/session/context'?{principal_type:'human',account_id:identity.account.id}:null;
    response.writeHead(body?200:404);response.end(JSON.stringify(body??{error:'FIXTURE_AUTH_ROUTE_NOT_IMPLEMENTED'}));
  });
  await new Promise<void>((accept,reject)=>{auth.once('error',reject);auth.listen(4891,'127.0.0.1',accept);});
  try{
    const portal=await startPortal({root,host:'127.0.0.1',port:4892,tls:cloud.tls,config:{coreUrl:cloudOrigin,authUrl:'https://localhost:4891',managementUrl:featurePortalOrigin,operationalUrl:'https://localhost:4893'}});
    return {root,stage:packaged.stage,manifest:packaged.manifest,hashes,stop:async()=>{await portal.stop();await new Promise<void>((accept,reject)=>{auth.close(e=>e?reject(e):accept());auth.closeAllConnections();});}};
  }catch(error){await new Promise<void>(r=>{auth.close(()=>r());auth.closeAllConnections();});throw error;}
}
