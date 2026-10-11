import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';

const fonts = [
  { id: 'inter', family: 'Inter', version: '5.3.0', integrity: 'sha512-OupL48va4JNofb97w6NYeF9S7W/kHNKM0Er8Dem5nqi4jeOLrVJDoE8tZEpnMJmtkvNbB1EIPPwHcdkF6b1oUA==' },
  { id: 'space-grotesk', family: 'Space Grotesk', version: '5.3.0', integrity: 'sha512-2IxmvfB08i9vnGB3Ym/AXvhRE+8XOjWMXIyDum03c+tPwH0FUoMNQfGpU8NXPxjbws0Vvss3AH0Zqt4oJBBAdw==' },
  { id: 'jetbrains-mono', family: 'JetBrains Mono', version: '5.3.0', integrity: 'sha512-F32xpS2NsGYoQi2ADSkKTgpJj7ozajsGgDJ8woTnqjmIB+dxDIqImjl4pXZVEExu8UFZ2ndhmX18EBS/hdz3Lw==' },
  { id: 'material-symbols-outlined', family: 'Material Symbols Outlined', version: '5.3.8', integrity: 'sha512-vKpCnuTqRehg5RUVrqEQ/A8a52KykOJ65wqal9nxFXFVTYKlJOhx7r0TUbTgd2SN7oh31NJblxvX2CJxBNVqJg==' },
] as const;

const execute = promisify(execFile);
const runtimeFiles = ['config.mjs', 'security.mjs', 'serve.mjs'] as const;
const notices = [
  ['leaflet', 'LICENSE'], ['@angular/core', 'LICENSE'], ['html5-qrcode', 'LICENSE'],
  ['rxjs', 'LICENSE.txt'], ['leaflet.heat', 'LICENSE'], ['dompurify', 'LICENSE'],
] as const;
export const defaultPortalSource = join(homedir(), 'AppData/Local/hermes/profiles/chefos/cache/edge-pilot-portal');
export const officialPortalCommit = '55bd7ba8f821e737388cfd85df15d627c0809129';
export interface PortalFile { path: string; bytes: number; sha256: string }
export interface PortalManifest {
  schemaVersion: 1;
  private: true;
  source: { commit: string; files: PortalFile[] };
  transform: 'chefos-edge-offline-v1';
  fonts: { name: string; version: string; license: 'OFL-1.1'; tarball: string; integrity: string; sha256: string }[];
  files: PortalFile[];
}
const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

async function inventory(root: string, prefix = ''): Promise<PortalFile[]> {
  await noLinks(join(root, prefix));
  const files: PortalFile[] = [];
  for (const name of (await readdir(join(root, prefix))).sort()) {
    const path = prefix ? `${prefix}/${name}` : name;
    const info = await lstat(join(root, path));
    if (info.isSymbolicLink()) throw new Error('Portal inputs and private runtime must not contain a symlink or junction');
    if (info.isDirectory()) files.push(...await inventory(root, path));
    else {
      if (!info.isFile()) throw new Error('Portal inputs must be regular files or directories');
      const bytes = await readFile(join(root, path));
      files.push({ path, bytes: bytes.length, sha256: digest(bytes) });
    }
  }
  return files.sort((a, b) => a.path.localeCompare(b.path, 'en'));
}

