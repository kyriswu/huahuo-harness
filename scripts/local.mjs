import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

const children = new Set();
let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  process.exitCode = code;
  for (const child of children) child.kill('SIGTERM');
}

function launch(script, args = []) {
  const child = spawn(process.execPath, [script, ...args], { stdio: 'inherit' });
  children.add(child);
  child.once('error', (error) => { console.error(error.message); stop(1); });
  child.once('exit', (code) => { children.delete(child); stop(code ?? 1); });
}

for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stop());
const cloud = process.env.HARNESS_CLOUD_URL || 'http://127.0.0.1:4111';
const appium = process.env.HARNESS_APPIUM_URL || `http://127.0.0.1:${process.env.HARNESS_APPIUM_PORT || 4723}`;
launch(resolve('scripts/cloud.mjs'), ['dev']);
launch(resolve('scripts/appium.mjs'));

async function ready(url) {
  const deadline = performance.now() + 45_000;
  while (!stopping && performance.now() < deadline) {
    const response = await fetch(url, { signal: AbortSignal.timeout(1_500) }).catch(() => undefined);
    if (response?.ok) return true;
    await wait(500);
  }
  return false;
}
const available = await Promise.all([ready(new URL('/admin', cloud)), ready(new URL('/status', appium))]);
if (!stopping && available.every(Boolean)) {
  launch('--import', ['tsx', resolve('src/runner/index.ts')]);
  console.log(`花火 Harness Admin: ${new URL('/admin', cloud)}`);
} else if (!stopping) {
  console.error('Admin 或 Appium 未能在时限内启动。');
  stop(1);
}
