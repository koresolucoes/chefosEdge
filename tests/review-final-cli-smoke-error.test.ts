import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const run=promisify(execFile);
test('logic-only pilot double: smoke error survives failed bounded cleanup and first cleanup error survives the retry',{timeout:20000},async()=>{
  const scratch='C:/Users/Kores/AppData/Local/hermes/profiles/chefos/cache/scratch';
  let stdout='';
  try{await run(process.execPath,['--experimental-test-module-mocks','--disable-warning=ExperimentalWarning','--import','tsx','tests/support/review-final-lifecycle/smoke-error-probe.mjs'],{windowsHide:true,timeout:15000,env:{...process.env,TEMP:scratch,TMP:scratch,TMPDIR:scratch}});assert.fail('CLI must retain exitCode=1');}
  catch(error:any){assert.equal(error.code,1);stdout=error.stdout;}
  const facts=JSON.parse(stdout.trim().split(/\r?\n/).at(-1)!);
  assert.equal(facts.originalRetained,true,'Cleanup replaced the original smoke failure');
  assert.equal(facts.firstCleanupRetained,true);assert.equal(facts.secondReplacedFirst,false);assert.equal(facts.stopCalls,3);assert.equal(facts.closed,true);
});
