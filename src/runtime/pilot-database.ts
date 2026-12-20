import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { access, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import pg from 'pg';
import { registerPilotPool, type PilotDatabase, type PilotDatabaseOptions, type PilotConnectionStrings } from './pilot-types.js';
import { securePrivatePath, secureAccountDirectory, assertPrivatePath } from '../cloud/private-files.js';

const exec = promisify(execFile);
export const pilotProjectRoot = fileURLToPath(new URL(import.meta.url.endsWith('.js') ? '../../../' : '../../', import.meta.url));
export const pilotCoreRoot = resolve(pilotProjectRoot, '.runtime/core');
const roles = { admin: 'chefos_edge_admin', migration: 'chefos_edge_migrator', runtime: 'chefos_edge_runtime' } as const;
interface Settings {
  schemaVersion: 1;
  host: '127.0.0.1';
  port: number;
  databaseName: string;
  connectionStrings: PilotConnectionStrings;
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
}

/** Files and directories share the same physical/ACL policy, with distinct modes. */
export async function securePilotFile(path: string): Promise<void> {
  await securePrivatePath(path, 'file');
}

/** Atomic private state writes. There are deliberately no credential logs. */
export async function writePilotJson(path: string, value: unknown): Promise<void> {
  await assertPrivatePath(dirname(path), { tree: true });
  await assertPrivatePath(path, { allowMissing: true });
  const temporary = path + '.' + randomBytes(8).toString('hex') + '.tmp';
  let created = false;
  try {
    await open(temporary, constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|(constants.O_NOFOLLOW??0), 0o600).then(async handle => {
      created = true;
      try { await securePilotFile(temporary); await handle.writeFile(JSON.stringify(value, null, 2) + '\n'); await handle.sync(); }
      finally { await handle.close(); }
    });
    await assertPrivatePath(dirname(path), { tree: true });
    await assertPrivatePath(path, { allowMissing: true });
    await rename(temporary, path);
    await securePilotFile(path);
  } finally {
    if (created) {
      await assertPrivatePath(temporary, { allowMissing: true });
      await unlink(temporary).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
    }
  }
}

export async function assertPilotDataDirectory(pool: pg.Pool, clusterDir: string): Promise<void> {
  await assertPrivatePath(clusterDir, { tree: true });
  // Windows PostgreSQL can report ANSI filesystem names through a UTF-8 protocol.
  // A random, relative binary-file challenge binds this connection to the exact
  // expected physical cluster without guessing encodings or trusting a broken string.
  const name = '.chefos-edge-target-' + randomBytes(16).toString('hex');
  const path = join(clusterDir, name);
  const expected = randomBytes(32);
  let created = false;
  try {
    const handle = await open(path, constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|(constants.O_NOFOLLOW??0), 0o600);
    created = true;
    try { await securePilotFile(path); await handle.writeFile(expected); await handle.sync(); }
    finally { await handle.close(); }
    await assertPrivatePath(clusterDir, { tree: true });
    const result = await pool.query('SELECT pg_read_binary_file($1::text) AS data', [name]);
    if (!Buffer.isBuffer(result.rows[0]?.data) || !expected.equals(result.rows[0].data)) throw new Error();
  } catch { throw new Error('PILOT_POSTGRES_TARGET_MISMATCH'); }
  finally { if (created) { await assertPrivatePath(path, { allowMissing: true }); await unlink(path).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; }); } }
}

function pool(connectionString: string, max = 4): pg.Pool {
  const instance = new pg.Pool({ connectionString, max, connectionTimeoutMillis: 5000, idleTimeoutMillis: 10_000 });
  // Idle socket errors must not dump credentials through an unhandled event.
  instance.on('error', () => {});
  return instance;
}

