import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,createHash,randomBytes} from 'node:crypto';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {trustSchema} from '../src/cloud/contracts.js';
import {reserveAccountDirectory} from '../src/cloud/account.js';
import {pilotProjectRoot} from '../src/runtime/pilot-database.js';
import {assertPrivatePath} from '../src/cloud/private-files.js';
import {fictionalIssuer,fictionalSnapshot,sealFixture} from './support/edge-account/envelopes.js';

const configPath=join(pilotProjectRoot,'.runtime/onboarding/core/src/modules/edge-bootstrap/config.ts');
const signer=generateKeyPairSync('ed25519');
const storeId='10000000-0000-4000-8000-000000000001',issuer='https://localhost:4880';
const publicJwk=signer.publicKey.export({format:'jwk'});
const at128=('Ab9_-'.repeat(26)).slice(0,128);
const cases=[
  {name:'one ASCII character',kid:'A',valid:true},
  {name:'mixed case and alphabet',kid:'aZ09_-',valid:true},
  {name:'120 ASCII characters',kid:'A'.repeat(120),valid:true},
  {name:'121 ASCII characters',kid:'A'.repeat(121),valid:true},
  {name:'127 ASCII characters',kid:'A'.repeat(127),valid:true},
  {name:'128 ASCII characters',kid:at128,valid:true},
  {name:'empty',kid:'',valid:false},
  {name:'129 ASCII characters',kid:'A'.repeat(129),valid:false},
  {name:'space inside',kid:'A B',valid:false},
  {name:'leading space',kid:' A',valid:false},
  {name:'trailing space',kid:'A ',valid:false},
  {name:'dot',kid:'A.B',valid:false},
  {name:'slash',kid:'A/B',valid:false},
  {name:'equals padding',kid:'AB=',valid:false},
  {name:'non ASCII letter',kid:'Á',valid:false},
  {name:'non ASCII wide',kid:'界',valid:false},
  {name:'NUL',kid:'A\0',valid:false},
  {name:'LF',kid:'A\n',valid:false},
  {name:'CRLF',kid:'A\r\n',valid:false},
  {name:'tab',kid:'A\t',valid:false},
  {name:'Unicode line separator',kid:'A\u2028',valid:false},
];
const reports=resolve(pilotProjectRoot,'test-results/account-onboarding/fixes/final-authorized/contracts/proofs');
const phase=process.env.FINAL_CONTRACTS_PHASE??'focused';

test('actual Core deployment config and Edge trust accept the identical canonical kid alphabet and 1..128 bounds',async t=>{
  const {configureBootstrap}=await import(pathToFileURL(configPath).href);
  const results:unknown[]=[];
  for(const entry of cases)await t.test(entry.name,()=>{
    let configured:any,error:unknown;
    try{configured=configureBootstrap({enabled:true,issuer,kid:entry.kid,signingKey:signer.privateKey,allowStoreIds:[storeId]});}catch(e){error=e;}
    const parsed=trustSchema.safeParse({issuer,kid:entry.kid,storeId,signingPublicJwk:{kty:'OKP',crv:'Ed25519',x:publicJwk.x}});
    results.push({name:entry.name,length:entry.kid.length,expected:entry.valid,coreAccepted:!error,edgeAccepted:parsed.success,corePreservesLiteral:configured?.kid===entry.kid,edgePreservesLiteral:parsed.success&&parsed.data.kid===entry.kid});
    assert.equal(!error,entry.valid,'Core configureBootstrap expected canonical policy');
    if(error)assert.equal((error as Error).message,'EDGE_BOOTSTRAP_CONFIG_INVALID');
    assert.equal(parsed.success,entry.valid,'Edge trust must match actual Core canonical kid policy');
    if(entry.valid){assert.equal(configured.kid,entry.kid);assert.ok(parsed.success);assert.equal(parsed.data.kid,entry.kid,'kid is never truncated, trimmed or normalized');}
  });
  await mkdir(reports,{recursive:true});await writeFile(join(reports,phase+'-kid-parity.json'),JSON.stringify({scope:'ACTUAL_CORE_CONFIG_AND_EDGE_SCHEMA_FICTITIOUS_KEYS_NO_API_OR_IMPORT',configPath,results},null,2)+'\n');
});

