import { spawn } from 'node:child_process';

export function startMacIdleSleepPrevention(shutdown: AbortSignal) {
  if (process.platform !== 'darwin' || shutdown.aborted) return;
  function start() {
    if (shutdown.aborted) return;
    const assertion = spawn('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' });
    assertion.unref();
    // -w lets macOS release the assertion automatically when this Runner exits.
    assertion.once('error', (error) => {
      console.warn('Could not prevent Mac idle sleep:', error.message);
    });
    assertion.once('close', () => {
      if (!shutdown.aborted) setTimeout(start, 5_000).unref();
    });
  }
  start();
}
