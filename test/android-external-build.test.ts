import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ensureExternalAndroidBuild } from '../src/runner/android-external-build.js';
import { InstallConfirmationTimeout } from '../src/runner/preparation.js';

const appId = 'com.example.huahuo';
const apkBytes = Buffer.from('verified APK payload');
const fileHash = createHash('sha256').update(apkBytes).digest('hex');
const expectedVersion = '1.25.0';
const url = "https://artifacts.example/build's.apk?OSSAccessKeyId=redacted&Signature=$signed-value";
const mebibyte = 1024 * 1024;

function response(status = 200, bytes = apkBytes) {
  return { status, contentLength: String(bytes.length), body: (async function* () { yield bytes; })(), close: () => {} };
}

function fixture(t: TestContext, initialHash = '', browserInstalls = true) {
  const home = mkdtempSync(join(tmpdir(), 'huahuo-oss-fixture-'));
  const previousPath = process.env.PATH;
  const previousSdk = process.env.ANDROID_HOME;
  const previousOrigins = process.env.HARNESS_ANDROID_OSS_ALLOWED_ORIGINS;
  const previousLimit = process.env.HARNESS_ANDROID_OSS_CACHE_MIB;
  process.env.PATH = [home, previousPath].join(delimiter);
  process.env.ANDROID_HOME = home;
  process.env.HARNESS_ANDROID_OSS_ALLOWED_ORIGINS = 'https://artifacts.example';
  delete process.env.HARNESS_ANDROID_OSS_CACHE_MIB;
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousSdk === undefined) delete process.env.ANDROID_HOME;
    else process.env.ANDROID_HOME = previousSdk;
    if (previousOrigins === undefined) delete process.env.HARNESS_ANDROID_OSS_ALLOWED_ORIGINS;
    else process.env.HARNESS_ANDROID_OSS_ALLOWED_ORIGINS = previousOrigins;
    if (previousLimit === undefined) delete process.env.HARNESS_ANDROID_OSS_CACHE_MIB;
    else process.env.HARNESS_ANDROID_OSS_CACHE_MIB = previousLimit;
    rmSync(home, { recursive: true, force: true });
  });
  const buildTools = join(home, 'build-tools', '36.0.0');
  mkdirSync(buildTools, { recursive: true });
  const installed = join(home, 'installed');
  const callsPath = join(home, 'commands');
  writeFileSync(installed, initialHash);
  writeFileSync(callsPath, '');
  writeFileSync(join(buildTools, 'aapt2'), `#!${process.execPath}\nconsole.log("package: name='${appId}' versionCode='18' versionName='${expectedVersion}'");\n`, { mode: 0o700 });
  writeFileSync(join(home, 'adb'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] !== '-t' || args[1] !== '42') process.exit(4);
