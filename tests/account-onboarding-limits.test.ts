import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import {validateSignedSnapshot} from '../src/cloud/validation.js';
import {fictionalIssuer,fictionalSnapshot} from './support/edge-account/envelopes.js';

test('snapshot UTF-8 bytes have the separate Core 2 MiB ceiling even with individually valid fields',async()=>{
  const issuer=await fictionalIssuer(),now=Date.now();
  const request={version:1 as const,edge_id:randomUUID(),request_id:randomUUID(),nonce:randomBytes(32).toString('base64url'),created_at:new Date(now-1000).toISOString(),expires_at:new Date(now+60000).toISOString(),encryption_jwk:{kty:'RSA' as const,n:'public-fixture-not-used',e:'AQAB' as const}};
  const {snapshot}=await fictionalSnapshot(request,issuer.trust.storeId);
  const permissions=Array.from({length:1000},(_,i)=>'fixture.permission.'+String(i).padStart(4,'0')+'.'+'x'.repeat(85));
  snapshot.roles=Array.from({length:25},(_,i)=>({...snapshot.roles[0]!,id:randomUUID(),name:'Legal field size fixture '+i,permissions}));
  snapshot.employees[0]!.role_id=snapshot.roles[0]!.id;
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot))>2*1024*1024);
  const sec=(s:string)=>Math.floor(Date.parse(s)/1000);
  const claims={iss:issuer.trust.issuer,aud:'chefos-edge-bootstrap',sub:snapshot.owner.id,jti:request.request_id,iat:sec(snapshot.issued_at),nbf:sec(snapshot.issued_at),exp:sec(snapshot.offline_until),snapshot};
  assert.throws(()=>validateSignedSnapshot(claims,request,issuer.trust),{code:'EDGE_SNAPSHOT_TOO_LARGE'});
});
