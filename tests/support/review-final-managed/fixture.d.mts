import type pg from 'pg';
import type { AccountDatabase } from '../../../src/cloud/database.js';
import type { AccountDirectory } from '../../../src/cloud/account.js';
export interface BoundValue {
  owner: { id: string; display_name: string };
  issued_at: string;
  offline_until: string;
  request_id: string;
}
export interface ManagedFixture {
  directory: string;
  databaseName: string;
  database: AccountDatabase;
  account: AccountDirectory;
  bind(): Promise<BoundValue>;
  connect(): Promise<pg.PoolClient>;
  close(): Promise<void>;
}
export const root: string;
export const evidenceRoot: string;
export const ownPort: number;
export function evidence(id: string, facts: Record<string, string | number | boolean>): Promise<void>;
export function freePort(): Promise<void>;
export function until(predicate: () => Promise<boolean>, message: string, timeout?: number): Promise<void>;
export function managedFixture(label: string): Promise<ManagedFixture>;
export function accountContext(client: pg.PoolClient, owner: string): Promise<void>;
export function installFixtureClock(f: ManagedFixture, base: string): Promise<void>;
export function expireFixtureClock(f: ManagedFixture, base: string): Promise<void>;