test('128-character kid preserves exact pinned crypto header and still rejects altered literal, key, algorithm and JWK shape',{timeout:90_000},async t=>{
  await mkdir(join(pilotProjectRoot,'.data'),{recursive:true});
  const directory=await mkdtemp(join(pilotProjectRoot,'.data/edge-account-final-contracts-kid-'));
  try{
    const signer=await fictionalIssuer();signer.trust.kid=at128;
    const account=await reserveAccountDirectory({dataDir:directory,trust:signer.trust});
    assert.equal(account.trust.kid,at128);
    const request=await account.createRequest(),{snapshot}=await fictionalSnapshot(request,signer.trust.storeId);
    const bundle=await sealFixture(signer,request,snapshot);
    assert.equal((await account.verifyBundle(bundle)).snapshot.store.id,signer.trust.storeId);
    for(const [name,header] of [
      ['different case literal',{kid:at128.toLowerCase()}],
      ['truncated literal',{kid:at128.slice(0,120)}],
      ['padded literal',{kid:at128+' '}],
      ['embedded signer',{jwk:signer.trust.signingPublicJwk}],
      ['remote signer',{jku:'https://attacker.invalid/keys'}],
    ] as const)await t.test(name,async()=>{
      const altered=await sealFixture(signer,request,snapshot,{header});
      await assert.rejects(account.verifyBundle(altered),(error:any)=>/^EDGE_/.test(error.code));
    });
    await t.test('different Ed25519 key remains unpinned',async()=>{
      const foreign=await fictionalIssuer();
      await assert.rejects(account.verifyBundle(await sealFixture(signer,request,snapshot,{signingKey:foreign.keys.privateKey})),(e:any)=>/^EDGE_/.test(e.code));
    });
    await t.test('JWE content algorithm remains fixed',async()=>{
      await assert.rejects(account.verifyBundle(await sealFixture(signer,request,snapshot,{jweHeader:{enc:'A128GCM'}})),(e:any)=>/^EDGE_/.test(e.code));
    });
    await t.test('JWS signing algorithm remains restricted to EdDSA',async()=>{
      const hmacKey=new Uint8Array(randomBytes(32));
      const altered=await sealFixture(signer,request,snapshot,{header:{alg:'HS256'},signingKey:hmacKey});
      await assert.rejects(account.verifyBundle(altered),(e:any)=>/^EDGE_/.test(e.code));
    });
    await t.test('JWS typ remains fixed',async()=>{
      await assert.rejects(account.verifyBundle(await sealFixture(signer,request,snapshot,{header:{typ:'ATTACKER'}})),(e:any)=>/^EDGE_/.test(e.code));
    });
    await t.test('config does not accept public, RSA or P256 signers',async()=>{
      const {configureBootstrap}=await import(pathToFileURL(configPath).href);
      for(const key of [signer.keys.publicKey,generateKeyPairSync('rsa',{modulusLength:2048}).privateKey,generateKeyPairSync('ec',{namedCurve:'prime256v1'}).privateKey]){
        assert.throws(()=>configureBootstrap({enabled:true,issuer,kid:at128,signingKey:key,allowStoreIds:[storeId]}),{message:'EDGE_BOOTSTRAP_CONFIG_INVALID'});
      }
    });
    await t.test('strict Ed25519 public trust shape is unchanged',()=>{
      for(const signingPublicJwk of [
        {...signer.trust.signingPublicJwk,kty:'RSA'},
        {...signer.trust.signingPublicJwk,crv:'X25519'},
        {...signer.trust.signingPublicJwk,d:'FICTITIOUS-PRIVATE-INPUT'},
        {...signer.trust.signingPublicJwk,x:signer.trust.signingPublicJwk.x+'='},
        {...signer.trust.signingPublicJwk,x:'AAAA'},
        {...signer.trust.signingPublicJwk,alg:'HS256'},
      ])assert.equal(trustSchema.safeParse({...signer.trust,signingPublicJwk}).success,false);
    });
    await mkdir(reports,{recursive:true});await writeFile(join(reports,phase+'-kid-crypto.json'),JSON.stringify({scope:'REAL_CRYPTO_FICTITIOUS_ISSUER_NOT_CORE_EXPORT_NOT_SQL_IMPORT',kidLength:at128.length,exactLiteralPreserved:true,validCipherVerified:true,pinnedHeaderAndAlgorithmRejectionsExecuted:true,bundleSha256:createHash('sha256').update(bundle).digest('hex')},null,2)+'\n');
  }finally{
    assert.equal(resolve(directory,'..').toLowerCase(),resolve(pilotProjectRoot,'.data').toLowerCase());
    assert.match(directory.split(/[\\/]/).at(-1)!,/^edge-account-final-contracts-kid-[A-Za-z0-9_-]+$/);
    await assertPrivatePath(directory,{tree:true});await rm(directory,{recursive:true,force:false});
  }
});
