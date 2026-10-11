import { z } from 'zod';
import { EdgeAccountError, limits, parsed, snapshotSchema, type BootstrapRequest, type EdgeSnapshot, type EdgeTrust } from './contracts.js';

const seconds = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const claimsSchema = z.object({ iss: z.string(), aud: z.literal('chefos-edge-bootstrap'), sub: z.uuid(), jti: z.uuid(), iat: seconds, nbf: seconds, exp: seconds, snapshot: snapshotSchema }).strict();
export function validateSignedSnapshot(raw: unknown, request: BootstrapRequest, trust: EdgeTrust, phase: 'import' | 'resume' = 'import'): EdgeSnapshot {
  const claims = parsed(claimsSchema, raw, 'EDGE_CLAIMS_INVALID');
  const snapshot = claims.snapshot;
  if (Buffer.byteLength(JSON.stringify(snapshot), 'utf8') > limits.snapshot) throw new EdgeAccountError('EDGE_SNAPSHOT_TOO_LARGE');
  if (claims.sub !== snapshot.owner.id || claims.sub !== snapshot.store.owner_account_id || claims.iss !== trust.issuer || claims.jti !== request.request_id || snapshot.request_id !== request.request_id || snapshot.edge_id !== request.edge_id || snapshot.nonce !== request.nonce || snapshot.store.id !== trust.storeId) throw new EdgeAccountError('EDGE_SCOPE_MISMATCH');
  const created = Date.parse(request.created_at), requestExpiry = Date.parse(request.expires_at);
  const issued = Date.parse(snapshot.issued_at), importExpiry = Date.parse(snapshot.import_until), offline = Date.parse(snapshot.offline_until), now = Date.now();
  if (requestExpiry <= created || requestExpiry - created > 600_000 || issued < created || issued > now || issued >= requestExpiry || importExpiry <= issued || importExpiry > requestExpiry || offline <= issued || offline - issued > 28_800_000
    || claims.iat !== Math.floor(issued / 1000) || claims.nbf !== claims.iat || claims.exp !== Math.floor(offline / 1000)) throw new EdgeAccountError('EDGE_TIME_INVALID');
  if (phase === 'import' && (importExpiry <= now || claims.exp * 1000 <= now)) throw new EdgeAccountError('EDGE_BUNDLE_EXPIRED');
  if (snapshot.owner.id !== snapshot.store.owner_account_id) throw new EdgeAccountError('EDGE_REFERENCE_INVALID');
  try { new Intl.DateTimeFormat('en', { timeZone: snapshot.store.timezone }).format(); } catch { throw new EdgeAccountError('EDGE_TIMEZONE_INVALID'); }
  const unique = (v: string[]) => new Set(v.map(s => s.toLowerCase())).size === v.length;
  const uniqueMatricula = (v: string[]) => new Set(v).size === v.length;
  if (!unique(snapshot.roles.map(r => r.id)) || !unique(snapshot.roles.map(r => r.name)) || !unique(snapshot.employees.map(e => e.id)) || !unique(snapshot.employees.map(e => e.person_id)) || !uniqueMatricula(snapshot.employees.map(e => e.matricula))) throw new EdgeAccountError('EDGE_DUPLICATE_REFERENCE');
  const roles = new Set(snapshot.roles.map(r => r.id));
  for (const role of snapshot.roles) {
    if (role.store_id !== snapshot.store.id || !unique(role.permissions) || !unique(role.denied_permissions)) throw new EdgeAccountError('EDGE_REFERENCE_INVALID');
  }
  for (const employee of snapshot.employees) {
    if (employee.store_id !== snapshot.store.id || !roles.has(employee.role_id) || (employee.hire_date && employee.termination_date && employee.termination_date < employee.hire_date)) throw new EdgeAccountError('EDGE_REFERENCE_INVALID');
  }
  return snapshot;
}
export function exactHeader(header: object, expected: Record<string, string>): void {
  if (Object.keys(header).sort().join(',') !== Object.keys(expected).sort().join(',') || Object.entries(expected).some(([k,v]) => (header as any)[k] !== v)) throw new EdgeAccountError('EDGE_HEADER_INVALID');
}
export function canonicalCompact(bundle: string): void {
  if (bundle.split('.').some(segment => !/^[A-Za-z0-9_-]+$/.test(segment) || Buffer.from(segment, 'base64url').toString('base64url') !== segment)) throw new EdgeAccountError('EDGE_ENVELOPE_INVALID');
}
