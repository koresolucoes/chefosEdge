import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openPilotDatabase, pilotProjectRoot } from '../src/runtime/pilot-database.js';
import { seedPilot } from '../src/runtime/pilot-seed.js';
import type { PilotDatabaseOptions } from '../src/runtime/pilot-types.js';

export interface PilotProvisionResult {
  classification: 'SYNTHETIC_LOCAL_PILOT';
  storeId: string;
  accountId: string;
  manifestPath: string;
  accessPath: string;
  settingsPath: string;
}

/** Finite local provisioning command. stop closes the server, not its durable data. */
export async function provisionPilot(options: PilotDatabaseOptions = {}): Promise<PilotProvisionResult> {
  const database = await openPilotDatabase(options);
  try {
    const manifest = await seedPilot({ adminPool: database.adminPool, runtimePool: database.runtimePool });
    const directory = resolve(options.dataDir ?? join(pilotProjectRoot, '.data'));
    return {
      classification: manifest.classification, storeId: manifest.storeId, accountId: manifest.accountId,
      manifestPath: join(directory, 'pilot-manifest.json'), accessPath: join(directory, 'pilot-access.json'), settingsPath: join(directory, 'settings.json'),
    };
  } finally { await database.stop(); }
}

function argumentsForPilot(args: string[]): PilotDatabaseOptions {
  const options: PilotDatabaseOptions = {};
  const seen = new Set<string>();
  for (const argument of args) {
    const match = /^--(data-dir|port|database)=(.+)$/.exec(argument);
    if (!match || seen.has(match[1]!)) throw new Error('PILOT_ARGUMENTS_INVALID');
    seen.add(match[1]!);
    if (match[1] === 'data-dir') options.dataDir = match[2];
    if (match[1] === 'database') options.databaseName = match[2];
    if (match[1] === 'port') {
      if (!/^[0-9]+$/.test(match[2]!)) throw new Error('PILOT_ARGUMENTS_INVALID');
      options.port = Number(match[2]);
    }
  }
  return options;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await provisionPilot(argumentsForPilot(process.argv.slice(2)));
    // Paths and public IDs only. Operators obtain private access locally, never via stdout.
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    const code = /^(PILOT_|LOCAL_PILOT_|NATIVE_POSTGRES_)[A-Z0-9_]+$/.test(message) ? message : 'PILOT_PROVISION_FAILED';
    process.stderr.write(code + '\n');
    process.exitCode = 1;
  }
}
