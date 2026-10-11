import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFile } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { pilotCoreRoot, securePilotFile, writePilotJson } from '../runtime/pilot-database.js';
import { createLocalCore, type LocalCoreOptions } from '../runtime/core-app.js';
import { privateLock, type AccountDirectory } from './account.js';
import { readAccountStatus, type AccountDatabase } from './database.js';
import { EdgeAccountError } from './contracts.js';
import { assertOfflineGrant, observeOfflineGrantClock } from './grant.js';
export { assertOfflineGrant } from './grant.js';

/** A deliberately narrow Core seam: one comment-free statement, canonical confirmations only.
 * Unsupported SQL is refused before dispatch; do not guess transaction boundaries from a permissive regex.
 * Values remain native pg parameters, so semicolons/comments in parameter data are unaffected. */
function managedBoundary(text: string): 'query' | 'commit' | 'rollback' {
  const statement = text.trim().replace(/;$/, '').trim();
  if (!statement || /;|--|\/\*/.test(statement)) throw new EdgeAccountError('EDGE_GRANT_QUERY_UNSUPPORTED', 403);
  if (/^(?:COMMIT|END)\b/i.test(statement)) {
    if (!/^(?:COMMIT|END)(?:\s+(?:WORK|TRANSACTION))?$/i.test(statement)) {
      throw new EdgeAccountError('EDGE_GRANT_QUERY_UNSUPPORTED', 403);
    }
    return 'commit';
  }
  // A two-phase prepare is another durable boundary, not an ordinary Core statement.
  if (/^PREPARE\s+TRANSACTION\b/i.test(statement)) throw new EdgeAccountError('EDGE_GRANT_QUERY_UNSUPPORTED', 403);
  return /^ROLLBACK$/i.test(statement) ? 'rollback' : 'query';
}

/** pg SQL cannot independently COMMIT from an aborting trigger. Observe on a separate Edge-only connection. */
export function attachOfflineGrantClock(database: AccountDatabase): void {
  const clockPool = new pg.Pool({ connectionString: database.connectionStrings.admin, max: 2,
    connectionTimeoutMillis: 5000, idleTimeoutMillis: 10_000 });
  clockPool.on('error', () => {});
  const wrapped = new WeakSet<pg.PoolClient>();
  database.runtimePool.on('acquire', (client: pg.PoolClient) => {
    if (wrapped.has(client)) return;
    wrapped.add(client);
    const rawQuery = client.query.bind(client) as (...args: unknown[]) => Promise<pg.QueryResult | pg.QueryResult[]>;
    let tail: Promise<unknown> = Promise.resolve();
    client.query = ((...args: unknown[]) => {
      const positional = typeof args.at(-1) === 'function' ? args.pop() as (error: unknown, result?: unknown) => void : undefined;
      const config = args[0] && typeof args[0] === 'object'
        ? args[0] as pg.QueryConfig & { callback?: unknown; submit?: unknown } : undefined;
      const callback = positional ?? (typeof config?.callback === 'function'
        ? config.callback as (error: unknown, result?: unknown) => void : undefined);
      const unsupported = args.length > 2 || (args[1] != null && !Array.isArray(args[1]))
        || typeof config?.submit === 'function'
        || (config?.callback != null && typeof config.callback !== 'function');
      // Snapshot the config and remove every callback before invoking pg: native query must return a Promise.
      // A positional callback wins over config.callback, matching pg's normalization without mutating caller data.
      if (config) args[0] = { ...config, callback: undefined };
      const text = typeof args[0] === 'string' ? args[0] : (args[0] as pg.QueryConfig | undefined)?.text;
      const result = tail.then(async () => {
        if (unsupported || typeof text !== 'string') throw new EdgeAccountError('EDGE_GRANT_QUERY_UNSUPPORTED', 403);
        const boundary = managedBoundary(text);
        // ROLLBACK must remain possible during a side-channel outage. All other queries fail before forwarding.
        const rollback = boundary === 'rollback';
        if (!rollback) await observeOfflineGrantClock(clockPool);
        try {
          // Deferred SQL guards can be forced early with SET CONSTRAINTS. Core's transaction
          // boundary still performs a fresh, locked grant check immediately before COMMIT/END.
          if (boundary === 'commit') {
            await rawQuery('SELECT edge_account_private.require_grant()');
          }
          const result = await rawQuery(...args);
          if (!rollback) await observeOfflineGrantClock(clockPool);
          return result;
        } catch (error) {
          if (!rollback) await observeOfflineGrantClock(clockPool, error);
          throw error;
        }
      });
      // Preserve pg query order even when callers enqueue several queries without awaiting them.
      tail = result.catch(() => {});
      if (callback) { void result.then(value => callback(null, value), error => callback(error)); return; }
      return result;
    }) as pg.PoolClient['query'];
  });
  const stop = database.stop.bind(database);
  let clockClosing: Promise<void> | undefined;
  database.stop = async () => {
    try {
      await (clockClosing ??= Promise.resolve().then(() => clockPool.end()).catch(error => {
        clockClosing = undefined;
        throw error;
      }));
    } finally { await stop(); }
  };
}

