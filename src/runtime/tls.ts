import {mkdir,readFile,access,chmod} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {X509Certificate,createPrivateKey} from 'node:crypto';
const execute=promisify(execFile);

/** Self-signed development material only; never installs a root certificate. */
export async function ensureDevelopmentTls(directory:string) {
  await mkdir(directory,{recursive:true,mode:0o700});
  const keyFile=join(directory,'key.pem'),certFile=join(directory,'cert.pem');
  const present=await Promise.all([keyFile,certFile].map(file=>access(file).then(()=>true,()=>false)));
  if(present[0]!==present[1])throw new Error('TLS_MATERIAL_INCOMPLETE');
  if(!present[0]) {
    const project=fileURLToPath(new URL(import.meta.url.endsWith('.js')?'../../../':'../../',import.meta.url));
    const executable=join(project,'.runtime/openssl/openssl.exe');
    const bundled=process.platform==='win32'&&await access(executable).then(()=>true,()=>false);
    const config=join(project,'.runtime/openssl/openssl.cnf');
    if(bundled)await access(config);
    await execute(bundled?executable:'openssl',['req',...(bundled?['-config',config]:[]),'-x509','-newkey','rsa:2048','-sha256','-nodes','-days','30','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost,IP:127.0.0.1,IP:::1','-keyout',keyFile,'-out',certFile],{timeout:30000,windowsHide:true});
    await chmod(keyFile,0o600);
  }
  const [key,cert]=await Promise.all([readFile(keyFile),readFile(certFile)]);
  const certificate=new X509Certificate(cert);
  if(!certificate.checkHost('localhost')||!certificate.checkPrivateKey(createPrivateKey(key)))throw new Error('TLS_MATERIAL_INVALID');
  if(Date.parse(certificate.validTo)<=Date.now())throw new Error('TLS_MATERIAL_EXPIRED');
  return {key,cert,keyFile,certFile,fingerprint:certificate.fingerprint256,trustedForLan:false as const};
}
