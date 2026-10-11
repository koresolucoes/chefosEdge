import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';

const root = resolve('test-results/account-onboarding/fixes/grant');
const names = (await readdir(root)).filter(name=>name.endsWith('.tap')).sort();
const logs: Record<string, {tests:number;pass:number;fail:number;cancelled:number;skipped:number}> = {};
for (const name of names) {
  const text=await readFile(join(root,name),'utf8');
  const fields: Record<string,number>={};
  for (const field of ['tests','pass','fail','cancelled','skipped']) {
    const matches=[...text.matchAll(new RegExp('^(?:# |ℹ )'+field+' (\\d+)$','gm'))];
    assert.equal(matches.length,1,'one complete final summary for '+name+'/'+field);
    fields[field]=Number(matches[0][1]);
  }
  assert.equal(fields.pass+fields.fail+fields.cancelled+fields.skipped,fields.tests,name+' reconciled total');
  logs[name]=fields as typeof logs[string];
  // Report only booleans if a secret pattern appears, never dump the match itself.
  assert.equal(/scrypt:[0-9a-f]{32}:[0-9a-f]{128}|\b759241\b|-----BEGIN (?:RSA )?PRIVATE KEY-----|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}/i.test(text),false,'secret material must not appear in '+name);
}
const sourceTests=(await readdir(resolve('tests'))).filter(name=>/^review-grant-.*\.test\.ts$/.test(name)).sort();
let expected=0;
for (const name of sourceTests) expected += [...(await readFile(resolve('tests',name),'utf8')).matchAll(/^test\(/gm)].length;
const final=logs['18-focused-green.tap'];
assert.equal(final.tests,expected); assert.equal(final.pass,expected); assert.equal(final.fail,0);
assert.equal(final.cancelled,0); assert.equal(final.skipped,0);
const behavioralRed=['01-row-lock-red.tap','03-commit-red.tap','07-clock-expiry-red.tap','09-import-short-red.tap','12-renewal-red.tap','16-clock-stop-red.tap','17-managed-commit-red.tap'];
for (const name of behavioralRed) assert.equal(logs[name].fail,1);
const observations=(await readFile(join(root,'observations.jsonl'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
const latest=(id:string)=>observations.filter(item=>item.id===id).at(-1);
assert.equal(latest('row-lock-result').accountUnchanged,true);
assert.equal(latest('commit-result').commitRejected,true);
assert.equal(latest('expiry-latch-native-durability').backwardsAfterNativeRestartRejected,true);
assert.equal(latest('failed-command-result').independentObservationRetained,true);
assert.equal(latest('sql-sample-result').exactRejectedSqlSampleRetained,true);
assert.equal(latest('import-short-result').receiptAbsent,true);
assert.equal(latest('renewal-result').committed,true);
assert.equal(latest('early-check-result').accountUnchanged,true);
assert.equal((await readFile(join(root,'typecheck-final.log'),'utf8')).trim(),'');
console.log(JSON.stringify({
  finalGate:final, expectedTestsParsedFromOwnedSources:expected, logTotals:logs, behavioralRed,
  setupOrHarnessFailuresNotBehavioralRed:['04-commit-locks-green.tap: sibling ACL intermediate failure','06-clock-expiry-red.tap: fixture clock initially earlier than import watermark','10-import-short-green.tap: expired before materialization lock','15-focused-green.tap: 5-second fixture TTL expired before import; natural expiry now 25 seconds'],
  typecheck:{command:'"C:/Users/Kores/chefosEdge/.runtime/node/node.exe" node_modules/typescript/bin/tsc --noEmit',passed:true},
  finalCommand:'"C:/Users/Kores/chefosEdge/.runtime/node/node.exe" --import tsx --test --test-reporter=tap --test-concurrency=1 tests/review-grant-*.test.ts',
  modifiedProductionFiles:['src/cloud/grant.ts','src/cloud/database.ts','src/cloud/runtime.ts'],
  newTestFiles:sourceTests.map(name=>'tests/'+name),
  acceptance:{realPostgres:true,realAccountRowLockWait:true,expiredCommitRolledBack:true,observationsCommitIndependentlyIncludingRejectedCommands:true,nativeRestartDurability:true,failedCoreConstraintDoesNotEraseObservation:true,sqlSampleMicrosecondsPreserved:true,jwtSecondExpiryRollsBackImportAndReceipt:true,concurrentRenewalCommitsOnce:true,runtimeClockPrivilegesNotWidened:true,noHumanSessionOrAutomaticClockIn:true,logSecretScanPassed:true},
  architectureLimit:JSON.parse(await readFile(join(root,'sql-only-limit.json'),'utf8')),
  scopeLimits:['Managed pool required for autonomous clock durability; unmanaged SQL-only abort cannot preserve its observation','Import validates both deadlines after binding lock and immediately before COMMIT; no WAL/fsync timestamp guarantee is claimed','Native Windows fixture only; no Linux, production, online account, browser, install or deploy verification'],
},null,2));
