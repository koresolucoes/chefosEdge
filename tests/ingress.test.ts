import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import {once} from 'node:events';
import {ensureDevelopmentTls} from '../src/runtime/tls.js';

function get(url:string,headers:Record<string,string>={}):Promise<{status:number;headers:http.IncomingHttpHeaders;body:string}> {
  return new Promise((resolve,reject)=>{https.get(url,{rejectUnauthorized:false,headers},response=>{
    let body='';response.on('data',part=>body+=part);response.on('end',()=>resolve({status:response.statusCode!,headers:response.headers,body}));
  }).once('error',reject);});
}

test('HTTPS front door preserves the operational Origin and secure cookie response of the real HTTP upstream',async()=>{
  const module=await import('../src/runtime/ingress.js').catch((e:NodeJS.ErrnoException)=>{if(e.code==='ERR_MODULE_NOT_FOUND')return null;throw e;});
  assert.ok(module,'Local HTTPS front door is not implemented');
  const tls=await ensureDevelopmentTls('.data/tls');
  const upstream=http.createServer((request,response)=>{
    response.setHeader('set-cookie','__Host-test=fixture; Path=/; HttpOnly; Secure; SameSite=Strict');
    response.setHeader('content-type','application/json');
    response.end(JSON.stringify({origin:request.headers.origin,path:request.url}));
  });
  upstream.listen(0,'127.0.0.1');await once(upstream,'listening');
  const origin='https://localhost:4313';
  let proxy:Awaited<ReturnType<typeof module.startHttpsProxy>>|undefined;
  try {
    const address=upstream.address();assert.ok(address&&typeof address==='object');
    proxy=await module.startHttpsProxy({upstream:'http://127.0.0.1:'+address.port,tls,port:0,origins:[origin]});
    const response=await get(proxy.url+'/v1/operational/session',{Origin:origin});
    assert.equal(response.status,200);
    assert.deepEqual(JSON.parse(response.body),{origin,path:'/v1/operational/session'});
    assert.match(response.headers['set-cookie']![0],/HttpOnly; Secure; SameSite=Strict/);
  }finally{if(proxy)await proxy.stop();await new Promise<void>((resolve,reject)=>upstream.close(e=>e?reject(e):resolve()));}
});

test('HTTPS front door rejects a browser Origin that is not configured',async()=>{
  const {startHttpsProxy}=await import('../src/runtime/ingress.js');
  const tls=await ensureDevelopmentTls('.data/tls');
  let forwarded=0;
  const upstream=http.createServer((_request,response)=>{forwarded++;response.end('upstream');});
  upstream.listen(0,'127.0.0.1');await once(upstream,'listening');
  const address=upstream.address();assert.ok(address&&typeof address==='object');
  const proxy=await startHttpsProxy({upstream:'http://127.0.0.1:'+address.port,tls,port:0,origins:['https://localhost:4313']});
  try {
    const response=await get(proxy.url+'/v1/operational/session',{Origin:'https://untrusted.example'});
    assert.equal(response.status,403);assert.equal(forwarded,0);
  }finally{await proxy.stop();await new Promise<void>((resolve,reject)=>upstream.close(e=>e?reject(e):resolve()));}
});

test('HTTPS front door refuses an upstream outside loopback before opening a listener',async()=>{
  const {startHttpsProxy}=await import('../src/runtime/ingress.js');
  const tls=await ensureDevelopmentTls('.data/tls');
  await assert.rejects(async()=>{
    const proxy=await startHttpsProxy({upstream:'http://untrusted.example',tls,port:0,origins:['https://localhost:4313']});
    await proxy.stop();
  },/EDGE_UPSTREAM_LOCAL_ONLY/);
});
