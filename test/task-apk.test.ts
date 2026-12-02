import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { prepareAndroidTaskApk } from '../src/runner/task-apk.js';

const appId = 'com.example.huahuo';
const bytes = Buffer.from('test APK bytes');
const apkId = createHash('sha256').update(bytes).digest('hex');
const previousHash = 'a'.repeat(64);
const signal = new AbortController().signal;

function fixture(t: TestContext, installedHash?: string, packageName = appId, installation?: 'restricted' | 'timeout') {
  const folder = mkdtempSync(join(tmpdir(), 'huahuo-task-apk-fixture-'));
  const { PATH, ANDROID_HOME } = process.env;
  process.env.PATH = [folder, PATH].filter(Boolean).join(delimiter);
  process.env.ANDROID_HOME = folder;
  t.after(() => {
    if (PATH === undefined) delete process.env.PATH;
    else process.env.PATH = PATH;
    if (ANDROID_HOME === undefined) delete process.env.ANDROID_HOME;
    else process.env.ANDROID_HOME = ANDROID_HOME;
    rmSync(folder, { recursive: true, force: true });
  });
  const buildTools = join(folder, 'build-tools', '36.0.0');
  mkdirSync(buildTools, { recursive: true });
  const calls = join(folder, 'calls');
  const installed = join(folder, 'installed');
  writeFileSync(calls, '');
  writeFileSync(installed, installedHash ?? '');
  writeFileSync(join(buildTools, 'aapt2'), `#!${process.execPath}\nconsole.log(${JSON.stringify(packageName)});\n`, { mode: 0o700 });
  writeFileSync(join(folder, 'adb'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] !== '-t' || args[1] !== '42') process.exit(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');
const hash = fs.readFileSync(${JSON.stringify(installed)}, 'utf8');
if (args[2] === 'install') {
  if (${installation === 'restricted'}) {
    console.error('Failure [INSTALL_FAILED_USER_RESTRICTED]');
    process.exit(1);
  }
  if (${installation === 'timeout'}) {
    setTimeout(() => process.exit(6), 10_000);
    return;
  }
  const data = fs.readFileSync(args.at(-1));
  fs.writeFileSync(${JSON.stringify(installed)}, require('node:crypto').createHash('sha256').update(data).digest('hex'));
  console.log('Success');
} else if (args[3] === 'pm' && args[4] === 'list') {
  if (hash) console.log('package:${appId}');
} else if (args[3] === 'pm' && args[4] === 'path') {
  console.log('package:/data/app/~~abc==/${appId}-def==/base.apk');
} else if (args[3] === 'sha256sum') {
  console.log(hash + '  ' + args.at(-1));
} else if (args[3] === 'dumpsys') {
  console.log('User (current): deviceLocked=0');
} else process.exit(3);
`, { mode: 0o700 });
  const download = t.mock.fn(async () => new Response(bytes));
  return {
    options: { appId, apkId, signal, canInstall: true, target: async () => '42', authorizeInstall: async () => {}, download, report: () => {} },
    download,
    hash: () => readFileSync(installed, 'utf8'),
    installs: () => readFileSync(calls, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[]).filter((args) => args[2] === 'install'),
  };
}

test('installs a verified task APK on the bound transport and verifies the installed bytes', async (t) => {
  const state = fixture(t, previousHash);
  await prepareAndroidTaskApk(state.options);
  const [install] = state.installs();
  assert.equal(state.hash(), apkId);
  assert.equal(state.installs().length, 1);
  assert.deepEqual(install.slice(0, -1), ['-t', '42', 'install', '--no-incremental', '-r', '--pkg', appId]);
});

test('reuses the exact APK without requesting an already installed binary', async (t) => {
  const state = fixture(t, apkId);
  await prepareAndroidTaskApk(state.options);
  assert.equal(state.download.mock.callCount(), 0);
  assert.deepEqual(state.installs(), []);
});

test('resuming a case never downloads or replaces a different build', async (t) => {
  const state = fixture(t, previousHash);
  await assert.rejects(prepareAndroidTaskApk({ ...state.options, canInstall: false }), /重新发起/);
  assert.equal(state.download.mock.callCount(), 0);
  assert.deepEqual(state.installs(), []);
});

test('rejects download corruption and wrong package names before any installation', async (t) => {
  const state = fixture(t, undefined, 'com.other.app');
  await assert.rejects(prepareAndroidTaskApk({ ...state.options, download: async () => new Response('wrong bytes') }), /SHA-256/);
  await assert.rejects(prepareAndroidTaskApk(state.options), /包名.*不符/);
  assert.deepEqual(state.installs(), []);
});

test('rejects oversized responses and revoked installation authorization', async (t) => {
  const state = fixture(t);
  await assert.rejects(prepareAndroidTaskApk({ ...state.options, download: async () => new Response(bytes, { headers: { 'Content-Length': '536870913' } }) }), /512 MiB/);
  await assert.rejects(prepareAndroidTaskApk({ ...state.options, authorizeInstall: async () => { throw new Error('lease changed'); } }), /lease changed/);
  assert.deepEqual(state.installs(), []);
});

test('a denied installation tells the operator to confirm on the device and does not retry', async (t) => {
  const state = fixture(t, undefined, appId, 'restricted');
  await assert.rejects(prepareAndroidTaskApk(state.options), /INSTALL_FAILED_USER_RESTRICTED.*确认手机提示/);
  assert.equal(state.hash(), '');
  assert.equal(state.installs().length, 1);
});

test('an installation confirmation timeout does not immediately replay the installation', async (t) => {
  const state = fixture(t, undefined, appId, 'timeout');
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', (ms: number) => timeout(ms === 120_000 ? 750 : ms));
  await assert.rejects(prepareAndroidTaskApk(state.options), /安装任务 APK 超时.*手机提示/);
  assert.equal(state.hash(), '');
  assert.equal(state.installs().length, 1);
});
