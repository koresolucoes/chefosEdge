export function validateLocalDatabaseUrl(value: string): URL {
  const url = new URL(value);
  if (!['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
    || !['postgresql:', 'postgres:'].includes(url.protocol)
    || Boolean(url.search||url.hash)
    || !/^\/chefos_edge_(pilot|test)(?:[_a-zA-Z0-9-]*)$/.test(url.pathname)) {
    throw new Error('LOCAL_DATABASE_REQUIRED');
  }
  return url;
}
