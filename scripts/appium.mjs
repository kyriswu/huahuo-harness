import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const envFile = join(root, '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

const require = createRequire(import.meta.url);
const packagePath = require.resolve('appium/package.json');
const appium = join(dirname(packagePath), require(packagePath).bin.appium);
const temporary = join(root, '.harness', 'appium-tmp');
const env = { ...process.env, APPIUM_TMP_DIR: temporary };
// Appium discovers both drivers from this project's pinned npm dependencies.
delete env.APPIUM_HOME;

if (process.platform === 'darwin') {
  const sdk = join(homedir(), 'Library', 'Android', 'sdk');
  const androidStudioJdk = '/Applications/Android Studio.app/Contents/jbr/Contents/Home';
  if (!env.ANDROID_HOME) {
    env.ANDROID_HOME = env.ANDROID_SDK_ROOT || (existsSync(sdk) ? sdk : undefined);
  }
  if (!env.JAVA_HOME && existsSync(join(androidStudioJdk, 'bin', 'java'))) {
    env.JAVA_HOME = androidStudioJdk;
  }
}

env.PATH = [
  env.ANDROID_HOME && join(env.ANDROID_HOME, 'platform-tools'),
  env.JAVA_HOME && join(env.JAVA_HOME, 'bin'),
  env.PATH,
].filter(Boolean).join(delimiter);

await mkdir(temporary, { recursive: true, mode: 0o700 });

function run(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [appium, ...args], {
      cwd: root,
      env,
      stdio: 'inherit',
    });
    const interrupt = () => child.kill('SIGINT');
    const terminate = () => child.kill('SIGTERM');
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', terminate);
    child.once('error', reject);
    child.once('close', (status, signal) => {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', terminate);
      resolve(status ?? (signal === 'SIGINT' ? 130 : 143));
    });
  });
}

if (process.argv[2] === 'setup') {
  const android = await run(['driver', 'doctor', 'uiautomator2']);
  const ios = await run(['driver', 'doctor', 'xcuitest']);
  process.exitCode = android || ios;
} else {
  const port = env.HARNESS_APPIUM_PORT ?? '4723';
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65_535) {
    throw new Error('HARNESS_APPIUM_PORT must be an integer from 1 to 65535');
  }
  const configFile = join(temporary, 'server.json');
  await writeFile(configFile, '{}\n', { mode: 0o600 });
  process.exitCode = await run(['server', '--config', configFile, '--address', '127.0.0.1', '--port', port]);
}