function validateSettings(settings: Settings, options: {port: number; databaseName: string}): void {
  if (settings.schemaVersion !== 1 || settings.host !== '127.0.0.1' || settings.port !== options.port || settings.databaseName !== options.databaseName) {
    throw new Error('PILOT_SETTINGS_TARGET_MISMATCH');
  }
  for (const name of ['admin', 'migration', 'runtime'] as const) {
    const url = new URL(settings.connectionStrings[name]);
    if (url.protocol !== 'postgresql:' || url.hostname !== '127.0.0.1' || url.port !== String(options.port)
      || url.pathname !== '/' + options.databaseName || url.username !== roles[name] || url.password.length < 32
      || url.search || url.hash) throw new Error('PILOT_SETTINGS_INVALID');
  }
}

export async function loadNativePostgresBinaries(): Promise<{ initdb: string; postgres: string; pg_ctl: string }> {
  if (!['win32', 'linux'].includes(process.platform) || !['x64', 'arm64'].includes(process.arch)) throw new Error('NATIVE_POSTGRES_PLATFORM_UNSUPPORTED');
  const platform = (process.platform === 'win32' ? 'windows' : 'linux') + '-' + process.arch;
  return import('@embedded-postgres/' + platform);
}

async function startPostgres(binary: string, clusterDir: string, port: number): Promise<ChildProcess> {
  const child = spawn(binary, ['-D', clusterDir, '-h', '127.0.0.1', '-p', String(port), '-c', 'fsync=on', '-c', 'unix_socket_directories='], {
    stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
  });
  try {
    await new Promise<void>((ready, reject) => {
      let output = '';
      const timer = setTimeout(() => reject(new Error('NATIVE_POSTGRES_START_TIMEOUT')), 20_000);
      const failed = (error: Error) => { clearTimeout(timer); reject(error); };
      child.once('error', failed);
      child.once('exit', code => failed(new Error('NATIVE_POSTGRES_EXIT_' + code)));
      child.stderr!.on('data', (chunk: Buffer) => {
        output = (output + chunk.toString()).slice(-8192);
        if (output.includes('database system is ready to accept connections')) { clearTimeout(timer); ready(); }
      });
    });
    return child;
  } catch (error) {
    child.kill();
    child.stderr?.destroy();
    throw error;
  }
}

async function postgresRunning(binary: string, clusterDir: string): Promise<boolean> {
  await assertPrivatePath(clusterDir, { tree: true });
  try { await exec(binary, ['-D', clusterDir, 'status'], { windowsHide: true, timeout: 5000 }); return true; }
  catch (error) {
    // pg_ctl's documented "no server running" status; other failures are not
    // proof of shutdown and must leave the resource retryable.
    if ((error as { code?: unknown }).code === 3) return false;
    throw new Error('PILOT_POSTGRES_STATUS_UNCONFIRMED');
  }
}

async function confirmChildExit(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((accept, reject) => {
    const complete = () => { clearTimeout(timer); child.removeListener('exit', complete); accept(); };
    const timer = setTimeout(() => { child.removeListener('exit', complete); reject(new Error('PILOT_POSTGRES_EXIT_UNCONFIRMED')); }, 5000);
    child.once('exit', complete);
    if (child.exitCode !== null || child.signalCode !== null) complete();
  });
}

