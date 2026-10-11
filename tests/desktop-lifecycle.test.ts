import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import { observeDesktopLifecycle } from '../src/runtime/desktop-lifecycle.js';

function fixture() {
  const input = new PassThrough(), output = new PassThrough(), errorOutput = new PassThrough();
  const signals = new EventEmitter();
  const failures: unknown[] = [];
  const lifecycle = observeDesktopLifecycle({ output, errorOutput, signals, onFailure: error => { failures.push(error); } });
  return { input, output, errorOutput, signals, failures, lifecycle, dispose() {
    lifecycle.dispose(); input.destroy(); output.destroy(); errorOutput.destroy();
  } };
}

for (const source of ['interface', 'stdin'] as const) {
  test('logic: ' + source + ' error during bootstrap is absorbed by readline and stops the eventual pilot once', async () => {
    const f = fixture();
    try {
      const channel = f.lifecycle.observeInput(f.input);
      const emitter = source === 'interface' ? channel : f.input;
      assert.doesNotThrow(() => emitter.emit('error', new Error('PIPE_TEST_ERROR')), 'A stdin listener alone does not handle readline Interface errors');
      let stopped = 0;
      const pending = f.lifecycle.attach(async () => { stopped++; });
      assert.ok(pending, 'The bootstrap stop request was not retained');
      await pending;
      await f.lifecycle.stop();
      assert.equal(stopped, 1);
      assert.deepEqual(f.failures, []);
      for (const late of [channel, f.input, f.output, f.errorOutput]) {
        assert.doesNotThrow(() => late.emit('error', new Error('LATE_PIPE_TEST_ERROR')));
        assert.equal(late.listenerCount('error'), 1, 'Only a closure-free error guard should survive disposal');
      }
      assert.equal(f.signals.listenerCount('SIGINT'), 0); assert.equal(f.signals.listenerCount('SIGTERM'), 0);
    } finally { f.dispose(); }
  });
}

test('logic: broken stderr does not abort cleanup or the sanitized failure reporter', async () => {
  const output = new PassThrough(), signals = new EventEmitter();
  const errorOutput = new Writable({ write(_chunk, _encoding, callback) { callback(Object.assign(new Error('PIPE_TEST_ERROR'), { code: 'EPIPE' })); } });
  const failures: unknown[] = [];
  const lifecycle = observeDesktopLifecycle({ output, errorOutput, signals, onFailure: error => {
    failures.push(error); lifecycle.writeError('EDGE_SHUTDOWN_FAILED\n');
  } });
  try {
    lifecycle.writeError('Preparing local services\n');
    await setImmediate();
    let stopped = 0;
    const pending = lifecycle.attach(async () => { stopped++; throw new Error('EDGE_SHUTDOWN_FAILED'); });
    assert.ok(pending);
    await assert.rejects(pending, { message: 'EDGE_SHUTDOWN_FAILED' });
    assert.equal(stopped, 1); assert.equal(failures.length, 1);
    assert.doesNotThrow(() => errorOutput.emit('error', new Error('LATE_PIPE_TEST_ERROR')));
    assert.equal(signals.listenerCount('SIGTERM'), 1, 'Failed cleanup retains signal retry');
  } finally { lifecycle.dispose(); output.destroy(); errorOutput.destroy(); }
});

test('logic: simultaneous channel, output and signal failures keep cleanup idempotent and observed until it finishes', async () => {
  const f = fixture();
  let release!: () => void;
  const gate = new Promise<void>(accept => { release = accept; });
  let stopped = 0;
  try {
    const channel = f.lifecycle.observeInput(f.input);
    f.lifecycle.attach(async () => { stopped++; await gate; });
    channel.emit('error', new Error('PIPE_TEST_ERROR'));
    f.input.emit('error', new Error('PIPE_TEST_ERROR'));
    f.output.emit('error', new Error('PIPE_TEST_ERROR'));
    f.errorOutput.emit('error', new Error('PIPE_TEST_ERROR'));
    f.signals.emit('SIGINT'); f.signals.emit('SIGTERM');
    await setImmediate();
    assert.equal(stopped, 1);
    assert.doesNotThrow(() => channel.emit('error', new Error('PIPE_TEST_ERROR')));
    const closing = f.lifecycle.stop(); release(); await closing;
    assert.equal(stopped, 1); assert.deepEqual(f.failures, []);
  } finally { release(); f.dispose(); }
});

test('logic: repeated lifecycle disposal leaves no accumulated supervision listeners', () => {
  const input = new PassThrough(), output = new PassThrough(), errorOutput = new PassThrough(), signals = new EventEmitter();
  try {
    for (let i = 0; i < 20; i++) {
      const lifecycle = observeDesktopLifecycle({ output, errorOutput, signals, onFailure: () => assert.fail('Unexpected cleanup failure') });
      const channel = lifecycle.observeInput(input);
      lifecycle.dispose(); lifecycle.dispose();
      assert.equal(channel.listenerCount('error'), 1);
      assert.equal(channel.listenerCount('line'), 0); assert.equal(channel.listenerCount('close'), 0);
      for (const stream of [input, output, errorOutput]) {
        assert.equal(stream.listenerCount('error'), 1); assert.equal(stream.listenerCount('close'), 0);
      }
      assert.equal(input.listenerCount('data'), 0); assert.equal(input.listenerCount('end'), 0);
      assert.equal(signals.listenerCount('SIGINT'), 0); assert.equal(signals.listenerCount('SIGTERM'), 0);
    }
  } finally { input.destroy(); output.destroy(); errorOutput.destroy(); }
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  test('logic: early ' + signal + ' is retained before attaching the pilot', async () => {
    const f = fixture();
    try {
      f.signals.emit(signal);
      let stopped = 0;
      const pending = f.lifecycle.attach(async () => { stopped++; });
      assert.ok(pending); await pending;
      assert.equal(stopped, 1); assert.deepEqual(f.failures, []);
    } finally { f.dispose(); }
  });
}
