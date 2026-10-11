import { createServer } from 'node:https';
import type { Server as HttpsServer, ServerOptions } from 'node:https';
import type { IncomingMessage, ServerResponse, Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export interface PortalConfig {
  coreUrl: string;
  authUrl: string;
  managementUrl: string;
  operationalUrl: string;
}
export interface PortalOptions {
  root: string;
  host: string;
  port: number;
  config: PortalConfig;
  tls: { key: ServerOptions['key']; cert: ServerOptions['cert'] };
}

function explicitLocalConfig(raw: unknown, parse: (raw: unknown) => PortalConfig): PortalConfig {
  const keys = ['coreUrl', 'authUrl', 'managementUrl', 'operationalUrl'] as const;
  const invalid = () => new Error('Invalid local Portal configuration');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length !== keys.length ||
    keys.some(key => !Object.hasOwn(raw, key) || typeof (raw as PortalConfig)[key] !== 'string')) throw invalid();
  let parsed: PortalConfig;
  try { parsed = parse(raw); } catch { throw invalid(); }
  const hosts = new Set<string>();
  for (const key of keys) {
    const url = new URL(parsed[key]);
    if (parsed[key] !== (raw as PortalConfig)[key] || url.protocol !== 'https:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw invalid();
    hosts.add(url.hostname);
  }
  if (new Set(Object.values(parsed)).size !== 4 || hosts.size !== 1) throw invalid();
  return parsed;
}

function unsafeTarget(target: string | undefined): boolean {
  try {
    const path = decodeURIComponent((target ?? '').split('?')[0]);
    return !path.startsWith('/') || path.startsWith('//') || /[\\\u0000-\u001f:%#]/.test(path) ||
      path.split('/').some(segment => segment.startsWith('.')) ||
      /^\/(?:api|v1|runtime)(?:\/|$)/i.test(path) ||
      (path.startsWith('/assets/') && !extname(path)) ||
      /^\/(?:manifest\.json|face-bridge\.html|_headers|_redirects)$/i.test(path);
  } catch { return true; }
}

/** HTTPS front door for the official static handler, never an API proxy. */
export async function startPortal(options: PortalOptions): Promise<{
  server: HttpsServer; stop: () => Promise<void>; url: string;
}> {
  if (options.host !== '127.0.0.1') throw new Error('Portal requires the pilot loopback address');
  if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) throw new Error('Invalid Portal port');
  const hasMaterial = (value: unknown) => (typeof value === 'string' || Buffer.isBuffer(value)) && value.length > 0;
  if (!hasMaterial(options.tls?.key) || !hasMaterial(options.tls?.cert)) throw new Error('Explicit Portal TLS key and certificate required');
  const root = resolve(options.root);
  const { parsePortalConfig } = await import(pathToFileURL(join(root, 'runtime/config.mjs')).href) as {
    parsePortalConfig: (config: unknown) => PortalConfig;
  };
  const { createPortalServer } = await import(pathToFileURL(join(root, 'runtime/serve.mjs')).href) as {
    createPortalServer: (directory: string, config: PortalConfig) => Promise<HttpServer>;
  };
  const config = explicitLocalConfig(options.config, parsePortalConfig);
  const { securityHeaders } = await import(pathToFileURL(join(root, 'runtime/security.mjs')).href) as {
    securityHeaders: (config: PortalConfig) => Record<string, string>;
  };
  const headers = securityHeaders(config);
  const csp = headers['Content-Security-Policy'].replace(/ https:\/\/(?:fonts\.googleapis\.com|fonts\.gstatic\.com|unpkg\.com|images\.unsplash\.com|tile\.openstreetmap\.org)/g, '');
  const official = await createPortalServer(join(root, 'dist'), config);
  const handler = official.listeners('request')[0] as (request: IncomingMessage, response: ServerResponse) => Promise<void>;
  const server = createServer({ ...options.tls, minVersion: 'TLSv1.2' }, (request, response) => {
    // The original handler still owns MIME, SPA, caching, config and realpath
    // checks. Narrow its CSP only; never weaken its security directives.
    const setHeader = response.setHeader;
    response.setHeader = function (name, value) {
      return setHeader.call(this, name, name.toLowerCase() === 'content-security-policy' ? csp : value);
    };
    if (['GET', 'HEAD'].includes(request.method ?? '') && unsafeTarget(request.url)) {
      for (const [key, value] of Object.entries(headers)) response.setHeader(key, value);
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader('Content-Type', 'text/plain; charset=utf-8');
      response.writeHead(404).end();
      return;
    }
    void handler(request, response).catch(() => {
      if (response.headersSent) { response.destroy(); return; }
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader('Content-Type', 'text/plain; charset=utf-8');
      response.statusCode = 503;
      response.end(request.method === 'HEAD' ? undefined : 'Não foi possível abrir. Tente novamente.');
    });
  });
  await new Promise<void>((accept, reject) => {
    const failed = (error: Error) => reject(error);
    server.once('error', failed);
    server.listen(options.port, options.host, () => { server.off('error', failed); accept(); });
  });
  const address = server.address() as AddressInfo;
  let closing: Promise<void> | undefined;
  const stop = () => closing ??= new Promise<void>((accept, reject) => {
    if (!server.listening) { accept(); return; }
    server.close(error => error ? reject(error) : accept());
    server.closeAllConnections();
  });
  return { server, stop, url: `https://${options.host}:${address.port}` };
}
