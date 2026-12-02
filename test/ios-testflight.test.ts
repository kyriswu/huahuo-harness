import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ensureTestFlightBuild, openIosTestFlightLink, readInstalledIosBuild } from '../src/runner/ios-testflight.js';
import { InstallConfirmationTimeout } from '../src/runner/preparation.js';

const udid = '00008110-001234560123401E';
const appId = 'com.example.harness';
const build = {
  installMode: 'ios_testflight' as const,
  testflightUrl: 'https://testflight.apple.com/join/FakeBuild',
  expectedVersion: '1.2.3',
  expectedBuild: '42',
};
const expected = { bundleIdentifier: appId, version: '1.2.3', bundleVersion: '42' };
const connectivity = 'com.apple.coredevice.remoteServiceDiscoveryTrustedConnectivityAvailable';
const usageAssertionError = 'ERROR: The device is not able to fulfill the requested usage assertion requirements.';

function usageAssertion(current: unknown[], requested: unknown[]) {
  return JSON.stringify({ error: {
    domain: 'com.apple.dt.CoreDeviceError', code: 4016,
    userInfo: { CurrentlyAssertableStates: { array: current }, RequestedDeviceStates: { array: requested } },
  } });
}

function inventory(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'testflight-inventory-'));
  const args = join(directory, 'arguments');
  const result = join(directory, 'result.json');
  const failure = join(directory, 'error');
  const nativeArguments = join(directory, 'native-arguments');
  const nativeFailure = join(directory, 'native-error');
  writeFileSync(join(directory, 'xcrun'), [
    '#!/bin/sh',
    'if [ "$3" = process ] && [ "$4" = openURL ]; then',
    '  printf "%s\\n" "$@" >> "$HARNESS_TESTFLIGHT_FIXTURE_OPEN_ARGS"',
    '  if [ -f "$HARNESS_TESTFLIGHT_FIXTURE_OPEN_ERROR" ]; then',
    '    cat "$HARNESS_TESTFLIGHT_FIXTURE_OPEN_ERROR" >&2',
    '    exit 64',
    '  fi',
    '  exit 0',
    'fi',
    'printf "%s\\n" "$@" > "$HARNESS_TESTFLIGHT_FIXTURE_ARGS"',
    'if [ -f "$HARNESS_TESTFLIGHT_FIXTURE_ERROR" ]; then',
    '  cat "$HARNESS_TESTFLIGHT_FIXTURE_RESULT"',
    '  cat "$HARNESS_TESTFLIGHT_FIXTURE_ERROR" >&2',
    '  exit 1',
    'fi',
    'cat "$HARNESS_TESTFLIGHT_FIXTURE_RESULT"',
    '',
  ].join('\n'), { mode: 0o700 });
  const variables = {
    PATH: directory + ':' + process.env.PATH,
    HARNESS_TESTFLIGHT_FIXTURE_ARGS: args,
    HARNESS_TESTFLIGHT_FIXTURE_RESULT: result,
    HARNESS_TESTFLIGHT_FIXTURE_ERROR: failure,
    HARNESS_TESTFLIGHT_FIXTURE_OPEN_ARGS: nativeArguments,
    HARNESS_TESTFLIGHT_FIXTURE_OPEN_ERROR: nativeFailure,
  };
  const previous = Object.fromEntries(Object.keys(variables).map((key) => [key, process.env[key]]));
  Object.assign(process.env, variables);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(directory, { recursive: true, force: true });
  });
  const raw = (output: string) => {
    writeFileSync(result, output);
    rmSync(failure, { force: true });
  };
  const set = (apps: readonly unknown[]) => raw(JSON.stringify({ result: { apps } }));
  set([]);
  return {
    set, raw, fail: (message: string) => writeFileSync(failure, message), args: () => readFileSync(args, 'utf8').trimEnd().split('\n'),
    nativeFail: (message: string) => writeFileSync(nativeFailure, message),
    nativeArgs: () => existsSync(nativeArguments) ? readFileSync(nativeArguments, 'utf8').trimEnd().split('\n') : [],
  };
}

const task = () => ({
  udid, appId, build, signal: new AbortController().signal, guard() {}, canOpenLink: true,
});

test('CoreDevice inventory binds the exact UDID and bundle ID and returns both versions', async (t) => {
  const device = inventory(t);
  device.set([{ ...expected, bundleIdentifier: 'com.example.some-other-app' }, expected]);
  assert.deepEqual(await readInstalledIosBuild(udid, appId, task().signal), { version: '1.2.3', build: '42' });
  assert.deepEqual(device.args().slice(0, 8), [
    'devicectl', 'device', 'info', 'apps', '--device', udid, '--include-all-apps', '--bundle-id',
  ]);
  assert.equal(device.args()[8], appId);
  assert.deepEqual(device.args().slice(-2), ['--json-output', '-']);
});

