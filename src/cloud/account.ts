import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, randomUUID, createHash } from 'node:crypto';
import { mkdir, open, readFile, readdir, unlink } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join, resolve, dirname, basename } from 'node:path';
import { compactDecrypt, compactVerify, importJWK } from 'jose';
import { pilotProjectRoot, securePilotFile, writePilotJson } from '../runtime/pilot-database.js';
import { EdgeAccountError, limits, parsed, requestSchema, trustSchema, type BootstrapRequest, type EdgeSnapshot, type EdgeTrust } from './contracts.js';
import { canonicalCompact, exactHeader, validateSignedSnapshot } from './validation.js';
import { secureAccountDirectory, assertPrivatePath } from './private-files.js';

export interface AccountDirectoryOptions { dataDir: string; trust: EdgeTrust; }
export interface VerifiedBundle { readonly snapshot: EdgeSnapshot; readonly request: BootstrapRequest; readonly bundle: string; readonly fingerprint: string; readonly issuer: string; }
const validated = new WeakSet<object>();
export function assertVerifiedBundle(value: VerifiedBundle): void {
  if (!validated.has(value)) throw new EdgeAccountError('EDGE_UNVERIFIED_BUNDLE');
}
export async function privateLock<T>(path: string, action: () => Promise<T>, waitMillis = 0): Promise<T> {
  const deadline=Date.now()+waitMillis;
  let file:Awaited<ReturnType<typeof open>>;
  for(;;){
    await assertPrivatePath(dirname(path), { tree: true });
    await assertPrivatePath(path, { allowMissing: true });
    try{file=await open(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|(constants.O_NOFOLLOW??0),0o600);break;}
    catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST'||Date.now()>=deadline)throw new EdgeAccountError('EDGE_ACCOUNT_BUSY',409);await new Promise(r=>setTimeout(r,50));}
  }
  try { await securePilotFile(path); return await action(); }
  finally { await file.close(); await assertPrivatePath(path); await unlink(path); }
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') { for (const child of Object.values(value)) freeze(child); Object.freeze(value); }
  return value;
}
function trustId(trust: EdgeTrust) { return createHash('sha256').update(JSON.stringify([trust.issuer, trust.kid, trust.signingPublicJwk.x, trust.storeId])).digest('hex'); }
export function assertAccountPath(path: string): string {
  const dir = resolve(path);
  if (dirname(dir).toLowerCase() !== resolve(pilotProjectRoot, '.data').toLowerCase() || !/^edge-account-[a-zA-Z0-9_-]+$/.test(basename(dir))) throw new EdgeAccountError('EDGE_NEW_RESERVED_DIRECTORY_REQUIRED');
  return dir;
}
/** Secure provisioning is explicit; this never adopts the synthetic pilot. No cloud fetch. */
export async function reserveAccountDirectory(options: AccountDirectoryOptions) {
  const dataDir = assertAccountPath(options.dataDir);
  const trust = parsed(trustSchema, options.trust, 'EDGE_TRUST_INVALID');
  const origin = new URL(trust.issuer);
  if (origin.protocol !== 'https:' || origin.origin !== trust.issuer || origin.username || origin.password) throw new EdgeAccountError('EDGE_TRUST_INVALID');
  await assertPrivatePath(dataDir, { tree: true, allowMissing: true });
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await assertPrivatePath(dataDir, { tree: true });
  const marker = join(dataDir, 'edge-account-reservation.json');
  let freshReservation = false;
  await privateLock(join(dataDir, '.edge-reserve.lock'), async () => {
    try {
      await securePilotFile(marker);
      const saved = JSON.parse(await readFile(marker, 'utf8'));
      if (saved.version !== 1 || saved.purpose !== 'CLOUD_ACCOUNT_BOOTSTRAP' || saved.trust !== trustId(trust)) throw new EdgeAccountError('EDGE_RESERVATION_MISMATCH');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const files = (await readdir(dataDir)).filter(n => n !== '.edge-reserve.lock');
      if (files.length) throw new EdgeAccountError('EDGE_NEW_RESERVED_DIRECTORY_REQUIRED');
      await writePilotJson(marker, { version: 1, purpose: 'CLOUD_ACCOUNT_BOOTSTRAP', trust: trustId(trust), installation_id: randomUUID() });
      freshReservation = true;
    }
    await secureAccountDirectory(dataDir);
  });
  const privateDir = join(dataDir, 'edge-private');
  await mkdir(privateDir, { recursive: true, mode: 0o700 }); await secureAccountDirectory(privateDir);
  const identityPath = join(privateDir, 'identity.json'), pendingPath = join(privateDir, 'pending.json');
  const identity = await privateLock(join(privateDir, '.identity.lock'), async () => {
    try {
      await securePilotFile(identityPath);
      const value = JSON.parse(await readFile(identityPath, 'utf8'));
      if (value.version !== 1 || !requestSchema.shape.edge_id.safeParse(value.edge_id).success) throw new EdgeAccountError('EDGE_KEYSTORE_INVALID');
      const key = createPrivateKey({ key: value.private_jwk, format: 'jwk' });
      if (key.asymmetricKeyType !== 'rsa' || key.asymmetricKeyDetails!.modulusLength! < 3072) throw new EdgeAccountError('EDGE_KEYSTORE_INVALID');
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (!freshReservation) throw new EdgeAccountError('EDGE_KEYSTORE_MISSING');
      const pair = generateKeyPairSync('rsa', { modulusLength: 3072, publicExponent: 65537 });
      const value = { version: 1, edge_id: randomUUID(), private_jwk: pair.privateKey.export({ format: 'jwk' }) };
      await writePilotJson(identityPath, value); return value;
    }
  });
  const publicKey = createPublicKey(createPrivateKey({ key: identity.private_jwk, format: 'jwk' })).export({ format: 'jwk' });
  const fingerprint = createHash('sha256').update(JSON.stringify([publicKey.kty, publicKey.n, publicKey.e])).digest('hex');
  function checkRequest(raw: unknown): BootstrapRequest {
    const request=parsed(requestSchema,raw,'EDGE_PENDING_INVALID');
    if(request.edge_id!==identity.edge_id || request.encryption_jwk.n!==publicKey.n || request.encryption_jwk.e!==publicKey.e
      || Date.parse(request.expires_at)<=Date.parse(request.created_at) || Date.parse(request.expires_at)-Date.parse(request.created_at)>600_000)throw new EdgeAccountError('EDGE_PENDING_INVALID');
    return request;
  }
  async function decode(bundle:string, request:BootstrapRequest, phase:'import'|'resume'):Promise<EdgeSnapshot>{
    checkRequest(request);
    if (typeof bundle !== 'string' || Buffer.byteLength(bundle) > limits.bundle || bundle.split('.').length !== 5) throw new EdgeAccountError('EDGE_ENVELOPE_INVALID');
    try {
      canonicalCompact(bundle);
      const decrypted=await compactDecrypt(bundle,await importJWK(identity.private_jwk,'RSA-OAEP-256'),{keyManagementAlgorithms:['RSA-OAEP-256'],contentEncryptionAlgorithms:['A256GCM']});
      exactHeader(decrypted.protectedHeader,{alg:'RSA-OAEP-256',enc:'A256GCM',cty:'JWT'});
      if(decrypted.plaintext.length>limits.plaintext)throw new Error();
      const jwt=new TextDecoder('utf-8',{fatal:true}).decode(decrypted.plaintext);canonicalCompact(jwt);
      const signed=await compactVerify(jwt,await importJWK(trust.signingPublicJwk,'EdDSA'),{algorithms:['EdDSA']});
      exactHeader(signed.protectedHeader,{alg:'EdDSA',kid:trust.kid,typ:'JWT'});
      return freeze(validateSignedSnapshot(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(signed.payload)),request,trust,phase));
    }catch(e){if(e instanceof EdgeAccountError)throw e;throw new EdgeAccountError('EDGE_ENVELOPE_INVALID');}
  }
  return {
    dataDir, trust, edgeId: identity.edge_id as string, fingerprint,
    async withPendingLock<T>(action:()=>Promise<T>):Promise<T>{await assertPrivatePath(dataDir,{tree:true});return privateLock(join(privateDir,'.pending.lock'),action,20_000);},
    async createRequest(): Promise<BootstrapRequest> {
      await assertPrivatePath(dataDir, { tree: true });
      return privateLock(join(privateDir, '.pending.lock'), async () => {
        const created = new Date();
        const request = parsed(requestSchema, { version: 1, edge_id: identity.edge_id, request_id: randomUUID(), nonce: randomBytes(32).toString('base64url'), created_at: created.toISOString(), expires_at: new Date(created.getTime() + 600_000).toISOString(), encryption_jwk: publicKey }, 'EDGE_REQUEST_INVALID');
        await writePilotJson(pendingPath, { version: 1, request, fingerprint, issuer: trust.issuer, store_id: trust.storeId });
        return request;
      });
    },
    async pendingRequest(): Promise<BootstrapRequest> {
      await assertPrivatePath(dataDir, { tree: true });
      await securePilotFile(pendingPath).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new EdgeAccountError('EDGE_PENDING_REQUIRED'); throw error; });
      const value = JSON.parse(await readFile(pendingPath, 'utf8').catch(() => { throw new EdgeAccountError('EDGE_PENDING_REQUIRED'); }));
      if (value.version !== 1 || value.fingerprint !== fingerprint || value.issuer !== trust.issuer || value.store_id !== trust.storeId) throw new EdgeAccountError('EDGE_PENDING_INVALID');
      return checkRequest(value.request);
    },
    /** Signature checked again on resume. Expired grants may be shown by setup but never authorized for import/effects. */
    verifyStoredReceipt(bundle:string,request:BootstrapRequest):Promise<EdgeSnapshot>{return decode(bundle,request,'resume');},
    async verifyBundle(bundle: string): Promise<VerifiedBundle> {
      const request=await this.pendingRequest(), snapshot=await decode(bundle,request,'import');
      const result=freeze({snapshot,request,bundle,fingerprint,issuer:trust.issuer});validated.add(result);return result;
    },
  };
}
export type AccountDirectory = Awaited<ReturnType<typeof reserveAccountDirectory>>;
