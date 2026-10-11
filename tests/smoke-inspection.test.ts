import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';

const run = promisify(execFile);
const scratch = join(homedir(), 'AppData/Local/hermes/profiles/chefos/cache/scratch');

async function probe(t: TestContext, mode: 'complete' | 'abort'): Promise<{
  outcome: string; error?: string; status?: number; body?: string; stopped: boolean;
}> {
  const temp = await mkdtemp(join(scratch, 'edge-smoke-inspection-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const key = join(temp, 'key.pem'), cert = join(temp, 'cert.pem'), harness = join(temp, 'probe.mjs');
  await run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-keyout', key, '-out', cert, '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1']);
  // A child lets an unhandled IncomingMessage error fail this assertion rather
  // than killing the test runner. Nothing intercepts uncaught exceptions.
  await writeFile(harness, `
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import https from 'node:https';
import { inspect } from ${JSON.stringify(new URL('../src/server.js', import.meta.url).href)};
const mode = process.argv[4];
let headersSent = false, connectionClosed = false;
const server = https.createServer({ key: await readFile(process.argv[2]), cert: await readFile(process.argv[3]) }, (_request, response) => {
  response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'connection': 'close',
    ...(mode === 'abort' ? { 'content-length': '4096' } : {}) });
  if (mode === 'abort') {
    response.once('close', () => { connectionClosed = true; });
    response.flushHeaders();
    headersSent = true;
    response.write('partial TLS body', () => setTimeout(() => response.socket?.destroy(), 30));
  } else response.end('TLS smoke ready ✓');
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const address = server.address();
assert.ok(address && typeof address !== 'string');
// A pending Promise after disconnect must also fail, not silently exit.
const deadline = setTimeout(() => {
  process.stderr.write(headersSent && connectionClosed ? 'EDGE_TEST_INSPECTION_HUNG_AFTER_TLS_HEADERS_AND_DISCONNECT\\n' : 'EDGE_TEST_TLS_SETUP_FAILED\\n');
  process.exit(2);
}, 6500);
let result;
try {
  result = { outcome: 'fulfilled', ...await inspect('https://127.0.0.1:' + address.port + '/smoke') };
} catch (error) {
  result = { outcome: 'rejected', error: error.message };
} finally {
  https.globalAgent.destroy();
  await new Promise((accept, reject) => server.close(error => error ? reject(error) : accept()));
  clearTimeout(deadline);
  result = { ...result, stopped: !server.listening };
}
process.stdout.write(JSON.stringify(result) + '\\n');
`);
  const { stdout, stderr } = await run(process.execPath, ['--import', 'tsx', harness, key, cert, mode], { timeout: 10_000 });
  assert.equal(stderr, '', 'import and stream handling must not start the CLI or emit an uncaught exception');
  return JSON.parse(stdout);
}

test('smoke inspection rejects a real TLS disconnect after headers and completes finally/stop without an uncaught exception', async t => {
  const result = await probe(t, 'abort');
  assert.deepEqual(result, { outcome: 'rejected', error: 'EDGE_SMOKE_ABORTED', stopped: true });
});

test('smoke inspection accepts a complete real HTTPS response and stops its disposable listener', async t => {
  const result = await probe(t, 'complete');
  assert.deepEqual(result, { outcome: 'fulfilled', status: 200, body: 'TLS smoke ready ✓', stopped: true });
});