test('a missing target is distinguishable from an invalid installed-app response', async (t) => {
  const device = inventory(t);
  device.set([{ ...expected, bundleIdentifier: 'com.example.some-other-app' }]);
  assert.equal(await readInstalledIosBuild(udid, appId, task().signal), undefined);
  device.set([{ bundleIdentifier: appId, version: '1.2.3' }]);
  await assert.rejects(readInstalledIosBuild(udid, appId, task().signal), /无法核对.*版本/);
  device.set([expected, expected]);
  await assert.rejects(readInstalledIosBuild(udid, appId, task().signal), /无法核对.*版本/);
});

test('an already installed exact version and build never opens TestFlight', async (t) => {
  inventory(t).set([expected]);
  await ensureTestFlightBuild({
    ...task(),
    openLink: async () => { assert.fail('The installed build matched'); },
  });
});

test('CoreDevice opens an exact TestFlight invitation on the bound iPhone', async (t) => {
  const device = inventory(t);
  await openIosTestFlightLink(udid, build.testflightUrl, task().signal);
  assert.deepEqual(device.nativeArgs(), [
    'devicectl', 'device', 'process', 'openURL', '--device', udid, build.testflightUrl, '--quiet', '--timeout', '8',
  ]);
});

test('an older CoreDevice reports a safe failure and TestFlight keeps waiting for manual installation', async (t) => {
  const device = inventory(t);
  device.nativeFail('Unexpected argument openURL for ' + build.testflightUrl + '\n');
  let attempts = 0;
  let failure: unknown;
  const progress: string[] = [];
  await ensureTestFlightBuild({
    ...task(),
    async openLink(url, signal) {
      attempts += 1;
      try {
        await openIosTestFlightLink(udid, url, signal);
      } catch (error) {
        failure = error;
        throw error;
      }
    },
    report(detail) {
      progress.push(detail);
      if (detail.includes('任务中的 TestFlight 链接')) device.set([expected]);
    },
  });
  assert.equal(attempts, 1);
  assert.equal(failure instanceof Error && failure.message, '未能通过 Xcode 在 iPhone 上打开 TestFlight 邀请。');
  assert.equal(device.nativeArgs().filter((value) => value === 'openURL').length, 1);
  assert.ok(progress.some((detail) => detail.includes('已核对')));
  assert.ok(progress.every((detail) => !detail.includes(build.testflightUrl)));
});

test('invalid invitations, imprecise targets, and cancellation never reach the native opener', async (t) => {
  const device = inventory(t);
  for (const invalid of [
    'https://testflight.apple.com.example.com/join/FakeBuild',
    'https://example.com@testflight.apple.com/join/FakeBuild',
    'https://testflight.apple.com/join/FakeBuild?extra=1',
    'https://testflight.apple.com/other/FakeBuild',
    build.testflightUrl + '\n',
  ]) {
    await assert.rejects(openIosTestFlightLink(udid, invalid, task().signal), /邀请链接/);
  }
  await assert.rejects(openIosTestFlightLink('a phone name', build.testflightUrl, task().signal), /真机 UDID/);
  await assert.rejects(openIosTestFlightLink(udid + '\n', build.testflightUrl, task().signal), /真机 UDID/);
  const reason = new Error('Lease cancelled');
  await assert.rejects(openIosTestFlightLink(udid, build.testflightUrl, AbortSignal.abort(reason)), (error) => error === reason);
  assert.deepEqual(device.nativeArgs(), []);
});

test('a different build opens the invitation once and waits through a temporary inventory disconnect', async (t) => {
  const device = inventory(t);
  device.set([{ ...expected, bundleVersion: '41' }]);
  const links: string[] = [];
  const progress: string[] = [];
  await ensureTestFlightBuild({
    ...task(),
    build: { ...build, installTimeoutMs: 8000 },
    async openLink(url) {
      links.push(url);
      device.fail('ERROR: Device became unavailable.');
      const installed = setTimeout(() => device.set([expected]), 1_000);
      t.after(() => clearTimeout(installed));
    },
    report: (detail) => progress.push(detail),
  });
  assert.deepEqual(links, [build.testflightUrl]);
  assert.ok(progress.some((detail) => detail.includes('在 iPhone')));
  assert.ok(progress.some((detail) => detail.includes('已核对')));
});

test('a failed link open falls back to user action and still verifies the version', async (t) => {
  const device = inventory(t);
  await ensureTestFlightBuild({
    ...task(),
    openLink: async () => { throw new Error('TestFlight could not open'); },
    report(detail) {
      if (detail.includes('任务中的 TestFlight 链接')) device.set([expected]);
    },
  });
});

test('resume rejects a different installed marketing version without opening or waiting', async (t) => {
  inventory(t).set([{ ...expected, version: '1.2.4' }]);
  await assert.rejects(ensureTestFlightBuild({
    ...task(),
    canOpenLink: false,
    openLink: async () => { assert.fail('Resume must only verify'); },
    report: () => { assert.fail('Resume must not enter the waiting flow'); },
  }), /任务要求/);
});

