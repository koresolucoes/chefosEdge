import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { request as httpsRequest } from 'node:https';
import { runInNewContext } from 'node:vm';
import { pathToFileURL } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';

const sourceDir = join(homedir(), 'AppData/Local/hermes/profiles/chefos/cache/edge-pilot-portal');
const scratch = join(homedir(), 'AppData/Local/hermes/profiles/chefos/cache/scratch');
const expectedCommit = '55bd7ba8f821e737388cfd85df15d627c0809129';
const config = {
  coreUrl: 'https://localhost:4310', authUrl: 'https://localhost:4311',
  managementUrl: 'https://localhost:4312', operationalUrl: 'https://localhost:4313',
};
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

async function inventory(root: string, prefix = ''): Promise<{ path: string; bytes: number; sha256: string }[]> {
  const files: { path: string; bytes: number; sha256: string }[] = [];
  for (const name of (await readdir(join(root, prefix))).sort()) {
    const relative = prefix ? `${prefix}/${name}` : name;
    const info = await stat(join(root, relative));
    if (info.isDirectory()) files.push(...await inventory(root, relative));
    else {
      const bytes = await readFile(join(root, relative));
      files.push({ path: relative, bytes: bytes.length, sha256: sha256(bytes) });
    }
  }
  return files.sort((a, b) => a.path.localeCompare(b.path, 'en'));
}

async function tlsFixture(t: TestContext) {
  const { packagePortal } = await import('../src/portal/package.js');
  const temp = await mkdtemp(join(scratch, 'edge-portal-https-'));
  let stop: undefined | (() => Promise<void>);
  t.after(async () => { if (stop) await stop(); await rm(temp, { recursive: true, force: true }); });
  const root = join(temp, '.runtime/portal');
  await packagePortal({ sourceDir, destinationDir: root });
  const key = join(temp, 'key.pem'), cert = join(temp, 'cert.pem');
  await promisify(execFile)('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-keyout', key, '-out', cert, '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1']);
  return { root, tls: { key: await readFile(key), cert: await readFile(cert) }, registerStop: (callback: () => Promise<void>) => { stop = callback; } };
}

function request(url: string, path: string, method = 'GET', ca?: Buffer): Promise<{
  status: number; headers: import('node:http').IncomingHttpHeaders; body: Buffer;
}> {
  return new Promise((resolveRequest, reject) => {
    // This test client alone allows the short-lived, untrusted test certificate.
    // No process-wide TLS flag and no operating-system trust store is changed.
    const req = httpsRequest(new URL(url), { path, method, agent: false, rejectUnauthorized: !!ca, ca }, response => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(Buffer.from(chunk)));
      response.on('end', () => resolveRequest({ status: response.statusCode!, headers: response.headers, body: Buffer.concat(chunks) }));
      response.on('error', reject);
    });
    req.setTimeout(5000, () => req.destroy(new Error('HTTPS test request timed out')));
    req.on('error', reject);
    req.end();
  });
}

test('serves the real Portal over TLS with all four public origins and official deep links', async t => {
  const { startPortal } = await import('../src/portal/server.js');
  const fixture = await tlsFixture(t);
  const portal = await startPortal({ root: fixture.root, host: '127.0.0.1', port: 0, config, tls: fixture.tls });
  fixture.registerStop(portal.stop);
  assert.match(portal.url, /^https:\/\/127\.0\.0\.1:\d+$/);
  const health = await request(portal.url, '/health/live', 'GET', fixture.tls.cert);
  assert.equal(health.status, 200);
  assert.equal(health.body.toString(), 'ok');
  for (const path of ['/', '/device/setup', '/pos', '/kds', '/my-rh', '/cashier', '/settings?tab=dispositivos']) {
    const response = await request(portal.url, path);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.match(response.headers['content-type']!, /^text\/html/);
    assert.match(response.body.toString(), /Preparando seu acesso\.\.\./);
    assert.doesNotMatch(response.body.toString(), /stack trace|ERR_|\.runtime|Fastify|Angular|API|CoreUrl/i);
  }
  const response = await request(portal.url, '/chefos-config.js');
  assert.equal(response.status, 200);
  assert.equal(response.headers['cache-control'], 'no-store');
  const context: Record<string, unknown> = {};
  runInNewContext(response.body.toString(), { globalThis: context });
  assert.deepEqual(JSON.parse(JSON.stringify(context.CHEFOS_CONFIG)), config);
  assert.deepEqual(Object.keys(context.CHEFOS_CONFIG as object), ['coreUrl', 'authUrl', 'managementUrl', 'operationalUrl']);
  const head = await request(portal.url, '/pos', 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);
  await portal.stop();
  assert.equal(portal.server.listening, false);
  await portal.stop();
});

