import type pg from 'pg';
import type { FastifyInstance } from 'fastify';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { pilotCoreRoot } from './pilot-database.js';
import { z } from 'zod';
import { fenceOrderCommand, EdgeCommandFenceError } from './session-fence.js';

export interface LocalCoreOptions {
  pool: pg.Pool;
  origins: { management: string; operational: string };
  assetsDirectory: string;
}

/** Reuse Core commands, device/PIN authentication and RLS. Human management is not impersonated. */
export async function createLocalCore(options: LocalCoreOptions): Promise<FastifyInstance> {
  try {
    const origins = [options.origins.management, options.origins.operational].map(value => {
      const url = new URL(value);
      if (value !== url.origin || url.protocol !== 'https:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error();
      return url;
    });
    if (origins[0]!.origin === origins[1]!.origin || origins[0]!.hostname !== origins[1]!.hostname) throw new Error();
  } catch { throw new Error('EDGE_LOCAL_ORIGINS_REQUIRED'); }
  const load = (file: string) => import(pathToFileURL(join(pilotCoreRoot, 'src', file)).href);
  const [{ createApp }, { Database }, { CoreError }, { PrivateAssets }, { FilesystemStore }, { businessActor }, { createOrderInput }, { withActor }, { ensureStoreScope }, { requirePermission, orderCommandPermission }] = await Promise.all([
    load('app.ts'), load('db/database.ts'), load('errors.ts'),
    load('modules/files/application/private-assets.ts'), load('modules/files/infrastructure/filesystem-store.ts'),
    load('modules/operational-access/http/business-actor.ts'), load('modules/orders/domain/contracts.ts'),
    load('db/actor-transaction.ts'), load('modules/iam/repository/store-scope.ts'), load('modules/iam/repository/action-permissions.ts'),
  ]);
  const db = new Database(options.pool);
  const auth = { async authenticate(): Promise<never> { throw new CoreError(401, 'EDGE_MANAGEMENT_DISABLED'); } };
  const assets = new PrivateAssets(new FilesystemStore(resolve(options.assetsDirectory)));
  const app: FastifyInstance = createApp(auth, db, false, {
    origins: options.origins,
    assets,
    addressFetch: async () => { throw new Error('EDGE_EXTERNAL_NETWORK_DISABLED'); },
  });
  app.addHook('preHandler', async request => {
    if (request.method !== 'POST' || request.routeOptions.url !== '/v1/stores/:storeId/orders') return;
    const params = z.object({ storeId: z.uuid() }).strict().safeParse(request.params);
    const key = z.uuid().safeParse(request.headers['idempotency-key']);
    const body = createOrderInput.safeParse(request.body);
    if (!params.success || !key.success || !body.success) throw new CoreError(400, 'ORDER_INVALID');
    const actor = await businessActor(request, auth, db, params.data.storeId);
    if (typeof actor === 'string' || actor.kind !== 'OPERATOR') throw new CoreError(403, 'ACCESS_DENIED');
    // Reuse Core authorization under its actual RLS context before reserving any key.
    // The original route repeats these live checks in its own command transaction.
    await withActor(options.pool, actor, async (client: pg.PoolClient) => {
      await ensureStoreScope(client, params.data.storeId, 'orders', true);
      await requirePermission(client, params.data.storeId, orderCommandPermission('CREATE_ORDER', body.data));
    });
    try {
      await fenceOrderCommand(options.pool, { storeId: params.data.storeId, employeeId: actor.employeeId,
        sessionId: actor.sessionId, deviceHash: actor.deviceHash, requestKey: key.data, body: body.data });
    } catch (error) {
      if (error instanceof EdgeCommandFenceError) throw new CoreError(error.statusCode, error.code);
      throw error;
    }
  });
  return app;
}
