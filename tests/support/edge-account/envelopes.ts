import { randomUUID, randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { CompactEncrypt, SignJWT, exportJWK, generateKeyPair, importJWK } from 'jose';
import { pilotCoreRoot } from '../../../src/runtime/pilot-database.js';
import type { EdgeTrust } from '../../../src/cloud/contracts.js';

/** Explicit fictional offline issuer. NO online API or real account data. */
export async function fictionalIssuer() {
  const keys = await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true });
  const jwk=await exportJWK(keys.publicKey);
  if(jwk.kty!=='OKP'||jwk.crv!=='Ed25519'||!jwk.x)throw new Error('FICTIONAL_ISSUER_KEY_INVALID');
  const trust:EdgeTrust={issuer:'https://core.fixture.invalid',kid:'FICTIONAL-EDGE-ISSUER',signingPublicJwk:{kty:'OKP',crv:'Ed25519',x:jwk.x},storeId:randomUUID()};
  return {keys,trust};
}
export async function fictionalSnapshot(request: any, storeId: string) {
  const { hashPin } = await import(pathToFileURL(join(pilotCoreRoot, 'src/modules/operational-access/domain/pin.ts')).href);
  const owner = randomUUID(), role = randomUUID();
  const now = new Date();
  const pin = '473829'; // FICTITIOUS credential, not from teste/Matriz.
  return { pin, snapshot: {
    version: 1, edge_id: request.edge_id, request_id: request.request_id, nonce: request.nonce,
    issued_at: now.toISOString(), import_until: request.expires_at, offline_until: new Date(now.getTime() + 3600_000).toISOString(),
    owner: { id: owner, email: 'fictional-edge-owner@example.invalid', display_name: 'FIXTURE FICTÍCIA proprietário', email_verified: true },
    store: { id: storeId, owner_account_id: owner, name: 'FIXTURE FICTÍCIA unidade', company_name: 'FIXTURE FICTÍCIA restaurante', timezone: 'America/Sao_Paulo' },
    roles: [{ id: role, store_id: storeId, name: 'FIXTURE FICTÍCIA equipe', permissions: ['employee.self', 'timeclock.report'], denied_permissions: [], revision: 3 }],
    employees: [{ id: randomUUID(), person_id: randomUUID(), store_id: storeId, role_id: role, name: 'FIXTURE FICTÍCIA Alice', matricula: 'FIXTURE-001', status: 'ACTIVE', salary_type: 'mensal', employment_kind: 'CLT', hire_date: '2026-01-01', termination_date: null, revision: 4, pin: { hash: await hashPin(pin), version: 2 } }],
  } };
}
export async function sealFixture(issuer: Awaited<ReturnType<typeof fictionalIssuer>>, request: any, snapshot: any, overrides: { header?: any; claims?: any; signingKey?: any; jweHeader?: any } = {}) {
  const sec = (s: string) => Math.floor(Date.parse(s) / 1000);
  const jwt = await new SignJWT({ snapshot, sub: snapshot.owner.id, ...overrides.claims })
    .setProtectedHeader({ alg: 'EdDSA', kid: issuer.trust.kid, typ: 'JWT', ...overrides.header })
    .setIssuer(overrides.claims?.iss ?? issuer.trust.issuer).setAudience(overrides.claims?.aud ?? 'chefos-edge-bootstrap')
    .setJti(overrides.claims?.jti ?? request.request_id).setIssuedAt(overrides.claims?.iat ?? sec(snapshot.issued_at))
    .setNotBefore(overrides.claims?.nbf ?? sec(snapshot.issued_at)).setExpirationTime(overrides.claims?.exp ?? sec(snapshot.offline_until))
    .sign(overrides.signingKey ?? issuer.keys.privateKey);
  return new CompactEncrypt(new TextEncoder().encode(jwt))
    .setProtectedHeader({ alg: 'RSA-OAEP-256', enc: 'A256GCM', cty: 'JWT', ...overrides.jweHeader })
    .encrypt(await importJWK(request.encryption_jwk, 'RSA-OAEP-256'));
}
export function differentNonce() { return randomBytes(32).toString('base64url'); }
