import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';

const root = fileURLToPath(new URL('../', import.meta.url));
const data = resolve(root, '.harness');
const desktop = join(homedir(), 'Library', 'Application Support', 'com.hangzhouchuda.huahuo-runner');
const installed = join(homedir(), 'Applications', '花火 Runner.app/Contents/MacOS/HuahuoRunner');
const useAgent = process.platform === 'darwin' && !process.env.HARNESS_GO_RUNNER_BIN && !process.env.HARNESS_GO_RUNNER_CONFIG
  && existsSync(installed) && existsSync(join(homedir(), 'Library/LaunchAgents/com.hangzhouchuda.huahuo-runner.plist'));
const binary = useAgent ? installed : process.env.HARNESS_GO_RUNNER_BIN || [
  resolve(data, 'bin/runner-go'),
  ...[join(homedir(), 'Applications'), '/Applications'].map((dir) => join(dir, '花火 Runner.app/Contents/Resources/bin/runner-go')),
].find(existsSync);
if (!binary || !existsSync(binary)) {
  throw new Error('请在设备页安装花火 Runner，或在 runner-go 目录执行 go build -o ../.harness/bin/runner-go ./cmd/runner-go。');
}
const config = process.env.HARNESS_GO_RUNNER_CONFIG || [resolve(data, 'runner-go.json'), join(desktop, 'config.json')].find(existsSync);
if (config && !existsSync(config)) throw new Error('找不到指定的 Go Runner 私有配置文件。');
const children = new Set();
let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  process.exitCode = code;
  for (const child of children) child.kill('SIGTERM');
}
function launch(command, args, env) {
  const child = spawn(command, args, { cwd: root, stdio: 'inherit', env });
  children.add(child);
  child.once('error', (error) => { console.error(error.message); stop(1); });
  child.once('exit', (code) => { children.delete(child); stop(code ?? 1); });
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stop());
const runnerOnly = process.argv.includes('--runner-only');
if (!runnerOnly) {
  launch(process.execPath, [resolve(root, 'scripts/cloud.mjs'), 'dev'], process.env);
  const admin = new URL('/admin', process.env.HARNESS_CLOUD_URL || 'http://127.0.0.1:4111');
  const deadline = performance.now() + 45_000;
  while (!stopping) {
    const response = await fetch(admin, { signal: AbortSignal.timeout(1_500) }).catch(() => undefined);
    if (response?.ok) { console.log('花火 Harness Admin', admin.href); break; }
    if (performance.now() >= deadline) { console.error('Admin 启动超时。'); stop(1); break; }
    await wait(500);
  }
}
if (!stopping) {
  // Only the Cloud process needs the operator, model and notification credentials.
  const runnerKeys = new Set(['HARNESS_CLOUD_URL', 'HARNESS_NODE_ID', 'HARNESS_RUNNER_TOKEN', 'HARNESS_RUNNER_STATE',
    'HARNESS_ANDROID_APP_ID', 'HARNESS_IOS_APP_ID', 'HARNESS_ADB_PATH', 'HARNESS_AAPT2_PATH', 'HARNESS_DEVICE_IDS',
    'HARNESS_IOS_LEGACY_TOOL', 'HARNESS_WDA_UDID', 'HARNESS_WDA_BUNDLE_ID', 'HARNESS_WDA_SIGNED_APP', 'HARNESS_ANDROID_EMULATOR_ID', 'HARNESS_ANDROID_OSS_ALLOWED_ORIGINS',
    'HARNESS_ANDROID_OSS_CACHE_MIB', 'HARNESS_ALLOW_SCREENSHOTS', 'HARNESS_VISION_RECOVERY']);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => runnerKeys.has(key) ||
    /^(HOME|USER|LOGNAME|PATH|TMPDIR|LANG|LC_\w+|DEVELOPER_DIR|ANDROID_HOME|ANDROID_SDK_ROOT|ADB_SERVER_SOCKET|ADB_VENDOR_KEYS|SSH_AUTH_SOCK|SSL_CERT_FILE|SSL_CERT_DIR|SYSTEMROOT|TMP|TEMP)$/.test(key)));
  if (useAgent) {
    const child = spawn(installed, ['enable'], { env, stdio: 'inherit' });
    child.once('error', (error) => { console.error(error.message); stop(1); });
    child.once('exit', (code) => { if (code) stop(code); });
  } else {
    launch(binary, ['run', ...(config ? ['--config', config] : [])], env);
  }
}
