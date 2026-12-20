#!/usr/bin/env bash
set -euo pipefail
umask 077
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$root"

[[ $(uname -m) == x86_64 && $(rpm --eval '%{fedora}') == 43 ]] || {
  echo 'Este pacote piloto requer Fedora 43 x86_64 para build.' >&2
  exit 1
}
[[ $(node -p 'process.versions.node.split(".")[0]') == 24 ]] || {
  echo 'Use Node.js 24 para compilar o pacote.' >&2
  exit 1
}

npm run build
output="$root/release"
mkdir -p "$output"
work=$(mktemp -d "$output/.fedora-build-XXXXXX")
trap 'rm -rf -- "$work"' EXIT
stage="$work/stage"
core="$root/.runtime/core"
install -d "$stage/dist" "$stage/.runtime/core" "$work/rpmbuild/SOURCES"

node --input-type=module - "$core" "$stage/.runtime/core" <<'JS'
import { copyFile, mkdir, readFile, lstat, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { coreSourceFiles, EDGE_CORE_REVISION, recordCoreSnapshot, verifyCoreSnapshot } from './dist/src/runtime/core-snapshot.js';
import { officialPortalCommit } from './dist/src/portal/package.js';
const [core, targetCore] = process.argv.slice(2);
await verifyCoreSnapshot(core, EDGE_CORE_REVISION);
for (const file of await coreSourceFiles(core)) {
  const target = join(targetCore, file);
  await mkdir(dirname(target), {recursive:true});
  await copyFile(join(core, file), target);
}
await recordCoreSnapshot(targetCore, EDGE_CORE_REVISION);
const portal = '.runtime/portal';
const raw = await readFile(join(portal, 'manifest.json'));
const manifest = JSON.parse(raw);
if (manifest.private !== true || manifest.source?.commit !== officialPortalCommit ||
    manifest.transform !== 'chefos-edge-offline-v1' || !Array.isArray(manifest.files)) {
  throw new Error('EDGE_PORTAL_SNAPSHOT_MISMATCH');
}
const dest = join(dirname(targetCore), 'portal');
const expected = new Map(manifest.files.map(file => [file.path, file]));
if (!expected.size || expected.size !== manifest.files.length) throw new Error('EDGE_PORTAL_SNAPSHOT_MISMATCH');
async function copyVerifiedTree(path = '') {
  const directory = join(portal, path);
  if (!(await lstat(directory)).isDirectory()) throw new Error('EDGE_PORTAL_SNAPSHOT_MISMATCH');
  for (const entry of await readdir(directory, {withFileTypes:true})) {
    const child = path ? path + '/' + entry.name : entry.name;
    if (child === 'manifest.json') continue;
    if (entry.isDirectory()) { await copyVerifiedTree(child); continue; }
    const row = expected.get(child);
    if (!entry.isFile() || !row || !/^(?:dist|runtime)\//.test(child) ||
        /(?:^|\/)(?:\.env(?:\.|$)|\.git|\.data|settings\.json|pilot-access\.json)|\.(?:pem|key)$/i.test(child)) {
      throw new Error('EDGE_PORTAL_SNAPSHOT_MISMATCH');
    }
    const bytes = await readFile(join(portal, child));
    if (bytes.length !== row.bytes || createHash('sha256').update(bytes).digest('hex') !== row.sha256) {
      throw new Error('EDGE_PORTAL_SNAPSHOT_MISMATCH');
    }
    const target = join(dest, child);
    await mkdir(dirname(target), {recursive:true});
    await copyFile(join(portal, child), target);
    expected.delete(child);
  }
}
await copyVerifiedTree();
if (expected.size) throw new Error('EDGE_PORTAL_SNAPSHOT_MISMATCH');
await copyFile(join(portal, 'manifest.json'), join(dest, 'manifest.json'));
JS

cp -a -- dist/src "$stage/dist/"
cp -- package.json package-lock.json "$stage/"
for directory in "$stage" "$stage/.runtime/core"; do
  npm ci --prefix "$directory" --omit=dev --ignore-scripts --no-fund --no-audit
done
(cd "$stage/node_modules/@embedded-postgres/linux-x64" && node scripts/hydrate-symlinks.js)
chmod -R a+rX "$stage"
tar -C "$stage" -cf "$work/rpmbuild/SOURCES/chefos-edge-pilot.tar" .
cp -- packaging/fedora/chefos-edge-pilot.service "$work/rpmbuild/SOURCES/"
rpmbuild -bb --define "_topdir $work/rpmbuild" packaging/fedora/chefos-edge-pilot.spec

shopt -s nullglob
packages=("$work"/rpmbuild/RPMS/x86_64/chefos-edge-pilot-*.rpm)
[[ ${#packages[@]} == 1 ]]
artifact=$(basename -- "${packages[0]}")
install -m 0600 "${packages[0]}" "$output/$artifact"
(cd "$output" && sha256sum -- "$artifact" > "$artifact.sha256" && rpm -K -- "$artifact")
printf '%s\n' "$output/$artifact"