/** Read pinned Fontsource packs in memory; never extract archive paths. */
function archiveFiles(bytes: Buffer): Map<string, Buffer> {
  const tar = gunzipSync(bytes, { maxOutputLength: 20 * 1024 * 1024 });
  const files = new Map<string, Buffer>();
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    const name = header.subarray(0, 100).toString().replace(/\0.*$/, '');
    if (!name) break;
    const size = Number.parseInt(header.subarray(124, 136).toString().replace(/\0.*$/, '').trim(), 8);
    if (!Number.isSafeInteger(size) || size < 0 || offset + 512 + size > tar.length) throw new Error('Invalid font archive');
    if (header[156] === 0 || header[156] === 48) files.set(name, tar.subarray(offset + 512, offset + 512 + size));
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

async function offlineAssets(source: string, root: string): Promise<PortalManifest['fonts']> {
  const cache = resolve('.runtime/fontsCache');
  await mkdir(cache, { recursive: true });
  await mkdir(join(root, 'dist/assets/fonts'), { recursive: true });
  await mkdir(join(root, 'dist/notices'), { recursive: true });
  const packages: PortalManifest['fonts'] = [];
  let fontCss = '';
  for (const font of fonts) {
    const tarball = `https://registry.npmjs.org/@fontsource-variable/${font.id}/-/${font.id}-${font.version}.tgz`;
    const cached = join(cache, `${font.id}-${font.version}.tgz`);
    let bytes = await readFile(cached).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (!bytes) {
      const response = await fetch(tarball, { redirect: 'error', signal: AbortSignal.timeout(30_000) });
      if (!response.ok) throw new Error(`Font pack download failed: ${font.id}`);
      bytes = Buffer.from(await response.arrayBuffer());
    }
    if (bytes.length > 15 * 1024 * 1024 || `sha512-${createHash('sha512').update(bytes).digest('base64')}` !== font.integrity) {
      throw new Error(`Font pack integrity failed: ${font.id}`);
    }
    const files = archiveFiles(bytes);
    const requireFile = (name: string): Buffer => {
      const file = files.get(`package/${name}`);
      if (!file) throw new Error(`Missing font pack entry: ${font.id}/${name}`);
      return file;
    };
    const metadata = JSON.parse(requireFile('package.json').toString()) as { name: string; version: string; license: string };
    if (metadata.name !== `@fontsource-variable/${font.id}` || metadata.version !== font.version || metadata.license !== 'OFL-1.1') throw new Error('Unexpected font pack metadata');
    let css = requireFile(font.id === 'material-symbols-outlined' ? 'full.css' : 'index.css').toString();
    css = css.replaceAll(`${font.family} Variable`, font.family);
    for (const match of [...css.matchAll(/url\(\.\/files\/([a-z0-9-]+\.woff2)\)/g)]) {
      const file = requireFile(`files/${match[1]}`);
      if (file.subarray(0, 4).toString() !== 'wOF2') throw new Error('Invalid WOFF2 font');
      const filename = match[1].replace('.woff2', `-${digest(file).slice(0, 12)}.woff2`);
      await writeFile(join(root, 'dist/assets/fonts', filename), file);
      css = css.replaceAll(match[0], `url(/assets/fonts/${filename})`);
    }
    fontCss += css + '\n';
    await writeFile(join(root, 'dist/notices', `${font.id}-LICENSE.txt`), requireFile('LICENSE'));
    await writeFile(cached, bytes);
    packages.push({ name: metadata.name, version: font.version, license: 'OFL-1.1', tarball, integrity: font.integrity, sha256: digest(bytes) });
  }
  // Google Fonts normally supplies these ligature properties. Keep the same
  // official Material Symbols axes; only the stylesheet origin changes.
  fontCss += ".material-symbols-outlined,mat-icon,.material-icons{font-family: 'Material Symbols Outlined';font-weight:normal;font-style:normal;display:inline-block;line-height:1;text-transform:none;letter-spacing:normal;white-space:nowrap;word-wrap:normal;direction:ltr;font-feature-settings: 'liga';font-variation-settings: 'FILL' 0, 'wght' 400, 'GRAD' 0, 'opsz' 24;-webkit-font-smoothing:antialiased;}\n";
  const fontsPath = `/assets/portal-fonts-${digest(fontCss).slice(0, 12)}.css`;
  await writeFile(join(root, 'dist', fontsPath), fontCss);
  let html = await readFile(join(root, 'dist/index.html'), 'utf8');
  html = html.replace(/<link\b[^>]*href="https:\/\/fonts\.googleapis\.com\/[^>]*>/g, `<link rel="stylesheet" href="${fontsPath}">`)
    .replace(/<link\b[^>]*href="https:\/\/unpkg\.com\/[^>]*>\s*/g, '');
  for (const name of (await readdir(join(root, 'dist/assets'))).filter(name => name.endsWith('.css'))) {
    if (name === fontsPath.split('/').at(-1)) continue;
    const original = await readFile(join(root, 'dist/assets', name), 'utf8');
    // Optional legacy marketing photos are not operational assets; retain the
    // official colour background instead of introducing replacement imagery.
    const css = original.replace(/@import\s*(?:url\(\s*)?(["'])https:\/\/fonts\.googleapis\.com\/[^"']*\1\s*\)?[^;]*;/g, '')
      .replace(/url\(['"]?https:\/\/images\.unsplash\.com\/[^)]+\)/g, 'none');
    if (css !== original) {
      const filename = `portal-offline-${digest(css).slice(0, 12)}.css`;
      html = html.replaceAll(`/assets/${name}`, `/assets/${filename}`);
      await writeFile(join(root, 'dist/assets', filename), css);
      await rm(join(root, 'dist/assets', name));
    }
  }
  if (/https?:\/\/(?:fonts\.(?:googleapis|gstatic)\.com|unpkg\.com)/.test(html)) throw new Error('Unexpected remote Portal stylesheet');
  await writeFile(join(root, 'dist/index.html'), html);
  for (const name of ['face-bridge.html', '_headers', '_redirects', 'chefos-config.js']) await rm(join(root, 'dist', name), { force: true });
  for (const [id, license] of notices) {
    await cp(join(source, 'node_modules', id, license), join(root, 'dist/notices', `${id.replaceAll('/', '-')}-LICENSE.txt`), { filter: checkedInput });
  }
  await writeFile(join(root, 'dist/notices/THIRD_PARTY_NOTICES.txt'),
    'Private ChefOS Portal build. ChefOS application, branding and assets are not licensed for public redistribution.\n' +
    'Official font families: Inter, Space Grotesk, JetBrains Mono, Material Symbols Outlined (SIL OFL 1.1), packaged from pinned Fontsource archives. CSS family aliases preserve ChefOS typography; font binaries are unchanged.\n' +
    'Bundled library notices included: Angular (MIT), Leaflet and leaflet.heat (BSD-2-Clause), html5-qrcode and RxJS (Apache-2.0), DOMPurify (MPL-2.0 OR Apache-2.0). This selection is not a complete bundle SBOM.\n');
  return packages;
}

async function noLinks(path: string): Promise<void> {
  for (let current = resolve(path);; current = dirname(current)) {
    const info = await lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (info?.isSymbolicLink()) throw new Error('Portal inputs and private runtime must not contain a symlink or junction');
    if (dirname(current) === current) break;
  }
}

async function checkedInput(path: string): Promise<boolean> {
  await noLinks(path);
  return true;
}

async function privateDestination(root: string, source: string): Promise<void> {
  const parts = root.split(sep), index = parts.indexOf('.runtime');
  if (index < 0 || !parts[index + 1]) throw new Error('Portal destination must be inside private .runtime');
  if (['core', 'fontsCache'].includes(parts[index + 1])) throw new Error('Reserved runtime destination');
  const normalized = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value;
  const a = normalized(root), b = normalized(source);
  if (a === b || a.startsWith(b + sep) || b.startsWith(a + sep)) throw new Error('Portal source and destination must not overlap');
  await noLinks(root);
  const existing = await readdir(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  if (existing.length) {
    const manifest = await readFile(join(root, 'manifest.json'), 'utf8').then(text => JSON.parse(text)).catch(() => undefined) as PortalManifest | undefined;
    if (manifest?.private !== true || manifest.transform !== 'chefos-edge-offline-v1' || manifest.source?.commit !== officialPortalCommit) {
      throw new Error('Refusing to overwrite an unrelated directory; destination must be a managed Portal package');
    }
  }
}

/** Copies only the private, already-built Portal and its official runtime. */
export async function packagePortal({ sourceDir = defaultPortalSource, destinationDir = resolve('.runtime/portal') }: {
  sourceDir?: string; destinationDir?: string;
} = {}): Promise<{ root: string; manifest: PortalManifest; manifestSha256: string }> {
  const source = resolve(sourceDir), root = resolve(destinationDir);
  await privateDestination(root, source);
  await noLinks(join(source, 'dist'));
  for (const name of runtimeFiles) await noLinks(join(source, 'runtime', name));
  for (const [id, license] of notices) await noLinks(join(source, 'node_modules', id, license));
  const { stdout } = await execute('git', ['-C', source, 'rev-parse', 'HEAD']);
  const { stdout: changed } = await execute('git', ['-C', source, 'status', '--porcelain=v1', '--untracked-files=no']);
  if (stdout.trim() !== officialPortalCommit || changed.trim()) throw new Error('Packaging requires the pinned, unmodified official Portal');
  const sourceFiles = (await inventory(join(source, 'dist'))).map(file => ({ ...file, path: `dist/${file.path}` }));
  await mkdir(dirname(root), { recursive: true });
  const stage = await mkdtemp(join(dirname(root), '.portal-stage-'));
  try {
    await mkdir(join(stage, 'runtime'));
    await cp(join(source, 'dist'), join(stage, 'dist'), { recursive: true, filter: checkedInput });
    for (const name of runtimeFiles) {
      await noLinks(join(source, 'runtime', name));
      const bytes = await readFile(join(source, 'runtime', name));
      sourceFiles.push({ path: `runtime/${name}`, bytes: bytes.length, sha256: digest(bytes) });
      await writeFile(join(stage, 'runtime', name), bytes);
    }
    // Refuse copied links before offline transformations can read or write
    // through them, and inspect the complete stage again before promotion.
    await inventory(stage);
    const fontPackages = await offlineAssets(source, stage);
    const manifest: PortalManifest = {
      schemaVersion: 1, private: true, transform: 'chefos-edge-offline-v1', fonts: fontPackages,
      source: { commit: stdout.trim(), files: sourceFiles.sort((a, b) => a.path.localeCompare(b.path, 'en')) },
      files: await inventory(stage),
    };
    const serialized = JSON.stringify(manifest, null, 2) + '\n';
    await writeFile(join(stage, 'manifest.json'), serialized);
    await inventory(stage);
    const backup = `${stage}-previous`;
    let previous = false;
    try { await rename(root, backup); previous = true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    try { await rename(stage, root); }
    catch (error) { if (previous) await rename(backup, root); throw error; }
    if (previous) await rm(backup, { recursive: true, force: true });
    return { root, manifest, manifestSha256: digest(serialized) };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
