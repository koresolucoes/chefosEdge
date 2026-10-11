import https from 'node:https';
import http from 'node:http';
import type {AddressInfo} from 'node:net';

export interface ProxyOptions {
  upstream:string;
  tls:{key:Buffer;cert:Buffer};
  port?:number;
  origins:string[];
}
const hopByHop=new Set(['connection','keep-alive','proxy-authenticate','proxy-authorization','te','trailer','transfer-encoding','upgrade']);
function endError(response:http.ServerResponse,status:number,code:string) {
  if(response.headersSent){response.destroy();return;}
  response.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});
  response.end(JSON.stringify({error:{code}}));
}

/** TLS loopback front door. Core remains the authorization and business authority. */
export async function startHttpsProxy(options:ProxyOptions) {
  const target=new URL(options.upstream);
  if(target.protocol!=='http:'||!['127.0.0.1','[::1]'].includes(target.hostname)||target.username||target.password||target.pathname!=='/'||target.search||target.hash)throw new Error('EDGE_UPSTREAM_LOCAL_ONLY');
  const origins=new Set(options.origins);
  const server=https.createServer(options.tls,(request,response)=>{
    if(request.headers.origin&&!origins.has(request.headers.origin)){endError(response,403,'DEVICE_ORIGIN_INVALID');return;}
    const headers=Object.fromEntries(Object.entries(request.headers).filter(([key])=>!hopByHop.has(key.toLowerCase())));
    headers.host=target.host;
    const upstream=http.request({hostname:target.hostname,port:target.port,method:request.method,path:request.url,headers},result=>{
      for(const [name,value] of Object.entries(result.headers))if(value!==undefined&&!hopByHop.has(name.toLowerCase()))response.setHeader(name,value);
      response.statusCode=result.statusCode??502;
      result.pipe(response);
      result.once('error',()=>endError(response,502,'EDGE_UPSTREAM_UNAVAILABLE'));
    });
    upstream.once('error',()=>endError(response,503,'EDGE_UPSTREAM_UNAVAILABLE'));
    request.once('aborted',()=>upstream.destroy());
    response.once('close',()=>{if(!response.writableFinished)upstream.destroy();});
    request.pipe(upstream);
  });
  await new Promise<void>((ready,reject)=>{server.once('error',reject);server.listen(options.port??4310,'127.0.0.1',()=>{server.off('error',reject);ready();});});
  return {server,url:'https://127.0.0.1:'+(server.address() as AddressInfo).port,stop:()=>new Promise<void>((resolve,reject)=>{server.close(error=>error?reject(error):resolve());server.closeAllConnections();})};
}