test('requires four explicit canonical HTTPS loopback origins, without production fallbacks or secrets', async t => {
  const { startPortal } = await import('../src/portal/server.js');
  const fixture = await tlsFixture(t);
  const invalid: unknown[] = [
    {}, null, { ...config, coreUrl: undefined }, { ...config, secret: 'must-never-be-exposed' },
    { ...config, coreUrl: 'http://localhost:4310' }, { ...config, coreUrl: `${config.coreUrl}/` },
    { ...config, coreUrl: `${config.coreUrl}/v1` }, { ...config, coreUrl: 'https://user:pass@localhost:4310' },
    { ...config, coreUrl: config.operationalUrl }, { ...config, managementUrl: config.operationalUrl },
    { ...config, coreUrl: 'https://core.chefos.online' }, { ...config, coreUrl: 'https://127.0.0.1:4310' },
  ];
  for (const candidate of invalid) {
    const attempt = startPortal({ root: fixture.root, host: '127.0.0.1', port: 0, config: candidate as typeof config, tls: fixture.tls });
    // Clean up even when a regression mistakenly starts a listener.
    const guarded = attempt.then(portal => { fixture.registerStop(portal.stop); return portal; });
    await assert.rejects(guarded, /configuration/i);
  }
});

test('preserves the official security headers while removing every external visual CSP permission', async t => {
  const { startPortal } = await import('../src/portal/server.js');
  const fixture = await tlsFixture(t);
  const portal = await startPortal({ root: fixture.root, host: '127.0.0.1', port: 0, config, tls: fixture.tls });
  fixture.registerStop(portal.stop);
  const { securityHeaders } = await import(pathToFileURL(join(fixture.root, 'runtime/security.mjs')).href);
  const original = securityHeaders(config) as Record<string, string>;
  const expectedCsp = original['Content-Security-Policy'].replace(/ https:\/\/(?:fonts\.googleapis\.com|fonts\.gstatic\.com|unpkg\.com|images\.unsplash\.com|tile\.openstreetmap\.org)/g, '');
  for (const [path, method] of [['/pos', 'GET'], ['/chefos-config.js', 'GET'], ['/missing.js', 'GET'], ['/pos', 'POST']]) {
    const response = await request(portal.url, path, method);
    for (const [key, value] of Object.entries(original)) {
      assert.equal(response.headers[key.toLowerCase()], key === 'Content-Security-Policy' ? expectedCsp : value, key);
    }
    assert.match(String(response.headers['content-security-policy']), /connect-src 'self' https:\/\/localhost:4311 https:\/\/localhost:4310;/);
    assert.match(String(response.headers['content-security-policy']), /script-src 'self';/);
    assert.doesNotMatch(String(response.headers['content-security-policy']), /googleapis|gstatic|unpkg|jsdelivr|unsplash|openstreetmap|unsafe-eval/);
  }
});