test('TestFlight confirmation resumes polling without reopening the invitation', async (t) => {
  const device = inventory(t);
  const first = new AbortController();
  const disconnected = new Error('iPhone route changed');
  let waitDeadline: number | undefined;
  let opened = 0;
  await assert.rejects(ensureTestFlightBuild({
    ...task(), signal: first.signal, build: { ...build, installTimeoutMs: 5_000 },
    recordWaitDeadline(deadline) { waitDeadline = deadline; },
    async openLink() {
      assert.ok(waitDeadline && waitDeadline > Date.now());
      opened += 1;
      first.abort(disconnected);
    },
  }), (error) => error === disconnected);
  assert.ok(waitDeadline);
  device.fail('ERROR: The tunnel was disconnected because no outstanding usage assertions were held.');
  await ensureTestFlightBuild({
    ...task(), canOpenLink: false, waitDeadline,
    recordWaitDeadline: () => { assert.fail('Never extend the original wait'); },
    openLink: async () => { assert.fail('Never reopen TestFlight on a recovered wait'); },
    report(detail) {
      if (detail.includes('任务中的 TestFlight 链接')) device.set([expected]);
    },
  });
  assert.equal(opened, 1);
});

test('temporary inventory errors cannot extend a recovered confirmation deadline', async (t) => {
  inventory(t).fail('ERROR: Device became unavailable.');
  await assert.rejects(ensureTestFlightBuild({
    ...task(), waitDeadline: Date.now() + 500, canOpenLink: false,
    recordWaitDeadline: () => { assert.fail('Never extend the original wait'); },
    openLink: async () => { assert.fail('Never reopen TestFlight on a recovered wait'); },
  }), /等待.*1\.2\.3.*42.*超时/);
});

test('CoreDevice 4016 with no assertable states and requested connectivity keeps waiting', async (t) => {
  const device = inventory(t);
  for (const required of [connectivity, { string: connectivity }]) {
    device.raw(usageAssertion([], [required]));
    device.fail(usageAssertionError);
    let asked = false;
    await ensureTestFlightBuild({
      ...task(), waitDeadline: Date.now() + 5_000, canOpenLink: false,
      openLink: async () => { assert.fail('No invitation replay on reconnect'); },
      report(detail) {
        if (detail.includes('任务中的 TestFlight 链接')) {
          asked = true;
          device.set([expected]);
        }
      },
    });
    assert.equal(asked, true);
  }
});

test('other CoreDevice 4016 assertion failures stay terminal', async (t) => {
  const device = inventory(t);
  for (const [current, requested] of [[[connectivity], [connectivity]], [[], ['com.apple.coredevice.powerAssertionTaken']]]) {
    device.raw(usageAssertion(current, requested));
    device.fail(usageAssertionError);
    await assert.rejects(ensureTestFlightBuild({
      ...task(), waitDeadline: Date.now() + 5_000, canOpenLink: false,
      report: () => { assert.fail('An unrelated usage assertion must not enter the polling flow'); },
    }), /无法核对.*版本/);
  }
});

test('a temporary inventory error before confirmation never opens a link or begins waiting', async (t) => {
  inventory(t).fail('ERROR: Device became unavailable.');
  await assert.rejects(ensureTestFlightBuild({
    ...task(),
    openLink: async () => { assert.fail('Initial identity verification did not succeed'); },
    recordWaitDeadline: () => { assert.fail('Initial identity verification did not succeed'); },
  }), /无法核对.*版本/);
});

test('permission errors fail immediately during confirmation even beside a transport diagnostic', async (t) => {
  inventory(t).fail('ERROR: Device became unavailable. The operation was not permitted without Developer Mode.');
  await assert.rejects(ensureTestFlightBuild({
    ...task(), waitDeadline: Date.now() + 5_000, canOpenLink: false,
    report: () => { assert.fail('Permission failure must not enter the polling flow'); },
  }), /无法核对.*版本/);
});

test('malformed successful inventory output never masquerades as a transient disconnect', async (t) => {
  inventory(t).raw('Device became unavailable');
  await assert.rejects(ensureTestFlightBuild({
    ...task(), waitDeadline: Date.now() + 5_000, canOpenLink: false,
    report: () => { assert.fail('Malformed output must not enter the polling flow'); },
  }), /无法核对.*版本/);
});

test('an expired TestFlight wait does not reopen the invitation', async (t) => {
  inventory(t);
  await assert.rejects(ensureTestFlightBuild({
    ...task(), canOpenLink: false, waitDeadline: Date.now() - 1_000,
    openLink: async () => { assert.fail('An expired wait must not reopen TestFlight'); },
  }), (error) => error instanceof InstallConfirmationTimeout && /等待.*1\.2\.3.*42.*超时/.test(error.message));
});

test('an install timeout reports the requested version and build', async (t) => {
  inventory(t);
  await assert.rejects(ensureTestFlightBuild({
    ...task(),
    build: { ...build, installTimeoutMs: 100 },
  }), (error) => error instanceof InstallConfirmationTimeout && /等待.*1\.2\.3.*42.*超时/.test(error.message));
});

test('cancelling the lease wait preserves the cancellation reason', async (t) => {
  inventory(t);
  const controller = new AbortController();
  const disconnect = new Error('Device route stopped being current');
  await assert.rejects(ensureTestFlightBuild({
    ...task(),
    signal: controller.signal,
    report: () => controller.abort(disconnect),
  }), (error) => error === disconnect);
});
