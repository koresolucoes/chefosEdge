import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {mkdir,readFile,writeFile,rm,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import type {PortalManifest} from '../../../src/portal/package.js';
import {pilotProjectRoot} from '../../../src/runtime/pilot-database.js';

const digest=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex');
// Already-downloaded official packs. This fixture has NO network fallback.
const packs=[
  {id:'inter',version:'5.3.0',sha256:'d26710dd38e7217484a1d47ee76c024977ec550548876f26d06ed1844af09a14'},
  {id:'space-grotesk',version:'5.3.0',sha256:'47d1b51d64ed541b7e74f38e9e682a8ff1bbfd1b68bfd7fff74ac9175058e73c'},
  {id:'jetbrains-mono',version:'5.3.0',sha256:'996fe6368a480c9ce15d4de22a2682b7c40b403718fee2b15e7272f244fd993f'},
  {id:'material-symbols-outlined',version:'5.3.8',sha256:'2c2afedc2b7e8b50a625fccc994c83b2cf05c8b23a943490e3d7d30422854705'},
];
function archiveFiles(bytes:Buffer){
  const tar=gunzipSync(bytes,{maxOutputLength:20*1024*1024}),files=new Map<string,Buffer>();
  for(let offset=0;offset+512<=tar.length;){
    const header=tar.subarray(offset,offset+512),name=header.subarray(0,100).toString().replace(/\0.*$/,'');if(!name)break;
    const size=Number.parseInt(header.subarray(124,136).toString().replace(/\0.*$/,'').trim(),8);
    assert.ok(Number.isSafeInteger(size)&&size>=0&&offset+512+size<=tar.length,'official font archive is well formed');
    if(header[156]===0||header[156]===48)files.set(name,tar.subarray(offset+512,offset+512+size));
    offset+=512+Math.ceil(size/512)*512;
  }
  return files;
}

/** Copy verified real font bytes only; never import the packaged old application. */
export async function addOfficialLocalFonts(root:string){
  const original=join(pilotProjectRoot,'.runtime/portal'),cache=join(pilotProjectRoot,'.runtime/fontsCache');
  const manifest=JSON.parse(await readFile(join(original,'manifest.json'),'utf8')) as PortalManifest;
  const originals=new Map<string,Buffer>(),verifiedPacks=[];
  for(const pack of packs){
    const bytes=await readFile(join(cache,pack.id+'-'+pack.version+'.tgz'));
    assert.equal(digest(bytes),pack.sha256,'existing official font pack SHA-256 is pinned');
    const entry=manifest.fonts.find(f=>f.name==='@fontsource-variable/'+pack.id);
    assert.ok(entry,'all four official font packs are declared');assert.equal(entry.version,pack.version);assert.equal(entry.sha256,pack.sha256);
    assert.equal('sha512-'+createHash('sha512').update(bytes).digest('base64'),entry.integrity,'official font pack SRI matches');
    const files=archiveFiles(bytes),metadata=JSON.parse(files.get('package/package.json')!.toString());
    assert.equal(metadata.name,entry.name);assert.equal(metadata.version,pack.version);assert.equal(metadata.license,'OFL-1.1');
    for(const [name,file] of files)if(name.startsWith('package/files/')&&name.endsWith('.woff2'))originals.set(name.slice('package/files/'.length),file);
    const notice=await readFile(join(original,'dist/notices',pack.id+'-LICENSE.txt'));
    assert.equal(notice.equals(files.get('package/LICENSE')!),true,'retained license matches official pack');
    await mkdir(join(root,'dist/notices'),{recursive:true});await writeFile(join(root,'dist/notices',pack.id+'-LICENSE.txt'),notice);
    verifiedPacks.push({name:entry.name,version:pack.version,sha256:pack.sha256,integrity:entry.integrity,license:'OFL-1.1',cachedOnly:true});
  }
  const selected=manifest.files.filter(f=>f.path.startsWith('dist/assets/fonts/')||/^dist\/assets\/portal-fonts-[a-f0-9]+\.css$/.test(f.path));
  assert.equal(selected.filter(f=>f.path.endsWith('.css')).length,1,'one official local font stylesheet');
  for(const file of selected){
    const bytes=await readFile(join(original,file.path));assert.equal(digest(bytes),file.sha256);assert.equal(bytes.length,file.bytes);
    if(file.path.endsWith('.woff2')){
      const name=file.path.split('/').at(-1)!.replace(/-[a-f0-9]{12}\.woff2$/,'.woff2');
      assert.equal(bytes.subarray(0,4).toString(),'wOF2');
      assert.equal(bytes.equals(originals.get(name)!),true,'runtime font bytes equal pinned official archive');
    }
    await mkdir(join(root,file.path,'..'),{recursive:true});await writeFile(join(root,file.path),bytes);
  }
  const cssEntry=selected.find(f=>f.path.endsWith('.css'))!;
  const fontCss=await readFile(join(root,cssEntry.path),'utf8');assert.equal(/https?:\/\//.test(fontCss),false,'official font CSS is entirely local');
  const fontUrl='/'+cssEntry.path.slice('dist/'.length);
  let html=await readFile(join(root,'dist/index.html'),'utf8');
  html=html.replace(/<link\b[^>]*href="https:\/\/fonts\.googleapis\.com\/[^>]*>/g,`<link rel="stylesheet" href="${fontUrl}">`)
    .replace(/<link\b[^>]*href="https:\/\/unpkg\.com\/[^>]*>\s*/g,'');
  assert.ok(html.includes(fontUrl),'official build references the local font stylesheet');
  for(const name of (await readdir(join(root,'dist/assets'))).filter(n=>n.endsWith('.css')&&n!==fontUrl.split('/').at(-1))){
    const originalCss=await readFile(join(root,'dist/assets',name),'utf8');
    // Delimit the quoted URL: Google Fonts queries contain semicolons.
    const css=originalCss.replace(/@import\s*(?:url\(\s*)?(["'])https:\/\/fonts\.googleapis\.com\/[^"']*\1\s*\)?[^;]*;/g,'')
      .replace(/url\(['"]?https:\/\/images\.unsplash\.com\/[^)]+\)/g,'none');
    assert.equal(/fonts\.(?:googleapis|gstatic)\.com/.test(css),false,'no remote font import remains');
    if(css!==originalCss){const filename='portal-offline-'+digest(css).slice(0,12)+'.css';html=html.replaceAll('/assets/'+name,'/assets/'+filename);await writeFile(join(root,'dist/assets',filename),css);await rm(join(root,'dist/assets',name));}
  }
  assert.equal(/https?:\/\/(?:fonts\.(?:googleapis|gstatic)\.com|unpkg\.com)/.test(html),false);
  await writeFile(join(root,'dist/index.html'),html);
  return {packs:verifiedPacks,files:selected,fontStylesheet:fontUrl};
}