test('denies API namespaces, traversal and external junctions without proxying or rendering diagnostics', async t => {
  const { startPortal } = await import('../src/portal/server.js');
  const fixture = await tlsFixture(t);
  const outside = join(fixture.root, '..', '..', 'outside');
  await mkdir(outside);
  await writeFile(join(outside, 'secret.txt'), 'PRIVATE TEST SENTINEL');
  // Windows permits directory junctions without symlink privileges. This
  // exercises real filesystem isolation rather than skipping the assertion.
  await symlink(outside, join(fixture.root, 'dist', 'escape'), 'junction');
  const portal = await startPortal({ root: fixture.root, host: '127.0.0.1', port: 0, config, tls: fixture.tls });
  fixture.registerStop(portal.stop);
  const paths = [
    '/api', '/api/private', '/v1', '/v1/devices/self', '/V1/devices/self', '/%61pi/private', '/%2561pi/private',
    '/%2e%2e%2fmanifest.json', '/%2e%2e/logo.svg', '/assets/../logo.svg', '/..%5cmanifest.json', '/%E0%A4%A',
    '/escape/secret.txt', '/face-bridge.html', '/runtime', '/runtime/config.mjs', '/manifest.json', '/.git/config', '/.env',
  ];
  for (const path of paths) {
    const response = await request(portal.url, path);
    assert.equal(response.status, 404, path);
    assert.equal(response.headers['cache-control'], 'no-store', path);
    assert.equal(response.body.length, 0, path);
    assert.equal(response.headers['set-cookie'], undefined);
    assert.equal(response.headers['access-control-allow-origin'], undefined);
    assert.ok(response.headers['content-security-policy']);
  }
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
    const response = await request(portal.url, '/pos', method);
    assert.equal(response.status, 405);
    assert.equal(response.headers.allow, 'GET, HEAD');
    assert.equal(response.body.length, 0);
  }
  t.diagnostic(`TLS denial checks: ${paths.length} paths; 5 non-static methods`);
});

test('requires explicit TLS material and restricts listeners to the pilot loopback address', async t => {
  const { startPortal } = await import('../src/portal/server.js');
  const fixture = await tlsFixture(t);
  const base = { root: fixture.root, host: '127.0.0.1', port: 0, config, tls: fixture.tls };
  const invalid = [
    { ...base, host: '0.0.0.0' }, { ...base, port: -1 }, { ...base, port: 65536 }, { ...base, port: 0.5 },
    { ...base, tls: { key: '', cert: fixture.tls.cert } }, { ...base, tls: { key: fixture.tls.key, cert: Buffer.alloc(0) } },
  ];
  for (const options of invalid) {
    await assert.rejects(startPortal(options).then(portal => { fixture.registerStop(portal.stop); return portal; }), /loopback|port|TLS/i);
  }
});

test('serves every packaged asset byte-for-byte over TLS and never caches an HTML fallback as an asset', async t => {
  const { startPortal } = await import('../src/portal/server.js');
  const fixture = await tlsFixture(t);
  const portal = await startPortal({ root: fixture.root, host: '127.0.0.1', port: 0, config, tls: fixture.tls });
  fixture.registerStop(portal.stop);
  assert.equal((await request(portal.url, '/assets/does-not-exist')).status, 404);
  const files = (await inventory(join(fixture.root, 'dist')));
  for (const file of files) {
    const response = await request(portal.url, `/${file.path}`);
    assert.equal(response.status, 200, file.path);
    assert.equal(sha256(response.body), file.sha256, file.path);
    assert.equal(response.body.length, file.bytes, file.path);
    assert.equal(response.headers['cache-control'], file.path.startsWith('assets/') ? 'public,max-age=31536000,immutable' : 'no-store', file.path);
    assert.equal(response.headers['x-content-type-options'], 'nosniff');
    if (file.path.endsWith('.woff2')) assert.equal(response.headers['content-type'], 'font/woff2');
  }
  t.diagnostic(`TLS artifact checks: ${files.length} real files, including ${files.filter(file => file.path.endsWith('.woff2')).length} WOFF2 fonts`);
});

