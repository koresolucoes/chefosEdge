import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import {cp,mkdir,mkdtemp,lstat,readFile,readdir,realpath,symlink,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {pilotProjectRoot} from '../../../src/runtime/pilot-database.js';
import {addOfficialLocalFonts} from './official-fonts.js';

const exec=promisify(execFile),digest=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex');
const inputs=['index.html','index.tsx','package.json','package-lock.json','postcss.config.cjs','tailwind.config.cjs','tsconfig.auth.json','tsconfig.json','vite.config.ts','src','public','shared','runtime'];
interface FileEvidence{path:string;bytes:number;sha256:string}
async function inventory(root:string,names:string[]):Promise<FileEvidence[]>{
  const files:FileEvidence[]=[];
  async function visit(path:string){
    const info=await lstat(join(root,path));assert.equal(info.isSymbolicLink(),false,'fixture source input must not be a link');
    if(info.isDirectory()){for(const name of (await readdir(join(root,path))).sort())await visit(path+'/'+name);}
    else{assert.ok(info.isFile());const bytes=await readFile(join(root,path));files.push({path,bytes:bytes.length,sha256:digest(bytes)});}
  }
  for(const name of names)await visit(name);return files.sort((a,b)=>a.path.localeCompare(b.path,'en'));
}

/** Fresh real Angular build from an immutable private source copy, not shared dist. */
export async function prepareFeaturePortal(){
  const worktree=join(pilotProjectRoot,'.runtime/onboarding/portal');
  const reports=join(pilotProjectRoot,'test-results/account-onboarding/fixes/final-authorized/browser/builds');await mkdir(reports,{recursive:true});
  const stage=await mkdtemp(join(reports,'feature-portal-')),source=join(stage,'source'),root=join(stage,'package');
  await mkdir(source);await mkdir(root);
  const sourceFiles=await inventory(worktree,inputs);
  for(const name of inputs)await cp(join(worktree,name),join(source,name),{recursive:true,filter:async path=>{assert.equal((await lstat(path)).isSymbolicLink(),false,'fixture copies only actual source files');return true;}});
  assert.deepEqual(await inventory(source,inputs),sourceFiles,'private source copy must match the captured revision');
  assert.deepEqual(await inventory(worktree,inputs),sourceFiles,'refuse a mixed snapshot if a parallel revision changes during copy');
  const {stdout:commit}=await exec('git',['-C',worktree,'rev-parse','HEAD'],{windowsHide:true});
  const sourceSha256=digest(JSON.stringify(sourceFiles));
  await writeFile(join(stage,'source-manifest.json'),JSON.stringify({classification:'PRIVATE_FIXTURE_SOURCE_SNAPSHOT_NOT_FINAL_PORTAL_REVISION',commit:commit.trim(),sha256:sourceSha256,files:sourceFiles},null,2));
  // Test-owned junction; target shared dependencies are never edited or installed.
  await symlink(await realpath(join(worktree,'node_modules')),join(source,'node_modules'),'junction');
  const envDir=join(stage,'empty-env'),cacheDir=join(stage,'vite-cache');await mkdir(envDir);await mkdir(cacheDir);
  const config=join(source,'fixture-vite.config.mjs');
  await writeFile(config,`import {defineConfig} from 'vite';\nimport original from './vite.config.ts';\nexport default defineConfig({...original,root:${JSON.stringify(source)},envDir:${JSON.stringify(envDir)},cacheDir:${JSON.stringify(cacheDir)},build:{...original.build,outDir:${JSON.stringify(join(root,'dist'))},emptyOutDir:true}});\n`);
  let output='';
  try{
    const result=await exec(join(pilotProjectRoot,'.runtime/node22/node.exe'),[join(source,'node_modules/vite/bin/vite.js'),'build','--config',config,'--configLoader','runner'],{cwd:source,windowsHide:true,timeout:90_000,maxBuffer:4*1024*1024});output=result.stdout+result.stderr;
  }catch(error){const result=error as {stdout?:string;stderr?:string};output=(result.stdout??'')+(result.stderr??'');throw new Error('Private official Angular fixture build failed; inspect fixture build.log');}
  finally{await writeFile(join(stage,'build.log'),output);}
  await cp(join(source,'runtime'),join(root,'runtime'),{recursive:true});
  const buildFiles=await inventory(root,['dist','runtime']);
  const fonts=await addOfficialLocalFonts(root);
  const packagedFiles=await inventory(root,['dist','runtime']);
  for(const file of buildFiles.filter(f=>f.path.endsWith('.js')||f.path.startsWith('runtime/'))){
    assert.equal(packagedFiles.find(f=>f.path===file.path)?.sha256,file.sha256,'local fonts never alter Angular JS or official runtime');
  }
  const manifest={classification:'PRIVATE_OFFICIAL_ANGULAR_FRESH_BUILD_WITH_LOCAL_VERIFIED_FONTS_NOT_FINAL_E2E_REVISION',source:{commit:commit.trim(),sha256:sourceSha256,files:sourceFiles,liveSourceMatchesAtBuildEnd:digest(JSON.stringify(await inventory(worktree,inputs)))===sourceSha256},buildFiles,fonts,files:packagedFiles};
  await writeFile(join(stage,'manifest.json'),JSON.stringify(manifest,null,2));
  const hashes:Record<string,string>={sourceSnapshot:sourceSha256,build:digest(JSON.stringify(buildFiles)),package:digest(JSON.stringify(packagedFiles))};
  for(const name of ['config.mjs','security.mjs','serve.mjs'])hashes[name]=digest(await readFile(join(root,'runtime',name)));
  return {root,stage,manifest,hashes};
}
