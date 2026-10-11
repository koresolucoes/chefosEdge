import test from 'node:test';
import assert from 'node:assert/strict';
import { reserveAccountDirectory, assertVerifiedBundle } from '../src/cloud/account.js';
import { fictionalIssuer, fictionalSnapshot, sealFixture } from './support/edge-account/envelopes.js';
import { fixture, removeFixture } from './support/review-files/helpers.js';

test('private filesystem changes preserve identity/restart, pending locks, WeakSet, pinned trust and strict Core headers/subject', { timeout: 90_000 }, async () => {
  const dir = await fixture();
  try {
    const issuer = await fictionalIssuer(), account = await reserveAccountDirectory({ dataDir: dir, trust: issuer.trust });
    const request = await account.createRequest(), fixtureData = await fictionalSnapshot(request, issuer.trust.storeId);
    await account.withPendingLock(async () => {
      await assert.rejects(account.createRequest(), (error: any) => error.code === 'EDGE_ACCOUNT_BUSY');
      assert.equal((await account.pendingRequest()).request_id === request.request_id, true);
    });
    const bundle = await sealFixture(issuer, request, fixtureData.snapshot), verified = await account.verifyBundle(bundle);
    assert.doesNotThrow(() => assertVerifiedBundle(verified));
    assert.throws(() => assertVerifiedBundle({ ...verified }), (error: any) => error.code === 'EDGE_UNVERIFIED_BUNDLE');
    assert.equal(Object.isFrozen(verified) && Object.isFrozen(verified.snapshot.employees[0]), true);
    assert.equal(verified.snapshot.employees[0].pin.hash === fixtureData.snapshot.employees[0].pin.hash, true);
    assert.equal(verified.snapshot.owner.id === fixtureData.snapshot.owner.id, true);
    for (const overrides of [{ header: { typ: undefined } }, { header: { jwk: issuer.trust.signingPublicJwk } }, { claims: { sub: issuer.trust.storeId } }]) {
      const rejected = await sealFixture(issuer, request, fixtureData.snapshot, overrides);
      await assert.rejects(account.verifyBundle(rejected), (error: any) => /^EDGE_/.test(error.code));
    }
    const foreign = await fictionalIssuer();
    await assert.rejects(account.verifyBundle(await sealFixture(issuer, request, fixtureData.snapshot, { signingKey: foreign.keys.privateKey })), (error: any) => /^EDGE_/.test(error.code));
    const reopened = await reserveAccountDirectory({ dataDir: dir, trust: issuer.trust });
    assert.equal(reopened.edgeId === account.edgeId && reopened.fingerprint === account.fingerprint, true);
    assert.equal((await reopened.pendingRequest()).request_id === request.request_id, true);
  } finally { await removeFixture(dir); }
});
