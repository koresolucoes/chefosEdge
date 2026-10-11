import type pg from 'pg';

export interface PilotDatabaseOptions {
  /** Local installation state directory; defaults to .data in the Edge project. */
  dataDir?: string;
  port?: number;
  databaseName?: string;
}

export interface PilotConnectionStrings {
  admin: string;
  migration: string;
  runtime: string;
}

export interface PilotDatabase {
  adminPool: pg.Pool;
  migrationPool: pg.Pool;
  runtimePool: pg.Pool;
  /** Private credentials. Never print or send these to a browser. */
  connectionStrings: PilotConnectionStrings;
  stop(): Promise<void>;
}

export interface PilotEmployee {
  id: string;
  name: string;
  roleId: string;
  attendanceStatus: 'OFF_SHIFT' | 'WORKING' | 'ON_BREAK';
}
export interface PilotWebPairing {
  pairingId: string;
  transport: 'WEB';
  expiresAt: string;
}
export interface PilotManifest {
  schemaVersion: 1;
  classification: 'SYNTHETIC_LOCAL_PILOT';
  createdAt: string;
  accountId: string;
  storeId: string;
  stationId: string;
  ingredientId: string;
  locationId: string;
  movementId: string;
  productId: string;
  recipeVersionId: string;
  menuId: string;
  menuVersionId: string;
  menuItemId: string;
  operationsRoleId: string;
  kdsRoleId: string;
  employees: { pdv: PilotEmployee; kds: PilotEmployee };
  web: { pdv: PilotWebPairing; kds: PilotWebPairing };
}
export interface SeedPilotOptions {
  adminPool: pg.Pool;
  runtimePool: pg.Pool;
}

const directories = new WeakMap<pg.Pool, string>();
export function registerPilotPool(pool: pg.Pool, dataDir: string): void {
  directories.set(pool, dataDir);
}
export function pilotPoolDirectory(pool: pg.Pool): string {
  const directory = directories.get(pool);
  if (!directory) throw new Error('PILOT_POOL_REQUIRED');
  return directory;
}
