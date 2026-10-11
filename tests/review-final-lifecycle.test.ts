import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { observeDesktopLifecycle } from '../src/runtime/desktop-lifecycle.js';

test('RAM only: a rejected cleanup is not success and later stop reaches the retained callback', async () => {
  const input = new PassThrough(), output = new PassThrough(), errorOutput = new PassThrough(), signals = new EventEmitter();
  const failures:unknown[]=[];
  const failure=new Error('PILOT_POOL_SHUTDOWN_FAILED');
  const lifecycle=observeDesktopLifecycle({output,errorOutput,signals,onFailure:error=>{failures.push(error);}});
  const channel=lifecycle.observeInput(input);
  let calls=0;
  lifecycle.attach(async()=>{calls++;if(calls===1)throw failure;});
  try {
    await assert.rejects(lifecycle.stop(), error=>error===failure, 'Original cleanup rejection must remain visible');
    assert.equal(signals.listenerCount('SIGTERM'),1,'Retain signal retry after failure');
    assert.equal(channel.listenerCount('line'),1,'Retain private stop channel after failure');
    assert.deepEqual(failures,[failure]);
    input.write('stop\n');await setImmediate();
    await lifecycle.stop();
    assert.equal(calls,2,'A failed attempt must not be memoized');
    assert.equal(signals.listenerCount('SIGTERM'),0,'Only successful cleanup disposes supervision');
    assert.equal(channel.listenerCount('line'),0);
  } finally { lifecycle.dispose();input.destroy();output.destroy();errorOutput.destroy(); }
});

test('RAM only: failed stderr during failure reporting does not recurse into unlimited cleanup', async()=>{
  const input=new PassThrough(),output=new PassThrough(),errorOutput=new PassThrough(),signals=new EventEmitter();
  const failure=new Error('PILOT_POSTGRES_SHUTDOWN_FAILED');let calls=0,reports=0;
  const lifecycle=observeDesktopLifecycle({output,errorOutput,signals,onFailure:()=>{reports++;errorOutput.destroy();lifecycle.writeError('PILOT_POSTGRES_SHUTDOWN_FAILED\n');}});
  lifecycle.observeInput(input);lifecycle.attach(async()=>{calls++;throw failure;});
  try {
    await assert.rejects(lifecycle.stop(),error=>error===failure);
    await setImmediate();await setImmediate();
    assert.equal(calls,1);assert.equal(reports,1);
    assert.equal(signals.listenerCount('SIGTERM'),1);
    await assert.rejects(lifecycle.stop(),error=>error===failure);
    assert.equal(calls,2,'Explicit retry remains possible despite closed stderr');
  }finally{lifecycle.dispose();input.destroy();output.destroy();errorOutput.destroy();}
});