test('CLI creates the same private package and prints its manifest hash', async t => {
  const temp = await mkdtemp(join(scratch, 'edge-portal-cli-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const destinationDir = join(temp, '.runtime', 'portal');
  const { stdout } = await promisify(execFile)(process.execPath, [resolve('node_modules/tsx/dist/cli.mjs'), resolve('scripts/package-portal.ts'), '--source', sourceDir, '--destination', destinationDir]);
  const result = JSON.parse(stdout) as { root: string; manifestSha256: string; files: number; sourceCommit: string };
  assert.equal(result.root, resolve(destinationDir));
  assert.equal(result.sourceCommit, expectedCommit);
  assert.equal(result.manifestSha256, sha256(await readFile(join(destinationDir, 'manifest.json'))));
  assert.equal(result.files, (await inventory(destinationDir)).filter(file => file.path !== 'manifest.json').length);
});

test('packages the official build privately with verifiable hashes, without copying source or modifying the original', async t => {
  const { packagePortal } = await import('../src/portal/package.js');
  const temp = await mkdtemp(join(scratch, 'edge-portal-test-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const destinationDir = join(temp, '.runtime', 'portal');
  const before = await inventory(join(sourceDir, 'dist'));
  const packaged = await packagePortal({ sourceDir, destinationDir });
  assert.equal(packaged.root, resolve(destinationDir));
  assert.equal(packaged.manifest.source.commit, expectedCommit);
  assert.equal(packaged.manifest.private, true);
  assert.deepEqual(packaged.manifest.source.files, [
    ...before.map(file => ({ ...file, path: `dist/${file.path}` })),
    ...await Promise.all(['config.mjs', 'security.mjs', 'serve.mjs'].map(async name => {
      const bytes = await readFile(join(sourceDir, 'runtime', name));
      return { path: `runtime/${name}`, bytes: bytes.length, sha256: sha256(bytes) };
    })),
  ].sort((a, b) => a.path.localeCompare(b.path, 'en')));
  assert.equal(await readFile(join(destinationDir, 'dist/logo.svg'), 'utf8'), await readFile(join(sourceDir, 'dist/logo.svg'), 'utf8'));
  for (const name of ['config.mjs', 'security.mjs', 'serve.mjs']) {
    assert.equal(await readFile(join(destinationDir, 'runtime', name), 'utf8'), await readFile(join(sourceDir, 'runtime', name), 'utf8'));
  }
  const actual = (await inventory(destinationDir)).filter(file => file.path !== 'manifest.json');
  assert.deepEqual(packaged.manifest.files, actual);
  const serialized = await readFile(join(destinationDir, 'manifest.json'));
  assert.equal(packaged.manifestSha256, sha256(serialized));
  assert.deepEqual(JSON.parse(serialized.toString()), packaged.manifest);
  assert.ok(actual.every(file => /^(?:dist|runtime)\//.test(file.path)));
  assert.ok(actual.every(file => !/(?:^|\/)(?:src|node_modules|\.git|\.env)(?:\/|$)/.test(file.path)));
  assert.deepEqual(await inventory(join(sourceDir, 'dist')), before);
});

test('makes the official fonts, icon ligatures and Leaflet styles local, preserving templates and tokens', async t => {
  const { packagePortal } = await import('../src/portal/package.js');
  const temp = await mkdtemp(join(scratch, 'edge-portal-test-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const destinationDir = join(temp, '.runtime', 'portal');
  await packagePortal({ sourceDir, destinationDir });
  const html = await readFile(join(destinationDir, 'dist/index.html'), 'utf8');
  assert.doesNotMatch(html, /https?:\/\/(?:fonts\.(?:googleapis|gstatic)\.com|unpkg\.com)/);
  const original = await readFile(join(sourceDir, 'dist/index.html'), 'utf8');
  assert.equal(html.replace(/<link[^>]+rel="stylesheet"[^>]*>\s*/g, ''), original.replace(/<link[^>]+rel="stylesheet"[^>]*>\s*/g, ''));
  const fontCssPath = /href="(\/assets\/portal-fonts-[a-f0-9]+\.css)"/.exec(html)?.[1];
  assert.ok(fontCssPath, 'the font stylesheet must be a local content-addressed asset');
  const fontCss = await readFile(join(destinationDir, 'dist', fontCssPath), 'utf8');
  for (const family of ['Inter', 'Space Grotesk', 'JetBrains Mono', 'Material Symbols Outlined']) assert.ok(fontCss.includes(`font-family: '${family}'`));
  assert.match(fontCss, /font-feature-settings:\s*'liga'/);
  assert.match(fontCss, /font-variation-settings:\s*'FILL' 0, 'wght' 400, 'GRAD' 0, 'opsz' 24/);
  const fonts = [...fontCss.matchAll(/url\(([^)]+)\)/g)].map(match => match[1]);
  assert.ok(fonts.length >= 7, 'include official normal/extended text fonts and full Material Symbols glyph set');
  for (const font of fonts) {
    assert.match(font, /^\/assets\/fonts\/[a-z0-9-]+\.woff2$/);
    assert.equal((await readFile(join(destinationDir, 'dist', font))).subarray(0, 4).toString(), 'wOF2');
  }
  const cssFiles = (await inventory(join(destinationDir, 'dist/assets'))).filter(file => file.path.endsWith('.css'));
  let officialCss = '';
  for (const file of cssFiles) {
    const css = await readFile(join(destinationDir, 'dist/assets', file.path), 'utf8');
    assert.doesNotMatch(css, /(?:@import|url\()[^;}]*https?:\/\//);
    if (css.includes('.leaflet-container')) officialCss = css;
  }
  assert.ok(officialCss, 'reuse the already-bundled official Leaflet CSS, not a replacement map UI');
  for (const token of [/--radius-control:\s*4px/, /--radius-surface:\s*6px/, /--radius-modal:\s*8px/]) assert.match(officialCss, token);
  for (const file of await inventory(join(sourceDir, 'dist/assets'))) {
    if (file.path.endsWith('.js')) assert.equal(sha256(await readFile(join(destinationDir, 'dist/assets', file.path))), file.sha256);
  }
  for (const file of ['face-bridge.html', '_headers', '_redirects', 'chefos-config.js']) {
    await assert.rejects(stat(join(destinationDir, 'dist', file)), { code: 'ENOENT' });
  }
  for (const font of ['inter', 'space-grotesk', 'jetbrains-mono', 'material-symbols-outlined']) {
    assert.match(await readFile(join(destinationDir, 'dist/notices', `${font}-LICENSE.txt`), 'utf8'), /SIL OPEN FONT LICENSE/i);
  }
  assert.match(await readFile(join(destinationDir, 'dist/notices/leaflet-LICENSE.txt'), 'utf8'), /Copyright/);
});

test('refuses packaging outside private runtime, into Core, or through a filesystem junction', async t => {
  const { packagePortal } = await import('../src/portal/package.js');
  const temp = await mkdtemp(join(scratch, 'edge-portal-test-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  await assert.rejects(packagePortal({ sourceDir, destinationDir: join(temp, 'public', 'portal') }), /private.*runtime/i);
  await assert.rejects(packagePortal({ sourceDir, destinationDir: join(temp, '.runtime', 'core') }), /reserved/i);
  await assert.rejects(packagePortal({ sourceDir, destinationDir: join(sourceDir, '.runtime', 'portal') }), /overlap/i);
  const target = await mkdtemp(join(temp, 'public-'));
  await symlink(target, join(temp, '.runtime'), 'junction');
  await assert.rejects(packagePortal({ sourceDir, destinationDir: join(temp, '.runtime', 'portal') }), /symlink|junction/i);
  assert.deepEqual(await readdir(target), []);
});

test('does not overwrite an unrelated runtime directory', async t => {
  const { packagePortal } = await import('../src/portal/package.js');
  const temp = await mkdtemp(join(scratch, 'edge-portal-test-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const destinationDir = join(temp, '.runtime', 'unrelated');
  await mkdir(destinationDir, { recursive: true });
  await writeFile(join(destinationDir, 'keep.txt'), 'owned by another component');
  await assert.rejects(packagePortal({ sourceDir, destinationDir }), /unrelated|managed Portal/i);
  assert.equal(await readFile(join(destinationDir, 'keep.txt'), 'utf8'), 'owned by another component');
});

test('repackages deterministically with the network unavailable and removes stale assets', async t => {
  const { packagePortal } = await import('../src/portal/package.js');
  const temp = await mkdtemp(join(scratch, 'edge-portal-test-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const destinationDir = join(temp, '.runtime', 'portal');
  const first = await packagePortal({ sourceDir, destinationDir });
  await writeFile(join(destinationDir, 'dist/assets/stale.js'), 'must not survive a replacement');
  t.mock.method(globalThis, 'fetch', () => { throw new Error('Network deliberately unavailable'); });
  const second = await packagePortal({ sourceDir, destinationDir });
  assert.equal(second.manifestSha256, first.manifestSha256);
  assert.deepEqual(second.manifest, first.manifest);
  await assert.rejects(stat(join(destinationDir, 'dist/assets/stale.js')), { code: 'ENOENT' });
});

test('rejects modified official source before creating a deliverable', async t => {
  const { packagePortal } = await import('../src/portal/package.js');
  const temp = await mkdtemp(join(scratch, 'edge-portal-test-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const clone = join(temp, 'readonly-reference-fixture');
  await promisify(execFile)('git', ['clone', '--shared', '--quiet', sourceDir, clone]);
  await cp(join(sourceDir, 'dist'), join(clone, 'dist'), { recursive: true });
  for (const [id, license] of [
    ['leaflet', 'LICENSE'], ['@angular/core', 'LICENSE'], ['html5-qrcode', 'LICENSE'], ['rxjs', 'LICENSE.txt'], ['leaflet.heat', 'LICENSE'], ['dompurify', 'LICENSE'],
  ]) {
    await mkdir(join(clone, 'node_modules', id), { recursive: true });
    await cp(join(sourceDir, 'node_modules', id, license), join(clone, 'node_modules', id, license));
  }
  await writeFile(join(clone, 'AGENTS.md'), 'Modified only in an isolated rejection fixture');
  const destinationDir = join(temp, '.runtime', 'portal');
  await assert.rejects(packagePortal({ sourceDir: clone, destinationDir }), /unmodified official/i);
  await assert.rejects(stat(destinationDir), { code: 'ENOENT' });
});

test('rejects copied source junctions before promotion and preserves the previous private Portal', async t => {
  const { packagePortal } = await import('../src/portal/package.js');
  const temp = await mkdtemp(join(scratch, 'edge-portal-source-links-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const reference = join(temp, 'reference'), source = join(reference, 'source');
  const run = promisify(execFile);
  // Sparse checkout copies only the three runtime inputs; private source stays
  // in the read-only object store. dist and notices are isolated real copies.
  await run('git', ['clone', '--shared', '--quiet', '--no-checkout', sourceDir, source]);
  await run('git', ['-C', source, 'sparse-checkout', 'set', '--no-cone',
    '/runtime/config.mjs', '/runtime/security.mjs', '/runtime/serve.mjs']);
  await run('git', ['-C', source, 'checkout', '--quiet', 'HEAD']);
  await cp(join(sourceDir, 'dist'), join(source, 'dist'), { recursive: true });
  for (const [id, license] of [
    ['leaflet', 'LICENSE'], ['@angular/core', 'LICENSE'], ['html5-qrcode', 'LICENSE'],
    ['rxjs', 'LICENSE.txt'], ['leaflet.heat', 'LICENSE'], ['dompurify', 'LICENSE'],
  ]) {
    await mkdir(join(source, 'node_modules', id), { recursive: true });
    await cp(join(sourceDir, 'node_modules', id, license), join(source, 'node_modules', id, license));
  }
  assert.equal((await run('git', ['-C', source, 'rev-parse', 'HEAD'])).stdout.trim(), expectedCommit);
  assert.equal((await run('git', ['-C', source, 'status', '--porcelain=v1', '--untracked-files=no'])).stdout, '');
  const outside = join(temp, 'outside');
  await mkdir(join(outside, 'payload'), { recursive: true });
  await writeFile(join(outside, 'payload', 'sentinel.txt'), 'EXTERNAL CONTENT MUST NOT ENTER THE PACKAGE');
  for (const name of ['dist', 'runtime', 'node_modules']) {
    await cp(join(source, name), join(outside, name), { recursive: true });
  }
  // An unrelated npm link is not an input. Rejecting all node_modules would
  // incorrectly fail this permitted baseline and every rejection fixture.
  await symlink(join(outside, 'payload'), join(source, 'node_modules', 'unused-link'), 'junction');
  const baseline = join(temp, '.runtime', 'baseline');
  await packagePortal({ sourceDir: source, destinationDir: baseline });
  const previousFiles = await inventory(baseline), outsideBefore = await inventory(outside);
  const cases = [
    { name: 'untracked nested dist junction', relative: 'dist/assets/external-input', target: join(outside, 'payload') },
    { name: 'internal dist junction (realpath containment is insufficient)', relative: 'dist/assets/internal-input', target: join(source, 'runtime') },
    { name: 'dist root junction', relative: 'dist', target: join(outside, 'dist') },
    { name: 'runtime ancestor junction', relative: 'runtime', target: join(outside, 'runtime') },
    { name: 'runtime input itself is a junction', relative: 'runtime/config.mjs', target: join(outside, 'payload') },
    { name: 'notice package junction', relative: 'node_modules/leaflet', target: join(outside, 'node_modules/leaflet') },
    { name: 'scoped notice ancestor junction', relative: 'node_modules/@angular', target: join(outside, 'node_modules/@angular') },
    { name: 'notice input itself is a junction', relative: 'node_modules/leaflet/LICENSE', target: join(outside, 'payload') },
    { name: 'source root junction', alias: 'source', target: source },
    { name: 'source ancestor junction', alias: 'ancestor', target: reference },
  ];
  for (const [index, scenario] of cases.entries()) {
    await t.test(scenario.name, async child => {
      const destinationDir = join(temp, '.runtime', `package-${index}`);
      await cp(baseline, destinationDir, { recursive: true });
      let input = source;
      if ('relative' in scenario) {
        const path = join(source, scenario.relative!), held = join(temp, `held-${index}`);
        const exists = await lstat(path).then(() => true).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
          return false;
        });
        if (exists) await rename(path, held);
        child.after(async () => {
          await rm(path, { recursive: true, force: true });
          if (exists) await rename(held, path);
        });
        await mkdir(dirname(path), { recursive: true });
        await symlink(scenario.target, path, 'junction');
      } else {
        const alias = join(temp, `alias-${index}`);
        await symlink(scenario.target, alias, 'junction');
        child.after(() => rm(alias, { recursive: true, force: true }));
        input = scenario.alias === 'ancestor' ? join(alias, 'source') : alias;
      }
      await assert.rejects(packagePortal({ sourceDir: input, destinationDir }), /must not contain a symlink or junction/);
      assert.deepEqual(await inventory(destinationDir), previousFiles, 'rejection must not replace the previous package');
      assert.deepEqual(await inventory(outside), outsideBefore, 'rejection must not modify external inputs');
      assert.equal((await readdir(join(temp, '.runtime'))).some(name => name.startsWith('.portal-stage-')), false);
    });
  }
});
