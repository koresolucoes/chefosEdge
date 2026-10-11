import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createPrivateKey } from 'node:crypto';
import { fictionalIssuer, fictionalSnapshot, sealFixture, differentNonce } from './support/edge-account/envelopes.js';

test('private Edge identity emits only the public RSA request; signed fictional bundle preserves IDs and PIN hash', { timeout: 30_000 }, async () => {
  const root = resolve('.data'); await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, 'edge-account-crypto-'));
  try {
    const account = await import(pathToFileURL(resolve('src/cloud/account.ts')).href);
    const issuer = await fictionalIssuer();
    const state = await account.reserveAccountDirectory({ dataDir: dir, trust: issuer.trust });
    const request = await state.createRequest();
    assert.deepEqual(Object.keys(request).sort(), ['version','edge_id','request_id','nonce','created_at','expires_at','encryption_jwk'].sort());
    assert.equal(request.version, 1); assert.equal(Buffer.from(request.nonce, 'base64url').length, 32);
    assert.equal(request.encryption_jwk.kty, 'RSA'); assert.equal(request.encryption_jwk.e, 'AQAB');
    assert.ok(!('d' in request.encryption_jwk));
    const key = JSON.parse(await readFile(join(dir, 'edge-private', 'identity.json'), 'utf8'));
    assert.ok(createPrivateKey({ key: key.private_jwk, format: 'jwk' }).asymmetricKeyDetails!.modulusLength! >= 3072);
    const fixture = await fictionalSnapshot(request, issuer.trust.storeId);
    const bundle = await sealFixture(issuer, request, fixture.snapshot);
    const verified = await state.verifyBundle(bundle);
    assert.deepEqual(verified.snapshot, fixture.snapshot);
    assert.equal(verified.snapshot.employees[0].pin.hash, fixture.snapshot.employees[0].pin.hash);
    assert.equal(JSON.stringify(request).includes('scrypt:'), false);
    const reopened = await account.reserveAccountDirectory({ dataDir: dir, trust: issuer.trust });
    assert.equal((await reopened.createRequest()).edge_id, request.edge_id);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