fs.appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(args) + '\\n');
const installed = ${JSON.stringify(installed)};
const hash = fs.readFileSync(installed, 'utf8');
if (args[2] === 'install') {
  const file = fs.readFileSync(args.at(-1));
  fs.writeFileSync(installed, require('node:crypto').createHash('sha256').update(file).digest('hex'));
  console.log('Success');
} else if (args[3] === 'pm' && args[4] === 'list') {
  if (hash) console.log('package:${appId}');
} else if (args[3] === 'pm' && args[4] === 'path') {
  console.log('package:/data/app/~~aaa==/${appId}-bbb==/base.apk');
} else if (args[3] === 'pm' && args[4] === 'clear') {
  console.log('Success');
} else if (args[3] === 'sha256sum') {
  console.log(hash + '  ' + args.at(-1));
} else if (args[3] === 'dumpsys' && args[4] === 'package') {
  console.log('    versionName=${expectedVersion}');
} else if (args[3] === 'dumpsys' && args[4] === 'trust') {
  console.log('User (current): deviceLocked=0');
} else if (args[3].startsWith('am start')) {
  if (${browserInstalls}) fs.writeFileSync(installed, ${JSON.stringify(fileHash)});
  console.log('Status: ok');
} else process.exit(5);
`, { mode: 0o700 });
  const authorizeInstall = t.mock.fn(async () => {});
  const stateDir = join(home, 'state');
  const cache = join(stateDir, 'external-android');
  const calls = () => readFileSync(callsPath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[]);
  return {
    options: {
      config: { installMode: 'android_oss' as const, ossUrl: url, expectedVersion, fileHash, delivery: 'runner' as const },
      appId, stateDir, signal: new AbortController().signal, target: async () => '42', canInstall: true,
      authorizeInstall, report: () => {},
    },
    calls, authorizeInstall, cache,
    installed: () => readFileSync(installed, 'utf8'),
    setInstalled: (hash: string) => writeFileSync(installed, hash),
  };
}

test('Runner verifies and reuses a content-addressed download after the device changes build', async (t) => {
  const tools = fixture(t);
  const download = t.mock.fn(async (artifact: URL) => {
    assert.equal(artifact.href, url);
    return response();
  });
  await ensureExternalAndroidBuild(tools.options, download);
  assert.equal(tools.installed(), fileHash);
  assert.equal(download.mock.callCount(), 1);
  tools.setInstalled('');
  await ensureExternalAndroidBuild(tools.options, download);
  assert.equal(tools.installed(), fileHash);
  assert.equal(download.mock.callCount(), 1);
  assert.equal(tools.calls().filter((args) => args[2] === 'install').length, 2);
});

test('cache verifies hits and removes unrelated stale partials even without a download', async (t) => {
  const tools = fixture(t);
  const download = t.mock.fn(async () => response());
  await ensureExternalAndroidBuild(tools.options, download);
  const oldPartial = join(tools.cache, `${'a'.repeat(64)}.partial.apk`);
  const oldMetadata = join(tools.cache, `${'a'.repeat(64)}.partial.json`);
  writeFileSync(oldPartial, 'expired');
  writeFileSync(oldMetadata, '{}');
  const oldDate = new Date(Date.now() - 2 * 24 * 60 * 60_000);
  utimesSync(oldPartial, oldDate, oldDate);
  tools.setInstalled('');
  await ensureExternalAndroidBuild(tools.options, download);
  assert.equal(download.mock.callCount(), 1);
  assert.equal(existsSync(oldPartial), false);
  assert.equal(existsSync(oldMetadata), false);

  writeFileSync(join(tools.cache, `${fileHash}.apk`), 'corrupted cache');
  tools.setInstalled('');
  await ensureExternalAndroidBuild(tools.options, download);
  assert.equal(download.mock.callCount(), 2);
  assert.equal(tools.installed(), fileHash);
});

test('configurable cache reserves the maximum for an unframed transfer before consuming its body', async (t) => {
  const tools = fixture(t);
  const download = t.mock.fn(async () => response());
  for (const invalid of ['511', '16385', '1024.5']) {
    process.env.HARNESS_ANDROID_OSS_CACHE_MIB = invalid;
    await assert.rejects(ensureExternalAndroidBuild(tools.options, download), /HARNESS_ANDROID_OSS_CACHE_MIB/);
  }
  assert.equal(download.mock.callCount(), 0);
  process.env.HARNESS_ANDROID_OSS_CACHE_MIB = '512';
  mkdirSync(tools.cache, { recursive: true });
  const older = join(tools.cache, `${'b'.repeat(64)}.apk`);
  writeFileSync(older, '');
  truncateSync(older, 300 * mebibyte);
  await ensureExternalAndroidBuild(tools.options, async () => ({
    ...response(), contentLength: undefined,
    body: (async function* () {
      assert.equal(existsSync(older), false);
      yield apkBytes;
    })(),
  }));
  assert.equal(tools.installed(), fileHash);
});

test('phone delivery opens only the approved link with safe shell quoting and verifies its installed build', async (t) => {
  const tools = fixture(t);
  const download = t.mock.fn(async () => { throw new Error('unexpected Mac download'); });
  await ensureExternalAndroidBuild({ ...tools.options, config: { ...tools.options.config, delivery: 'phone' } }, download);
  assert.equal(download.mock.callCount(), 0);
  assert.equal(tools.installed(), fileHash);
  const command = tools.calls().find((args) => args[3]?.startsWith('am start'))?.[3];
  assert.match(command ?? '', /android\.intent\.action\.VIEW.*build'"'"'s\.apk/);
  assert.equal(tools.calls().some((args) => args[2] === 'install'), false);
});

test('phone confirmation resumes to its recorded deadline without opening the browser again', async (t) => {
  const tools = fixture(t, '', false);
  const first = new AbortController();
  const disconnected = new Error('ADB transport changed');
  const config = { ...tools.options.config, delivery: 'phone' as const, installTimeoutMs: 5_000 };
  const opens = () => tools.calls().filter((args) => args[3]?.startsWith('am start')).length;
  let waitDeadline: number | undefined;
  await assert.rejects(ensureExternalAndroidBuild({
    ...tools.options, config, signal: first.signal,
    recordWaitDeadline(deadline) {
      assert.equal(opens(), 0);
      waitDeadline = deadline;
    },
    report(detail) {
      if (detail.startsWith('已在手机打开')) first.abort(disconnected);
    },
  }), (error) => error === disconnected);
  assert.ok(waitDeadline && waitDeadline > Date.now());
  assert.equal(opens(), 1);

  await ensureExternalAndroidBuild({
    ...tools.options, config, canInstall: false, waitDeadline,
    recordWaitDeadline: () => { assert.fail('The original deadline must stay in force'); },
    report() { tools.setInstalled(fileHash); },
  });
  assert.equal(opens(), 1);
  assert.equal(tools.authorizeInstall.mock.callCount(), 1);
});

test('an expired phone confirmation cannot reopen or extend the previous wait', async (t) => {
  const tools = fixture(t, '', false);
  await assert.rejects(ensureExternalAndroidBuild({
    ...tools.options, config: { ...tools.options.config, delivery: 'phone' },
    canInstall: false, waitDeadline: Date.now() - 1_000,
  }), (error) => error instanceof InstallConfirmationTimeout && /等待手机确认安装超时/.test(error.message));
  assert.equal(tools.calls().some((args) => args[3]?.startsWith('am start')), false);
  assert.equal(tools.authorizeInstall.mock.callCount(), 0);
});

test('phone wait expires as an installation issue only after the browser opens', async (t) => {
  const tools = fixture(t, '', false);
  const timeout = AbortSignal.timeout;
  let deadline = new AbortController();
  t.mock.method(AbortSignal, 'timeout', (ms: number) => (ms > 29_000 && ms <= 30_000) ? deadline.signal : timeout(ms));
  for (const [phase, confirmationIssue] of [['正在安卓手机上打开', false], ['已在手机打开', true]] as const) {
    deadline = new AbortController();
    await assert.rejects(ensureExternalAndroidBuild({
      ...tools.options, config: { ...tools.options.config, delivery: 'phone', installTimeoutMs: 30_000 },
      report(detail) { if (detail.startsWith(phase)) deadline.abort(); },
    }), (error) => error instanceof Error && /等待手机确认安装超时/.test(error.message)
      && (error instanceof InstallConfirmationTimeout) === confirmationIssue);
  }
});

test('mismatched URL origins, bytes and manifest versions cannot cause installation', async (t) => {
  const tools = fixture(t);
  const download = t.mock.fn(async () => response());
  const config = tools.options.config;
  await assert.rejects(ensureExternalAndroidBuild({ ...tools.options, config: { ...config, ossUrl: 'https://private.test/secret' } }, download), /OSS.*允许/);
  assert.equal(download.mock.callCount(), 0);
  await assert.rejects(ensureExternalAndroidBuild({ ...tools.options, config: { ...config, fileHash: 'a'.repeat(64) } }, download), /SHA-256/);
  await assert.rejects(ensureExternalAndroidBuild({ ...tools.options, config: { ...config, expectedVersion: '0.0.1' } }, download), /版本.*不符/);
  assert.equal(tools.calls().some((args) => args[2] === 'install'), false);
});

test('follows four approved HTTPS redirects and closes each response', async (t) => {
  const tools = fixture(t);
  process.env.HARNESS_ANDROID_OSS_ALLOWED_ORIGINS = 'https://artifacts.example,https://downloads.example';
  const links = ['/step-two', '//downloads.example/step-three', '?new-signature=value', '/artifact.apk'];
  const visited: string[] = [];
  const close = t.mock.fn(() => {});
  await ensureExternalAndroidBuild(tools.options, async (artifact, _signal, range) => {
    assert.equal(range, undefined);
    visited.push(artifact.href);
    const location = links[visited.length - 1];
    return { ...response(location ? 302 : 200), location, close };
  });
  assert.deepEqual(visited, [
    url, 'https://artifacts.example/step-two', 'https://downloads.example/step-three',
    'https://downloads.example/step-three?new-signature=value', 'https://downloads.example/artifact.apk',
  ]);
  assert.equal(close.mock.callCount(), 5);
  assert.equal(tools.installed(), fileHash);
});

test('rejects unsafe or looping redirects without exposing signed query values', async (t) => {
  const tools = fixture(t);
  const close = t.mock.fn(() => {});
  for (const [location, message] of [
    ['http://artifacts.example/plain?Signature=secret', /允许的 HTTPS/],
    ['https://unapproved.example/other?Signature=secret', /允许的 HTTPS/],
    [url, /循环/],
    [undefined, /无效的跳转/],
  ] as const) {
    const request = t.mock.fn(async () => ({ ...response(302), location, close }));
    await assert.rejects(ensureExternalAndroidBuild(tools.options, request), (error) => {
      assert.match((error as Error).message, message);
      assert.doesNotMatch((error as Error).message, /Signature|secret|signed-value/);
      return true;
    });
    assert.equal(request.mock.callCount(), 1);
  }
  let count = 0;
  await assert.rejects(ensureExternalAndroidBuild(tools.options, async () => ({
    ...response(302), location: `/step-${++count}`, close,
  })), /超过 4 次/);
  assert.equal(count, 5);
  assert.equal(close.mock.callCount(), 9);
  await assert.rejects(ensureExternalAndroidBuild(tools.options, async (artifact) => { throw new Error(artifact.href); }), (error) => {
    assert.match((error as Error).message, /OSS 下载/);
    assert.doesNotMatch((error as Error).message, /Signature|signed-value/);
    return true;
  });
  assert.equal(tools.calls().some((args) => args[2] === 'install'), false);
});

test('sends Range and If-Match only to the final resource that supplied the saved prefix', async (t) => {
  const tools = fixture(t);
  process.env.HARNESS_ANDROID_OSS_ALLOWED_ORIGINS = 'https://artifacts.example,https://downloads.example';
  const redirected = 'https://downloads.example/artifact.apk';
  const etag = '"same-resource"';
  const offset = 7;
  await assert.rejects(ensureExternalAndroidBuild(tools.options, async (artifact, _signal, range) => {
    if (artifact.href === url) {
      assert.equal(range, undefined);
      return { ...response(302), location: `${redirected}?signature=one` };
    }
    if (range) throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
    return {
      ...response(200, apkBytes.subarray(0, offset)), contentLength: String(apkBytes.length), etag,
    };
  }), /尚未完成/);

  const moved = t.mock.fn(async (artifact: URL, _signal: AbortSignal, range?: unknown) => {
    assert.equal(range, undefined);
    return artifact.href === url ? { ...response(302), location: 'https://downloads.example/changed.apk?signature=new' } : response(403);
  });
  await assert.rejects(ensureExternalAndroidBuild(tools.options, moved), /无下载权限/);
  assert.equal(moved.mock.callCount(), 2);

  await ensureExternalAndroidBuild(tools.options, async (artifact, _signal, range) => {
    if (artifact.href === url) {
      assert.equal(range, undefined);
      return { ...response(302), location: `${redirected}?signature=two` };
    }
    assert.equal(artifact.href, `${redirected}?signature=two`);
    assert.deepEqual(range, { offset, etag });
    return { ...response(206, apkBytes.subarray(offset)), etag, contentRange: `bytes ${offset}-${apkBytes.length - 1}/${apkBytes.length}` };
  });
  assert.equal(tools.installed(), fileHash);
});

test('resumes an interrupted download with its original ETag and verifies the full file', async (t) => {
  const tools = fixture(t);
  process.env.HARNESS_ANDROID_OSS_CACHE_MIB = '512';
  const offset = 7;
  const etag = '"artifact-rev-12"';
  const firstTask = t.mock.fn(async (_artifact: URL, _signal: AbortSignal, range?: unknown) => {
    if (range) throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
    return { ...response(200, apkBytes.subarray(0, offset)), contentLength: String(apkBytes.length), etag };
  });
  await assert.rejects(ensureExternalAndroidBuild(tools.options, firstTask), /尚未完成/);
  assert.equal(firstTask.mock.callCount(), 2);
  assert.equal(tools.installed(), '');
  const older = join(tools.cache, `${'b'.repeat(64)}.apk`);
  writeFileSync(older, '');
  truncateSync(older, 512 * mebibyte - offset);
  const resumedUrl = `${url}&Expires=123`;
  await ensureExternalAndroidBuild({ ...tools.options, config: { ...tools.options.config, ossUrl: resumedUrl } }, async (artifact, _signal, range) => {
    assert.equal(artifact.href, resumedUrl);
    assert.deepEqual(range, { offset, etag });
    return {
      ...response(206, apkBytes.subarray(offset)),
      contentRange: `bytes ${offset}-${apkBytes.length - 1}/${apkBytes.length}`, etag,
      body: (async function* () {
        assert.equal(existsSync(older), false);
        assert.equal(existsSync(join(tools.cache, `${fileHash}.partial.apk`)), true);
        yield apkBytes.subarray(offset);
      })(),
    };
  });
  assert.equal(tools.installed(), fileHash);
  assert.equal(tools.calls().filter((args) => args[2] === 'install').length, 1);
});

test('a truncated transfer resumes in the same task and installs once after verifying the complete APK', async (t) => {
  const tools = fixture(t);
  const etag = '"durable-prefix"';
  const offset = 7;
  let firstSignal: AbortSignal | undefined;
  const request = t.mock.fn(async (_url: URL, signal: AbortSignal, range?: unknown) => {
    if (!firstSignal) {
      firstSignal = signal;
      assert.equal(range, undefined);
      return { ...response(200, apkBytes.subarray(0, offset)), contentLength: String(apkBytes.length), etag };
    }
    assert.equal(signal, firstSignal);
    assert.deepEqual(range, { offset, etag });
    return { ...response(206, apkBytes.subarray(offset)), contentRange: `bytes ${offset}-${apkBytes.length - 1}/${apkBytes.length}`, etag };
  });
  await ensureExternalAndroidBuild(tools.options, request);
  assert.equal(request.mock.callCount(), 2);
  assert.equal(tools.installed(), fileHash);
  assert.equal(tools.calls().filter((args) => args[2] === 'install').length, 1);
});

test('the automatic retry accepts a verified full 200 but does not send another GET after rejected Range', async (t) => {
  const tools = fixture(t);
  const etag = '"durable-prefix"';
  const offset = 7;
  const firstTask = t.mock.fn(async (_url: URL, _signal: AbortSignal, range?: unknown) => {
    if (!range) return { ...response(200, apkBytes.subarray(0, offset)), contentLength: String(apkBytes.length), etag };
    return response(403);
  });
  await assert.rejects(ensureExternalAndroidBuild(tools.options, firstTask), /无下载权限/);
  assert.equal(firstTask.mock.callCount(), 2);
  assert.equal(tools.installed(), '');

  rmSync(join(tools.cache, `${fileHash}.partial.apk`));
  rmSync(join(tools.cache, `${fileHash}.partial.json`));
  const secondTask = t.mock.fn(async (_url: URL, _signal: AbortSignal, range?: unknown) => {
    if (!range) return { ...response(200, apkBytes.subarray(0, offset)), contentLength: String(apkBytes.length), etag };
    assert.deepEqual(range, { offset, etag });
    return response();
  });
  await ensureExternalAndroidBuild(tools.options, secondTask);
  assert.equal(secondTask.mock.callCount(), 2);
  assert.equal(tools.installed(), fileHash);
});

test('a task-wide download timeout is reported distinctly and never retries the request', async (t) => {
  const tools = fixture(t);
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', (ms: number) => timeout(ms === 180_000 ? 25 : ms));
  const request = t.mock.fn(async (_url: URL, signal: AbortSignal) => {
    await new Promise<void>((resolve) => {
      const keepAlive = setTimeout(resolve, 5_000);
      signal.addEventListener('abort', () => { clearTimeout(keepAlive); resolve(); }, { once: true });
    });
    signal.throwIfAborted();
    return response();
  });
  await assert.rejects(ensureExternalAndroidBuild(tools.options, request), (error) => error instanceof Error
    && !(error instanceof InstallConfirmationTimeout) && /OSS APK 下载超时/.test(error.message));
  assert.equal(request.mock.callCount(), 1);
  assert.equal(tools.installed(), '');
});

test('unverifiable prefixes and incorrect continuation ranges cannot trigger additional downloads', async (t) => {
  const tools = fixture(t);
  const prefix = apkBytes.subarray(0, 7);
  const shortBody = { ...response(200, prefix), contentLength: String(apkBytes.length) };
  const unsignedPrefix = t.mock.fn(async () => shortBody);
  await assert.rejects(ensureExternalAndroidBuild(tools.options, unsignedPrefix), /尚未完成/);
  assert.equal(unsignedPrefix.mock.callCount(), 1);

  const etag = '"durable-prefix"';
  const badRange = t.mock.fn(async (_url: URL, _signal: AbortSignal, range?: unknown) => {
    if (!range) return { ...shortBody, body: response(200, prefix).body, etag };
    return { ...response(206), etag, contentRange: `bytes 0-${apkBytes.length - 1}/${apkBytes.length}` };
  });
  await assert.rejects(ensureExternalAndroidBuild(tools.options, badRange), /续传范围或 ETag/);
  assert.equal(badRange.mock.callCount(), 2);
  assert.equal(tools.installed(), '');
});

test('explicit internal HTTPS origins are usable and loopback and metadata addresses stay forbidden', async (t) => {
  const tools = fixture(t);
  process.env.HARNESS_ANDROID_OSS_ALLOWED_ORIGINS = 'https://10.151.13.4:9443,https://127.0.0.1:9443,https://169.254.169.254,https://[fd00:ec2::254]';
  const download = t.mock.fn(async (_artifact: URL) => response());
  for (const origin of ['https://127.0.0.1:9443', 'https://169.254.169.254', 'https://[fd00:ec2::254]']) {
    const config = { ...tools.options.config, ossUrl: `${origin}/apk` };
    await assert.rejects(ensureExternalAndroidBuild({ ...tools.options, config }, download), /OSS.*允许/);
  }
  assert.equal(download.mock.callCount(), 0);
  const config = { ...tools.options.config, ossUrl: 'https://10.151.13.4:9443/apk' };
  await ensureExternalAndroidBuild({ ...tools.options, config }, download);
  assert.equal(download.mock.callCount(), 1);
  assert.equal(tools.installed(), fileHash);
});

test('already installed APK is reused and clear-data is explicit and never replayed on resume', async (t) => {
  const tools = fixture(t, fileHash);
  const config = { ...tools.options.config, clearData: true };
  await ensureExternalAndroidBuild({ ...tools.options, config });
  assert.equal(tools.authorizeInstall.mock.callCount(), 1);
  assert.equal(tools.calls().filter((args) => args[4] === 'clear').length, 1);
  await ensureExternalAndroidBuild({ ...tools.options, config, canInstall: false });
  assert.equal(tools.calls().filter((args) => args[4] === 'clear').length, 1);
  tools.setInstalled('a'.repeat(64));
  await assert.rejects(ensureExternalAndroidBuild({ ...tools.options, config, canInstall: false }), /本任务.*构建不一致.*重新发起/);
  assert.equal(tools.calls().some((args) => args[2] === 'install'), false);
});
