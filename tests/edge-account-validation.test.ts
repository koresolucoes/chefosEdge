import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fictionalIssuer, fictionalSnapshot, sealFixture, differentNonce } from './support/edge-account/envelopes.js';

test('trusted JWS/JWE rejects forged scope, claims, headers, expiry, references and excess input before any import', { timeout: 60_000 }, async t => {
  await mkdir(resolve('.data'), { recursive: true });
  const dir = await mkdtemp(resolve('.data/edge-account-security-'));
  try {
    const { reserveAccountDirectory } = await import(pathToFileURL(resolve('src/cloud/account.ts')).href);
    const issuer = await fictionalIssuer();
    const state = await reserveAccountDirectory({ dataDir: dir, trust: issuer.trust });
    const request = await state.createRequest();
    const { snapshot } = await fictionalSnapshot(request, issuer.trust.storeId);
    const cases: { name: string; mutate?: (s: any) => void; overrides?: any }[] = [
      { name: 'issuer', overrides: { claims: { iss: 'https://attacker.invalid' } } },
      { name: 'audience', overrides: { claims: { aud: 'attacker' } } },
      { name: 'jti', overrides: { claims: { jti: snapshot.owner.id } } },
      { name: 'nonce', mutate: s => { s.nonce = differentNonce(); } },
      { name: 'edge', mutate: s => { s.edge_id = s.owner.id; } },
      { name: 'request', mutate: s => { s.request_id = s.owner.id; } },
      { name: 'foreign store', mutate: s => { s.store.id = s.owner.id; } },
      { name: 'owner reference', mutate: s => { s.store.owner_account_id = s.store.id; } },
      { name: 'role foreign tenant', mutate: s => { s.roles[0].store_id = s.owner.id; } },
      { name: 'employee foreign tenant', mutate: s => { s.employees[0].store_id = s.owner.id; } },
      { name: 'missing role', mutate: s => { s.employees[0].role_id = s.owner.id; } },
      { name: 'duplicate roles', mutate: s => { s.roles.push(s.roles[0]); } },
      { name: 'duplicate employees', mutate: s => { s.employees.push(s.employees[0]); } },
      { name: 'duplicate permissions', mutate: s => { s.roles[0].permissions.push('employee.self'); } },
      { name: 'private fields', mutate: s => { s.employees[0].cpf = 'not-exported'; } },
      { name: 'missing hash', mutate: s => { delete s.employees[0].pin.hash; } },
      { name: 'plaintext PIN', mutate: s => { s.employees[0].pin = '473829'; } },
      { name: 'bad hash', mutate: s => { s.employees[0].pin.hash = 'scrypt:bad'; } },
      { name: 'unknown kid', overrides: { header: { kid: 'ATTACKER' } } },
      { name: 'embedded signer', overrides: { header: { jwk: issuer.trust.signingPublicJwk } } },
      { name: 'remote signer URL', overrides: { header: { jku: 'https://attacker.invalid/keys' } } },
      { name: 'JWE missing cty', overrides: { jweHeader: { cty: undefined } } },
      { name: 'JWE embedded key', overrides: { jweHeader: { jwk: request.encryption_jwk } } },
      { name: 'claim extra', overrides: { claims: { admin: true } } },
      { name: 'expired grant', mutate: s => { s.offline_until = new Date(Date.now() - 1000).toISOString(); } },
      { name: 'expired import', mutate: s => { s.import_until = new Date(Date.now() - 1000).toISOString(); } },
      { name: 'server policy >8h', mutate: s => { s.offline_until = new Date(Date.parse(s.issued_at) + 28_800_001).toISOString(); } },
      { name: 'future issued', mutate: s => { s.issued_at = new Date(Date.now() + 60_000).toISOString(); } },
      { name: 'grant claim mismatch', overrides: { claims: { exp: Math.floor(Date.now() / 1000) + 8000 } } },
      { name: 'iat mismatch', overrides: { claims: { iat: 1 } } },
      { name: 'invalid timezone', mutate: s => { s.store.timezone = 'Attacker/Nonexistent'; } },
      { name: 'too many roles', mutate: s => { s.roles = Array(1001).fill(s.roles[0]); } },
    ];
    for (const entry of cases) await t.test(entry.name, async () => {
      const changed = structuredClone(snapshot); entry.mutate?.(changed);
      const bundle = await sealFixture(issuer, request, changed, entry.overrides);
      await assert.rejects(state.verifyBundle(bundle), (e: any) => /^EDGE_/.test(e.code));
    });
    await t.test('signature not pinned', async () => {
      const foreign = await fictionalIssuer();
      await assert.rejects(state.verifyBundle(await sealFixture(issuer, request, snapshot, { signingKey: foreign.keys.privateKey })));
    });
    await t.test('tampered ciphertext', async () => {
      const segments = (await sealFixture(issuer, request, snapshot)).split('.');
      segments[3] = (segments[3][0] === 'A' ? 'B' : 'A') + segments[3].slice(1);
      await assert.rejects(state.verifyBundle(segments.join('.')));
    });
    await t.test('oversized input', async () => { await assert.rejects(state.verifyBundle('A'.repeat(2_500_001))); });
    await t.test('reject self-supplied private signer config', async () => {
      const key = { ...issuer.trust.signingPublicJwk, d: 'ATTACKER' };
      await assert.rejects(reserveAccountDirectory({ dataDir: dir, trust: { ...issuer.trust, signingPublicJwk: key } }));
    });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
