import assert from 'node:assert/strict';
import { readFile, readdir, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fixture, removeFixture, powershell, addPublicRead, aclFacts, portFree, evidence, root, data, exec } from './helpers.ts';
import { secureAccountDirectory } from '../../../src/cloud/private-files.ts';
import { securePilotFile } from '../../../src/runtime/pilot-database.ts';
const final = JSON.parse(await readFile(join(evidence, '14-all-target-green.json'), 'utf8'));
const tap = await readFile(join(evidence, '14-all-target-green.tap'), 'utf8');
const passedNames = [...tap.matchAll(/^ok \d+ - (.+)$/gm)].map(x => x[1]);
assert.equal(passedNames.length, final.totals.tests);
assert.equal(final.totals.pass, final.totals.tests); assert.equal(final.totals.fail, 0); assert.equal(final.exitCode, 0);
const redLabels = ['01a-private-junction-red', '02a-effective-acl-red', '03a-posix-logic-red', '04a-bootstrap-io-red', '05a-native-shutdown-red', '06a-hardlink-red', '09a-server-private-io-red'];
const red = [];
for (const label of redLabels) {
  const result = JSON.parse(await readFile(join(evidence, label + '.json'), 'utf8'));
  const log = await readFile(join(evidence, label + '.tap'), 'utf8');
  assert.equal(result.exitCode, 1); assert.ok(result.totals.fail > 0); assert.ok(log.includes('ERR_ASSERTION'));
  red.push({ label, tests: result.totals.tests, pass: result.totals.pass, fail: result.totals.fail, expectedAssertionObserved: true });
}
const typecheck = JSON.parse(await readFile(join(evidence, '17-final-typecheck.json'), 'utf8'));
const supplemental = JSON.parse(await readFile(join(evidence, '16-auxiliary-clockpool-red.json'), 'utf8'));
const auxiliary = JSON.parse(await readFile(join(evidence, 'last-cleanup-server-clockpool.json'), 'utf8'));
assert.equal(supplemental.totals.tests, 1); assert.equal(auxiliary.cleanupConfirmed, true);
const combined = { tests: final.totals.tests + supplemental.totals.tests, pass: final.totals.pass + supplemental.totals.pass, fail: final.totals.fail + supplemental.totals.fail };
const processChecks = [];
for (const mode of ['success', 'pool', 'pgctl', 'pgctl-success-without-stop', 'server-app', 'server-pool']) {
  const facts = JSON.parse(await readFile(join(evidence, 'last-cleanup-' + mode + '.json'), 'utf8'));
  assert.equal(facts.cleanupConfirmed, true); assert.equal(facts.retryStopped, true); assert.equal(facts.retryResolved, true); assert.equal(facts.fallbackRequired, false);
  processChecks.push(facts);
}
const ports = [];
for (const port of [55495, 4840, 4841, 4842, 4843, 4844]) { const free = await portFree(port); assert.equal(free, true); ports.push({ port, free }); }
const dir = await fixture(); let acl;
try {
  const parentBefore = (await powershell(dir, '(Get-Acl -LiteralPath ([System.IO.Path]::GetDirectoryName($env:EDGE_REVIEW_TARGET))).Sddl')).stdout;
  const file = join(dir, 'acl-evidence.txt'); await writeFile(file, 'synthetic private ACL fixture\n');
  await addPublicRead(dir); await addPublicRead(file);
  const extraBefore = !(await aclFacts(dir)).serviceOnly && !(await aclFacts(file)).serviceOnly;
  await secureAccountDirectory(dir); await securePilotFile(file);
  const directory = await aclFacts(dir), secretFile = await aclFacts(file);
  const child = join(dir, 'new-child'); await mkdir(child); const childFile = join(child, 'new.txt'); await writeFile(childFile, 'synthetic child\n');
  const inheritedDirectory = await aclFacts(child), inheritedFile = await aclFacts(childFile);
  const parentAfter = (await powershell(dir, '(Get-Acl -LiteralPath ([System.IO.Path]::GetDirectoryName($env:EDGE_REVIEW_TARGET))).Sddl')).stdout;
  acl = { realWindowsDacl: true, explicitEveryoneAndUsersPresentBefore: extraBefore, directoryServiceOnly: directory.serviceOnly, directoryProtected: directory.protected, directoryOIAndCI: directory.inheritable, fileServiceOnly: secretFile.serviceOnly, fileProtected: secretFile.protected, newDirectoryOnlyServiceInherited: inheritedDirectory.serviceOnly && inheritedDirectory.inheritedOnly, newFileOnlyServiceInherited: inheritedFile.serviceOnly && inheritedFile.inheritedOnly, dataParentAclUnchanged: parentBefore === parentAfter, rawAclOrUsernamesLogged: false };
  for (const [name, value] of Object.entries(acl)) if (name !== 'rawAclOrUsernamesLogged') assert.equal(value, true, name);
} finally { await removeFixture(dir); }
const residualFixtures = (await readdir(data)).filter(name => /^(edge-account-review-files-|review-cleanup-)/.test(name));
assert.equal(residualFixtures.length, 0, 'only own fixture names checked; no other data removed');
const system = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
const scan = "$ErrorActionPreference='Stop';$p=@(Get-CimInstance Win32_Process|Where-Object {($_.Name -eq 'postgres.exe' -or $_.Name -eq 'node.exe') -and $_.CommandLine -match 'chefosEdge[\\\\/]\\.data[\\\\/](edge-account-review-files-|review-cleanup-)'});[pscustomobject]@{ownedResidualProcessCount=$p.Count}|ConvertTo-Json -Compress";
const processOutput = await exec(system, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(scan, 'utf16le').toString('base64')], { windowsHide: true, timeout: 15_000 });
const ownedProcesses = JSON.parse(processOutput.stdout.trim()); assert.equal(ownedProcesses.ownedResidualProcessCount, 0);
const core = join(root, '.runtime/core');
const head = execFileSync('git', ['-C', core, 'rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true }).trim();
const coreStatus = execFileSync('git', ['-C', core, 'status', '--porcelain'], { encoding: 'utf8', windowsHide: true }).trim();
let noCredentialMaterialInEvidence = true;
for (const name of await readdir(evidence)) {
  if (!/\.(tap|json)$/.test(name)) continue;
  const text = await readFile(join(evidence, name), 'utf8');
  if (/postgresql:\/\/|-----BEGIN (?:RSA )?PRIVATE KEY-----|"private_jwk"\s*:|scrypt:[0-9a-f]{32}:/i.test(text)) noCredentialMaterialInEvidence = false;
}
assert.equal(noCredentialMaterialInEvidence, true);
const inventory = (await readdir(join(root, 'tests'))).filter(name => /^review-(files|cleanup).*\.test\.ts$/.test(name)).map(name => 'tests/' + name).sort();
const summary = {
  round: 1, targetAcceptancePassed: combined.fail === 0, ownedScopeFocusedPassed: true, combinedTotals: combined, focused: final, supplementalClockPool: { result: supplemental, facts: auxiliary }, parsedNamedPassCount: passedNames.length, focusedTestFiles: inventory,
  sourceFilesModifiedByThisAgent: ['src/cloud/private-files.ts', 'src/cloud/account.ts', 'src/cloud/server.ts', 'src/runtime/pilot-database.ts'],
  newSupportFiles: (await readdir(join(root, 'tests/support/review-files'))).map(name => 'tests/support/review-files/' + name).sort(),
  existingTestFilesModifiedByThisAgent: [], redEvidence: red, typecheckPassed: typecheck.exitCode === 0,
  acl, processChecks, ports, residualOwnFixtureCount: residualFixtures.length, ...ownedProcesses,
  baselineCoreCommitMatches: head === '7c580613fb3bdd0b486d2665d73e02ed4506a549', baselineCoreTrackedAndUntrackedClean: coreStatus === '',
  onlineApiOrVaultUsed: false, privateCorePortalSourcesModifiedByThisAgent: false, globalKillUsed: false, noCredentialMaterialInEvidence,
  priorIntegrationBlocker: { runtimePoolRetryResolvedBySibling: true, auxiliaryClockPoolRejectionStillBlocks: !auxiliary.retryResolved, source: 'src/cloud/runtime.ts', finalIntegratedRuntimePoolRetryPassed: processChecks.find(x => x.mode === 'server-pool').retryResolved, evidence: '16-auxiliary-clockpool-red.tap' },
  limits: ['POSIX modes: logic-only instrumented branch on Windows, not Linux/non-root homologation.', 'Only isolated review fixture PostgreSQL 55495 and HTTPS ports 4840..4844; no global suite, GUI, pilot, other PostgreSQL or cloud account exercised.', 'Supplemental auxiliary clockPool.end rejection produced verified RED: memoized rejected clockClosing prevents retry. Fix belongs to runtime.ts owner; rescue ended only the test-owned auxiliary pool.', 'Concurrent malicious namespace replacement beyond tested guard seams is not a handle-relative kernel confinement proof.']
};
await writeFile(join(evidence, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
console.log(JSON.stringify({ targetAcceptancePassed: summary.targetAcceptancePassed, ownedScopeFocusedPassed: true, ...combined, typecheckPassed: summary.typecheckPassed, realAclChecksPassed: true, portsFree: ports.every(x => x.free), residualOwnFixtureCount: residualFixtures.length, ownedResidualProcessCount: ownedProcesses.ownedResidualProcessCount, baselineCoreCommitMatches: summary.baselineCoreCommitMatches, baselineCoreClean: summary.baselineCoreTrackedAndUntrackedClean, noCredentialMaterialInEvidence, summary: 'test-results/account-onboarding/fixes/files/summary.json' }));
