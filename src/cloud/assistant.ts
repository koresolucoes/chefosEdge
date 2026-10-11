import {createServer} from 'node:https';
import {randomBytes,createHmac,timingSafeEqual} from 'node:crypto';
import type {IncomingMessage,ServerResponse} from 'node:http';
import {z} from 'zod';
import type {AccountDirectory} from './account.js';
import {importAccountBundle,readAccountStatus,type AccountDatabase} from './database.js';
import {createInitialPairing} from './runtime.js';
import {EdgeAccountError,limits,parsed} from './contracts.js';
import {setupPage} from './setup-page.js';

export interface SetupAssistantOptions{database:AccountDatabase;account:AccountDirectory;tls:{key:Buffer;cert:Buffer};port:number;operationalOrigin:string;}
const cookieName='__Host-chefos-edge-setup';
function equal(a:string,b:string){const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&timingSafeEqual(x,y);}
function respond(response:ServerResponse,status:number,value:unknown){response.writeHead(status,{'content-type':'application/json; charset=utf-8'});response.end(JSON.stringify(value));}
async function body(request:IncomingMessage):Promise<unknown>{
  if(!/^application\/json(?:;\s*charset=utf-8)?$/i.test(request.headers['content-type']??''))throw new EdgeAccountError('EDGE_CONTENT_TYPE_REQUIRED',415);
  let bytes=0;const chunks:Buffer[]=[];
  for await(const chunk of request){const b=Buffer.from(chunk);bytes+=b.length;if(bytes>limits.bundle+1024)throw new EdgeAccountError('EDGE_ENVELOPE_TOO_LARGE',413);chunks.push(b);}
  try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));}catch{throw new EdgeAccountError('EDGE_INPUT_INVALID');}
}
/** Standalone loopback assistant. No open CORS, cloud callback, import API or arbitrary static files. */
export async function startSetupAssistant(options:SetupAssistantOptions){
  if(!Number.isInteger(options.port)||options.port<1024||options.port>65535)throw new EdgeAccountError('EDGE_SETUP_PORT_INVALID');
  const operation=new URL(options.operationalOrigin);
  if(operation.protocol!=='https:'||operation.origin!==options.operationalOrigin||operation.hostname!=='localhost')throw new EdgeAccountError('EDGE_LOCAL_ORIGINS_REQUIRED');
  const origin=`https://localhost:${options.port}`,secret=randomBytes(32);
  const csrfFor=(cookie:string)=>createHmac('sha256',secret).update(cookie).digest('base64url');
  const server=createServer({...options.tls,minVersion:'TLSv1.2'},async(request,response)=>{
    response.setHeader('cache-control','no-store');response.setHeader('referrer-policy','no-referrer');response.setHeader('x-content-type-options','nosniff');response.setHeader('x-frame-options','DENY');response.setHeader('cross-origin-resource-policy','same-origin');
    try{
      if(!['127.0.0.1','::ffff:127.0.0.1'].includes(request.socket.remoteAddress??'')||request.headers.host!==`localhost:${options.port}`||request.headers['sec-fetch-site']==='cross-site')throw new EdgeAccountError('EDGE_SETUP_HOST_FORBIDDEN',403);
      if(request.url==='/edge/setup'&&request.method==='GET'){
        if(request.headers.origin&&request.headers.origin!==origin)throw new EdgeAccountError('EDGE_SETUP_ORIGIN_FORBIDDEN',403);
        const cookie=randomBytes(32).toString('base64url'),nonce=randomBytes(24).toString('base64url');
        response.setHeader('set-cookie',`${cookieName}=${cookie}; Path=/; HttpOnly; Secure; SameSite=Strict`);
        response.setHeader('content-security-policy',`default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`);
        response.writeHead(200,{'content-type':'text/html; charset=utf-8'});response.end(setupPage(nonce,csrfFor(cookie),options.account,options.operationalOrigin));return;
      }
      const paths=new Set(['/edge/setup/state','/edge/setup/request','/edge/setup/bundle','/edge/setup/pairing']);
      if(!paths.has(request.url??'')){respond(response,404,{error:{code:'EDGE_SETUP_NOT_FOUND'}});return;}
      const mutation=request.method==='POST';
      if((mutation&&request.headers.origin!==origin)||(!mutation&&request.headers.origin&&request.headers.origin!==origin))throw new EdgeAccountError('EDGE_SETUP_ORIGIN_FORBIDDEN',403);
      const matches=(request.headers.cookie??'').split(';').map(s=>s.trim()).filter(s=>s.startsWith(cookieName+'='));const cookie=matches.length===1?matches[0].slice(cookieName.length+1):'';
      const csrf=request.headers['x-edge-csrf'];
      if(!/^[A-Za-z0-9_-]{43}$/.test(cookie)||typeof csrf!=='string'||!equal(csrf,csrfFor(cookie)))throw new EdgeAccountError('EDGE_SETUP_CSRF_FORBIDDEN',403);
      if(request.url==='/edge/setup/state'&&request.method==='GET'){respond(response,200,await readAccountStatus(options.database,options.account));return;}
      if(!mutation)throw new EdgeAccountError('EDGE_SETUP_METHOD_FORBIDDEN',405);
      const input=await body(request);
      if(request.url==='/edge/setup/request'){
        parsed(z.object({}).strict(),input,'EDGE_INPUT_INVALID');
        const request=await options.account.createRequest();response.setHeader('content-disposition',`attachment; filename="chefos-edge-request-${request.request_id}.json"`);respond(response,200,request);return;
      }
      if(request.url==='/edge/setup/bundle'){
        const data=parsed(z.object({bundle:z.string().min(1).max(limits.bundle)}).strict(),input,'EDGE_INPUT_INVALID');
        respond(response,200,await importAccountBundle(options.database,options.account,data.bundle));return;
      }
      if(request.url==='/edge/setup/pairing'){
        parsed(z.object({}).strict(),input,'EDGE_INPUT_INVALID');respond(response,200,await createInitialPairing(options.database,options.account,options.operationalOrigin));return;
      }
      throw new EdgeAccountError('EDGE_SETUP_METHOD_FORBIDDEN',405);
    }catch(e){const error=e instanceof EdgeAccountError?e:new EdgeAccountError('EDGE_SETUP_UNAVAILABLE',503);if(!response.headersSent)respond(response,error.statusCode,{error:{code:error.code}});else response.destroy();}
  });
  server.requestTimeout=15_000;server.headersTimeout=10_000;
  await new Promise<void>((ready,reject)=>{server.once('error',reject);server.listen(options.port,'127.0.0.1',()=>{server.off('error',reject);ready();});});
  return{url:origin+'/edge/setup',server,stop:()=>new Promise<void>((accept,reject)=>{server.close(e=>e?reject(e):accept());server.closeAllConnections();})};
}
