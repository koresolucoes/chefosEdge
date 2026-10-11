import type { Readable, Writable } from 'node:stream';
import { createInterface, type Interface } from 'node:readline';
import type { EventEmitter } from 'node:events';

const ignoreLateError = () => {};

/** Observe supervision pipes before bootstrap; retain one closure-free late-error guard. */
export function observeDesktopLifecycle(options: {
  output?: Writable;
  errorOutput?: Writable;
  signals?: EventEmitter;
  onFailure: (error: unknown) => void;
}) {
  const output = options.output ?? process.stdout;
  const errorOutput = options.errorOutput ?? process.stderr;
  const signals = options.signals ?? process;
  const observedSignals = ['SIGINT', 'SIGTERM'] as const;
  let outputBroken = false, errorOutputBroken = false, stopRequested = false, disposed = false;
  let stopPilot: (() => Promise<void>) | undefined;
  let closing: Promise<void> | undefined;
  let input: Readable | undefined, channel: Interface | undefined;
  const onLine = (line: string) => { if (line === 'stop') requestStop(); };

  function requestStop(): void {
    if (disposed) return;
    stopRequested = true;
    if (stopPilot && !closing) {
      closing = Promise.resolve().then(stopPilot).then(dispose, error => {
        // Failure is not shutdown: keep signals/stdin and the original rejection.
        // Report while this attempt is still in flight, so a broken error pipe
        // cannot recursively start another attempt from the reporter itself.
        try { options.onFailure(error); } catch { /* preserve the cleanup error */ }
        throw error;
      }).finally(() => { if (!disposed) closing = undefined; });
      // Events cannot await; observe rejection without changing the returned promise.
      void closing.catch(ignoreLateError);
    }
  }
  const outputFailed = () => { if (!outputBroken) { outputBroken = true; requestStop(); } };
  const errorOutputFailed = () => { if (!errorOutputBroken) { errorOutputBroken = true; requestStop(); } };
  for (const signal of observedSignals) signals.on(signal, requestStop);
  output.on('error', outputFailed).on('close', outputFailed);
  errorOutput.on('error', errorOutputFailed).on('close', errorOutputFailed);

  function write(stream: Writable, text: string, broken: boolean, failed: () => void): void {
    if (broken || stream.destroyed) { failed(); return; }
    try { stream.write(text, error => { if (error) failed(); }); }
    catch { failed(); }
  }
  function dispose(): void {
    if (disposed) return;
    disposed = true;
    for (const signal of observedSignals) signals.removeListener(signal, requestStop);
    if (input && channel) {
      input.removeListener('end', requestStop).removeListener('close', requestStop).removeListener('error', requestStop);
      channel.removeListener('line', onLine).removeListener('close', requestStop).removeListener('error', requestStop);
      channel.close(); input.pause();
      for (const emitter of [input, channel]) if (!emitter.listeners('error').includes(ignoreLateError)) emitter.on('error', ignoreLateError);
    }
    for (const [stream, failed] of [[output, outputFailed], [errorOutput, errorOutputFailed]] as const) {
      stream.removeListener('error', failed).removeListener('close', failed);
      // A pending write can emit after cleanup; do not retain a pilot/CLI closure forever.
      if (!stream.listeners('error').includes(ignoreLateError)) stream.on('error', ignoreLateError);
    }
  }
  return {
    observeInput(stream: Readable = process.stdin) {
      input = stream;
      input.on('end', requestStop).on('close', requestStop).on('error', requestStop);
      channel = createInterface({ input, terminal: false });
      channel.on('line', onLine).on('close', requestStop).on('error', requestStop);
      if (input.readableEnded || input.destroyed) requestStop();
      return channel;
    },
    writeOutput(text: string) { write(output, text, outputBroken, outputFailed); },
    writeError(text: string) { write(errorOutput, text, errorOutputBroken, errorOutputFailed); },
    attach(stop: () => Promise<void>) {
      stopPilot = stop;
      if (stopRequested) requestStop();
      return closing;
    },
    stop() { requestStop(); return closing ?? Promise.resolve(); },
    dispose,
  };
}
