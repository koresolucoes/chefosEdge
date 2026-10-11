import https from 'node:https';
import type { IncomingHttpHeaders } from 'node:http';

/** Actual HTTPS client pinned to this fixture's certificate, no global TLS override. */
export function localHttps(url:string, ca:Buffer, options:{method?:string;headers?:Record<string,string>;body?:unknown}={}){
  return new Promise<{status:number;headers:IncomingHttpHeaders;body:string;json:()=>any}>((accept,reject)=>{
    const target=new URL(url),body=options.body===undefined?undefined:JSON.stringify(options.body);
    const request=https.request({hostname:'127.0.0.1',port:target.port,path:target.pathname+target.search,method:options.method??'GET',servername:'localhost',ca,headers:{host:target.host,...(body?{'content-type':'application/json','content-length':String(Buffer.byteLength(body))}:{}),...options.headers},timeout:10_000},response=>{
      let text='';response.on('data',c=>{text+=c;});response.once('error',reject);response.once('aborted',()=>reject(new Error('FIXTURE_HTTPS_ABORTED')));response.once('end',()=>accept({status:response.statusCode!,headers:response.headers,body:text,json:()=>JSON.parse(text)}));
    });
    request.once('error',reject);request.once('timeout',()=>request.destroy(new Error('FIXTURE_HTTPS_TIMEOUT')));request.end(body);
  });
}
