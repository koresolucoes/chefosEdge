import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {generateKeyPairSync} from 'node:crypto';
import {access,mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {createConnection} from 'node:net';

const exec=promisify(execFile);
async function connected(port:number):Promise<boolean>{return new Promise(accept=>{const s=createConnection({host:'127.0.0.1',port});let done=false;const end=(v:boolean)=>{if(done)return;done=true;s.destroy();accept(v);};s.once('connect',()=>end(true));s.once('error',()=>end(false));s.once('timeout',()=>end(false));s.setTimeout(300);});}
async function invoke(file:string,args:string[]){
  const child=spawn(process.execPath,['--import','tsx',file,...args],{windowsHide:true,stdio:['pipe','pipe','pipe']});
  let stdout='',stderr='';child.stdout.on('data',c=>stdout+=c);child.stderr.on('data',c=>stderr+=c);
  child.stdin.on('error',()=>{});child.stdin.end();
  const exit=await new Promise<number|null>((accept,reject)=>{const timer=setTimeout(()=>{child.stdin.end();reject(new Error('ACCOUNT_ENTRY_TIMEOUT'));},120_000);child.once('error',e=>{clearTimeout(timer);reject(e);});child.once('close',code=>{clearTimeout(timer);accept(code);});});
  assert.ok(!stdout.includes('postgresql://')&&!stderr.includes('postgresql://')&&!stdout.includes('scrypt:'),'entry point must not print private material');
  return{exit,stdout,stderr};
}
async function inputs(){
  await mkdir(resolve('.data'),{recursive:true});
  const support=await mkdtemp(resolve('.data/account-entry-input-'));
  const directory=await mkdtemp(resolve('.data/edge-account-entry-'));
  const publicKey=generateKeyPairSync('ed25519').publicKey.export({format:'jwk'});
  const trust=join(support,'trusted-public-key.json');
  await writeFile(trust,JSON.stringify({issuer:'https://core.entry.fixture.invalid',kid:'ENTRY-FICTITIOUS-ONLY',storeId:'66000000-0000-4000-8000-000000000001',signingPublicJwk:publicKey}));
  return{support,directory,trust};
}
async function verifyStopped(directory:string){
  const cluster=join(directory,'postgres');
  if(await access(join(cluster,'PG_VERSION')).then(()=>true,()=>false)){
    const binary=await import('@embedded-postgres/'+(process.platform==='win32'?'windows-':'linux-')+process.arch);
    let stopped=false;try{await exec(binary.pg_ctl,['-D',cluster,'status'],{windowsHide:true,timeout:5000});}catch(e){stopped=(e as {code?:number}).code===3;}
    assert.ok(stopped,'only the owned cluster must be stopped before data removal');
  }
  for(const port of [55493,4820,4821,4822,4823,4824])assert.equal(await connected(port),false,'entry fixture port must be free');
}
const entries=[['source-main','src/server.ts'],['compiled-main','dist/src/server.js'],['source-command','scripts/edge-account.ts'],['compiled-command','dist/scripts/edge-account.js']] as const;
for(const [kind,file] of entries){
  test(kind+' main entry opt-in account mode handles desktop EOF before readiness and preserves unbound data without seeding',{timeout:150_000},async()=>{
    for(const p of [55493,4820,4821,4822,4823,4824])assert.equal(await connected(p),false,'fixture ports reserved before starting');
    const input=await inputs();
    try{
      const commandArgs = kind.endsWith('command') ? ['serve','--desktop','--trust='+input.trust,'--data-dir='+input.directory,'--db-port=55493','--base-port=4820','--database=chefos_edge_test_account_entry'] : ['--desktop','--account-trust='+input.trust,'--data-dir='+input.directory,'--db-port=55493','--port-base=4820','--database=chefos_edge_test_account_entry'];
      const r=await invoke(resolve(file),commandArgs);
      assert.equal(r.exit,0,'account mode should start and stop through the main entry instead of rejecting its explicit flag');
      const messages=r.stdout.trim().split(/\r?\n/).map(l=>JSON.parse(l));
      assert.deepEqual(messages.map(m=>m.status),['ready','stopped']);
      assert.equal(messages[0].classification,'CLOUD_ACCOUNT_LOCAL_BOOTSTRAP');
      assert.equal(messages[0].setupUrl,'https://localhost:4824/edge/setup');
      assert.equal(messages[0].account.mode,'unbound');
      await access(join(input.directory,'settings.json'));
      await access(join(input.directory,'edge-account-reservation.json'));
      await access(join(input.directory,'postgres','PG_VERSION'));
      assert.equal(await access(join(input.directory,'pilot-access.json')).then(()=>true,()=>false),false,'account mode must never seed a synthetic pilot');
      await verifyStopped(input.directory);
    }finally{await verifyStopped(input.directory);await rm(input.directory,{recursive:true,force:true});await rm(input.support,{recursive:true,force:true});}
  });
}
test('account opt-in missing explicit new directory/database fails before creating a keystore or database',async()=>{
  const input=await inputs();
  try{
    const r=await invoke(resolve('src/server.ts'),['--account-trust='+input.trust]);
    assert.equal(r.exit,1);assert.equal(r.stderr.trim(),'EDGE_ACCOUNT_ARGUMENTS_REQUIRED');
    assert.equal(await access(join(input.directory,'settings.json')).then(()=>true,()=>false),false);
  }finally{await rm(input.directory,{recursive:true,force:true});await rm(input.support,{recursive:true,force:true});}
});
