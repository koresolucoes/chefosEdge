import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {X509Certificate,createPrivateKey} from 'node:crypto';
import { ensureDevelopmentTls } from '../src/runtime/tls.js';

test('development TLS generates a matching persistent certificate for loopback without changing OS trust', async () => {
  const module=await import('../src/runtime/tls.js').catch((e:NodeJS.ErrnoException)=>{if(e.code==='ERR_MODULE_NOT_FOUND')return null;throw e;});
  assert.ok(module,'Development TLS provisioning is not implemented');
  const root=resolve('.data');await mkdir(root,{recursive:true});const dir=await mkdtemp(join(root,'tls-test-'));
  try {
    const first=await module.ensureDevelopmentTls(dir);
    const certificate=new X509Certificate(first.cert);
    assert.equal(certificate.checkHost('localhost'),'localhost');
    assert.equal(certificate.checkIP('127.0.0.1'),'127.0.0.1');
    assert.ok(certificate.checkPrivateKey(createPrivateKey(first.key)));
    const second=await module.ensureDevelopmentTls(dir);
    assert.equal(new X509Certificate(second.cert).fingerprint256,certificate.fingerprint256);
    assert.equal(first.trustedForLan,false);
  } finally {await rm(dir,{recursive:true,force:true});}
});
test('Windows distribution provisions TLS using its own OpenSSL/config with no external tool on PATH', async () => {
  if (process.platform !== 'win32') return;
  await mkdir(resolve('.data'), {recursive:true}); const directory = await mkdtemp(resolve('.data/tls-portable-test-'));
  const previous = process.env.PATH;
  try {
    process.env.PATH = (process.env.SystemRoot ?? 'C:/Windows') + '/System32';
    const material = await ensureDevelopmentTls(directory);
    assert.equal(new X509Certificate(material.cert).checkHost('localhost'), 'localhost');
    assert.equal(material.trustedForLan, false);
  } finally { process.env.PATH = previous; await rm(directory,{recursive:true,force:true}); }
});