export async function createBoundCore(options: Omit<LocalCoreOptions,'pool'> & { database: AccountDatabase; account: AccountDirectory }): Promise<FastifyInstance> {
  await readAccountStatus(options.database,options.account);
  const app=await createLocalCore({...options,pool:options.database.runtimePool});
  app.addHook('onRequest',async(request,reply)=>{
    if (request.method==='OPTIONS' || !request.url.startsWith('/v1/')) return;
    try {await assertOfflineGrant(options.database.runtimePool);}
    catch(error){const e=error as EdgeAccountError;return reply.header('cache-control','no-store').code(e.statusCode??403).send({error:{code:e.code??'EDGE_OFFLINE_GRANT_UNAVAILABLE'}});}
  });
  return app;
}
export interface InitialPairing { pairing_id:string; code:string; expires_at:string; transport:'WEB'; operational_profile:'TIMECLOCK'; claimed:boolean; }
/** Limited bootstrap authority is the cloud-signed owner binding, NOT a forged human session. */
export async function createInitialPairing(database: AccountDatabase, account: AccountDirectory, operationalOrigin:string):Promise<InitialPairing>{
  const origin=new URL(operationalOrigin);
  if(origin.protocol!=='https:' || origin.origin!==operationalOrigin || !['localhost','127.0.0.1','[::1]'].includes(origin.hostname))throw new EdgeAccountError('EDGE_LOCAL_ORIGINS_REQUIRED');
  const status=await readAccountStatus(database,account);await assertOfflineGrant(database.runtimePool);
  if(status.mode!=='bound')throw new EdgeAccountError('EDGE_ACCOUNT_NOT_BOUND',403);
  const binding=(await database.adminPool.query('SELECT owner_id FROM edge_account_private.binding')).rows[0];
  const core=(name:string)=>import(pathToFileURL(join(pilotCoreRoot,'src',name)).href);
  const [{DeviceRepository},{provisionInput}]=await Promise.all([core('modules/devices/repository/device-repository.ts'),core('modules/devices/domain/devices.ts')]);
  const repo=new DeviceRepository(database.runtimePool,operationalOrigin);
  const path=join(account.dataDir,'edge-private','initial-pairing.json');
  return privateLock(join(account.dataDir,'edge-private','.pairing.lock'),async()=>{
    let previous:InitialPairing|undefined;
    try {previous=JSON.parse(await readFile(path,'utf8'));await securePilotFile(path);}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw new EdgeAccountError('EDGE_PAIRING_STATE_INVALID');}
    if(previous){
      const p=(await database.adminPool.query('SELECT created_by,store_id,claimed_at,cancelled_at,expires_at FROM core_devices.pairings WHERE id=$1',[previous.pairing_id])).rows[0];
      if(!p||p.created_by!==binding.owner_id||p.store_id!==status.store_id)throw new EdgeAccountError('EDGE_PAIRING_STATE_INVALID');
      if(p.claimed_at || (!p.cancelled_at&&p.expires_at.getTime()>Date.now()))return {...previous,claimed:!!p.claimed_at};
      if(!p.cancelled_at)await repo.cancel(binding.owner_id,status.store_id,previous.pairing_id);
    }
    const name='ChefOS Edge · pareamento inicial de ponto';
    // An interrupted provision has no recoverable plaintext code. Cancel only this bootstrap's own orphan QR.
    const fleet=await repo.fleet(binding.owner_id,status.store_id);
    for(const p of fleet.pairings.filter((p:any)=>p.name===name))await repo.cancel(binding.owner_id,status.store_id,p.id);
    const pairing=await repo.provision(binding.owner_id,status.store_id,provisionInput.parse({device:{name,device_type:'WEB_TERMINAL',operational_profile:'TIMECLOCK',station_id:null,gps_required:false},replaces_device_id:null}));
    const result:InitialPairing={pairing_id:pairing.pairing_id,code:pairing.code,expires_at:new Date(pairing.expires_at).toISOString(),transport:'WEB',operational_profile:'TIMECLOCK',claimed:false};
    await writePilotJson(path,result);return result;
  });
}
