import { z } from 'zod';

export class EdgeAccountError extends Error {
  constructor(readonly code: string, readonly statusCode = 400) { super(code); this.name = 'EdgeAccountError'; }
}
// Core caps UTF-8 snapshot JSON at 2 MiB and compact JWE at 3 MiB.
// Decrypted plaintext is the base64url-expanded signed JWT, not snapshot JSON.
export const limits = { bundle: 3 * 1024 * 1024, plaintext: 3 * 1024 * 1024, snapshot: 2 * 1024 * 1024, members: 1000, request: 8192 } as const;
const uuid = z.uuid();
export const utc = z.iso.datetime({ offset: false });
const revision = z.number().int().positive().max(2_147_483_647);
const text = (n: number) => z.string().min(1).max(n);
const canonical = (n: number) => z.string().regex(/^[A-Za-z0-9_-]+$/).refine(s => Buffer.from(s, 'base64url').length === n && Buffer.from(s, 'base64url').toString('base64url') === s);
export const publicRsa = z.object({ kty: z.literal('RSA'), n: text(1400), e: z.literal('AQAB') }).strict();
export const requestSchema = z.object({ version: z.literal(1), edge_id: uuid, request_id: uuid, nonce: canonical(32), created_at: utc, expires_at: utc, encryption_jwk: publicRsa }).strict();
export const trustSchema = z.object({ issuer: z.url(), kid: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/), storeId: uuid, signingPublicJwk: z.object({ kty: z.literal('OKP'), crv: z.literal('Ed25519'), x: canonical(32) }).strict() }).strict();
export type EdgeTrust = z.infer<typeof trustSchema>;
export type BootstrapRequest = z.infer<typeof requestSchema>;
const permissions = z.array(text(120)).max(1000);
export const snapshotSchema = z.object({
  version: z.literal(1), edge_id: uuid, request_id: uuid, nonce: canonical(32), issued_at: utc, import_until: utc, offline_until: utc,
  owner: z.object({ id: uuid, email: z.email().max(254), display_name: text(160).nullable(), email_verified: z.literal(true) }).strict(),
  store: z.object({ id: uuid, owner_account_id: uuid, name: text(120), company_name: text(160), timezone: text(100) }).strict(),
  roles: z.array(z.object({ id: uuid, store_id: uuid, name: text(160), permissions, denied_permissions: permissions, revision }).strict()).max(limits.members),
  employees: z.array(z.object({ id: uuid, person_id: uuid, store_id: uuid, role_id: uuid, name: text(160), matricula: text(30), status: z.literal('ACTIVE'), salary_type: z.enum(['mensal','horista','freelancer']), employment_kind: z.enum(['CLT','PART_TIME','APPRENTICE','INTERMITTENT','FREELANCER','CONTRACTOR']), hire_date: z.iso.date().nullable(), termination_date: z.iso.date().nullable(), revision, pin: z.object({ hash: z.string().regex(/^scrypt:[a-f0-9]{32}:[a-f0-9]{128}$/), version: revision }).strict() }).strict()).max(limits.members),
}).strict();
export type EdgeSnapshot = z.infer<typeof snapshotSchema>;
export function parsed<T>(schema: z.ZodType<T>, value: unknown, code: string): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new EdgeAccountError(code); // Never include rejected input (PIN material) in errors.
  return result.data;
}