/** Open only this local installation, migrate with its restricted login, and retain its data on stop. */
export async function openPilotDatabase(options: PilotDatabaseOptions = {}): Promise<PilotDatabase> {
  const dataDir = resolve(options.dataDir ?? join(pilotProjectRoot, '.data'));
  const port = options.port ?? 55432;
  const databaseName = options.databaseName ?? 'chefos_edge_pilot';
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || !/^chefos_edge_(pilot|test)(?:[_a-zA-Z0-9-]*)$/.test(databaseName)) {
    throw new Error('LOCAL_PILOT_DATABASE_REQUIRED');
  }
  await assertPrivatePath(dataDir, { tree: true, allowMissing: true });
  const binary = await loadNativePostgresBinaries();
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await secureAccountDirectory(dataDir);
  const lockPath = join(dataDir, '.bootstrap.lock');
  await assertPrivatePath(lockPath, { allowMissing: true });
  const lock = await open(lockPath, constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|(constants.O_NOFOLLOW??0), 0o600).catch(() => { throw new Error('PILOT_BOOTSTRAP_BUSY'); });
  const clusterDir = join(dataDir, 'postgres');
  const settingsPath = join(dataDir, 'settings.json');
  let child: ChildProcess | undefined;
  let owned = false;
  const pools: pg.Pool[] = [];
  const endedPools = new Set<pg.Pool>();
  let stopped = false, stopping: Promise<void> | undefined;
  function stop(): Promise<void> {
    if (stopped) return Promise.resolve();
    if (stopping) return stopping;
    stopping = (async () => {
      const failures: unknown[] = [];
      await Promise.all(pools.filter(instance => !endedPools.has(instance)).map(async instance => {
        try { await instance.end(); endedPools.add(instance); }
        catch (error) { failures.push(error); }
      }));
      if (failures.length) throw new Error('PILOT_POOL_SHUTDOWN_FAILED');
      if (owned) {
        if (await postgresRunning(binary.pg_ctl, clusterDir)) {
          await exec(binary.pg_ctl, ['-D', clusterDir, '-m', 'fast', '-w', '-t', '15', 'stop'], { windowsHide: true, timeout: 20_000 })
            .catch(() => { throw new Error('PILOT_POSTGRES_SHUTDOWN_FAILED'); });
        }
        if (await postgresRunning(binary.pg_ctl, clusterDir)) throw new Error('PILOT_POSTGRES_SHUTDOWN_UNCONFIRMED');
        await confirmChildExit(child);
        child?.stderr?.destroy();
      }
      stopped = true;
    })().finally(() => { stopping = undefined; });
    return stopping;
  }
  try {
    await securePilotFile(lockPath);
    let settings: Settings;
    if (await exists(settingsPath)) {
      await securePilotFile(settingsPath);
      settings = JSON.parse(await readFile(settingsPath, 'utf8'));
      validateSettings(settings, { port, databaseName });
    } else {
      if (await exists(join(clusterDir, 'PG_VERSION'))) throw new Error('PILOT_SETTINGS_MISSING_EXISTING_CLUSTER');
      const connectionStrings = Object.fromEntries((['admin', 'migration', 'runtime'] as const).map(name => {
        const url = new URL('postgresql://127.0.0.1:' + port + '/' + databaseName);
        url.username = roles[name];
        url.password = randomBytes(32).toString('hex');
        return [name, url.href];
      })) as unknown as PilotConnectionStrings;
      settings = { schemaVersion: 1, host: '127.0.0.1', port, databaseName, connectionStrings };
      await writePilotJson(settingsPath, settings);
    }
    await assertPrivatePath(dataDir, { tree: true });
    if (!await exists(join(clusterDir, 'PG_VERSION'))) {
      await mkdir(clusterDir, { recursive: true, mode: 0o700 });
      await secureAccountDirectory(clusterDir);
      const passwordPath = join(dataDir, '.init-password');
      try {
        await assertPrivatePath(passwordPath, { allowMissing: true });
        await open(passwordPath, constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|(constants.O_NOFOLLOW??0), 0o600).then(async handle => {
          try { await securePilotFile(passwordPath); await handle.writeFile(new URL(settings.connectionStrings.admin).password + '\n'); }
          finally { await handle.close(); }
        });
        await assertPrivatePath(dataDir, { tree: true });
        await exec(binary.initdb, ['-D', clusterDir, '-U', roles.admin, '--auth=scram-sha-256', '--encoding=UTF8', '--locale=C', '--pwfile=' + passwordPath], {
          windowsHide: true, timeout: 60_000, maxBuffer: 1024 * 1024,
        });
      } finally { await assertPrivatePath(passwordPath, { allowMissing: true }); await unlink(passwordPath).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; }); }
    }
    await secureAccountDirectory(clusterDir);
    if ((await readFile(join(clusterDir, 'PG_VERSION'), 'utf8')).trim() !== '17') throw new Error('PILOT_POSTGRES_VERSION_MISMATCH');
    const running = await postgresRunning(binary.pg_ctl, clusterDir);
    if (!running) { child = await startPostgres(binary.postgres, clusterDir, port); owned = true; }

    const adminUrl = new URL(settings.connectionStrings.admin);
    adminUrl.pathname = '/postgres';
    const bootstrap = pool(adminUrl.href, 1);
    pools.push(bootstrap);
    const actual = (await bootstrap.query("SELECT current_setting('port') AS port,current_setting('server_version') AS version")).rows[0];
    if (actual.port !== String(port) || !/^17\./.test(actual.version)) throw new Error('PILOT_POSTGRES_TARGET_MISMATCH');
    await assertPilotDataDirectory(bootstrap, clusterDir);
    if (!(await bootstrap.query('SELECT 1 FROM pg_database WHERE datname=$1', [databaseName])).rowCount) {
      const statement = (await bootstrap.query("SELECT format('CREATE DATABASE %I',$1::text) AS statement", [databaseName])).rows[0].statement;
      await bootstrap.query(statement);
    }
    await bootstrap.end();
    pools.pop();
    const adminPool = pool(settings.connectionStrings.admin, 2);
    pools.push(adminPool);
    const client = await adminPool.connect();
    try {
      if (!(await client.query("SELECT 1 FROM pg_roles WHERE rolname='chefos_core_runtime'")).rowCount) {
        await client.query(await readFile(join(pilotCoreRoot, 'database/bootstrap-roles.sql'), 'utf8'));
      }
      for (const name of ['migration', 'runtime'] as const) {
        if (!(await client.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [roles[name]])).rowCount) {
          const statement = (await client.query("SELECT format('CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS',$1::text,$2::text) AS statement", [roles[name], new URL(settings.connectionStrings[name]).password])).rows[0].statement;
          await client.query(statement);
        }
      }
      const runtimeAuthority = (await client.query(`SELECT rolcanlogin AND rolinherit AND NOT(rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
        AND NOT EXISTS(SELECT 1 FROM pg_auth_members m JOIN pg_roles parent ON parent.oid=m.roleid
          WHERE m.member=r.oid AND (parent.rolname<>'chefos_core_runtime' OR m.admin_option OR NOT m.inherit_option)) AS safe
        FROM pg_roles r WHERE rolname='chefos_edge_runtime'`)).rows[0];
      if (!runtimeAuthority?.safe) throw new Error('PILOT_RUNTIME_ROLE_UNSAFE');
      await client.query("SELECT set_config('chefos.migration_role',$1,false)", [roles.migration]);
      await client.query(await readFile(join(pilotCoreRoot, 'database/provision-migration-role.sql'), 'utf8'));
      await client.query('GRANT chefos_core_runtime TO chefos_edge_runtime WITH ADMIN FALSE, INHERIT TRUE, SET FALSE');
    } finally { client.release(); }
    const migrationPool = pool(settings.connectionStrings.migration, 1);
    pools.push(migrationPool);
    const { migrate } = await import(pathToFileURL(join(pilotCoreRoot, 'src/db/migrate.ts')).href);
    await migrate(migrationPool);
    await migrate(migrationPool);
    const runtimePool = pool(settings.connectionStrings.runtime);
    pools.push(runtimePool);
    const { Database } = await import(pathToFileURL(join(pilotCoreRoot, 'src/db/database.ts')).href);
    await new Database(runtimePool).ready();
    registerPilotPool(adminPool, dataDir);
    registerPilotPool(runtimePool, dataDir);
    return {
      adminPool, migrationPool, runtimePool, connectionStrings: settings.connectionStrings,
      stop,
    };
  } catch (error) {
    // Startup has no returned handle: allow one bounded retry at the same
    // resources and never substitute kill() for confirmed native shutdown.
    try { await stop(); }
    catch { try { await stop(); } catch { throw new Error('PILOT_DATABASE_CLEANUP_UNCONFIRMED'); } }
    throw error;
  } finally {
    await lock.close();
    await assertPrivatePath(lockPath);
    await unlink(lockPath);
  }
}
