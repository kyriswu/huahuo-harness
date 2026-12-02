import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  androidScreenShell, applyAndroidAwakeOverride, observeAndroidScreenPower, observeIosScreenPower,
  prepareAndroidAwakeOverride, restoreAndroidAwakeOverride, type AndroidScreenShell,
} from '../src/runner/screen-power.js';

const signal = new AbortController().signal;
const awakeMs = 60 * 60 * 1000;
const owner = '10';

function phone(initial: string) {
  let value = initial;
  let activeUser = owner;
  let allowWrites = true;
  const writes: string[][] = [];
  const shell: AndroidScreenShell = async (command) => {
    if (command.join(' ') === 'am get-current-user') return activeUser + '\n';
    const [settings, userFlag, userId, operation, namespace, name, replacement] = command;
    assert.deepEqual([settings, userFlag, userId, namespace, name], ['settings', '--user', owner, 'system', 'screen_off_timeout']);
    if (operation === 'get') return value + '\n';
    writes.push(command);
    if (allowWrites) value = operation === 'delete' ? 'null' : replacement;
    return '';
  };
  return {
    shell, writes,
    set(valueAfter: string) { value = valueAfter; },
    selectUser(user: string) { activeUser = user; },
    denyWrites() { allowWrites = false; },
  };
}

test('observes display power and foreground-user lock independently without sending input', async () => {
  const shell: AndroidScreenShell = async (command) => {
    if (command.at(-1) === 'power') return 'Power Manager State:\n  mWakefulness=Awake\nDisplay Power: state=OFF\n';
    if (command.at(-1) === 'policy') return '  KeyguardServiceDelegate\n    showing=false\n    screenState=SCREEN_STATE_OFF\n';
    assert.deepEqual(command, ['dumpsys', 'trust']);
    return 'User "Owner" (id=0): trusted=0, deviceLocked=1\nUser "Test" (id=10) (current): trusted=1, deviceLocked=0\n';
  };
  assert.deepEqual(await observeAndroidScreenPower(shell, signal), { screenState: 'off', lockState: 'unlocked' });
  assert.deepEqual(await observeAndroidScreenPower(async (command) => {
    if (command.at(-1) === 'power') return 'mScreenState=ON\n';
    throw new Error('trust service unavailable');
  }, signal), { screenState: 'on', lockState: 'unknown' });
  assert.deepEqual(await observeAndroidScreenPower(async (command) => {
    if (command.at(-1) === 'power') return 'mWakefulness=Awake\n';
    return 'User "Test" (id=10) (current):\n  deviceLocked=true\n';
  }, signal), { screenState: 'unknown', lockState: 'locked' });
  assert.deepEqual(await observeAndroidScreenPower(async (command) => {
    if (command.at(-1) === 'power') return 'Display Power: state=ON\n';
    if (command.at(-1) === 'policy') return '  KeyguardServiceDelegate\n    showing=true\n    secure=false\n';
    return 'User "Test" (id=10) (current): deviceLocked=0\n';
  }, signal), { screenState: 'on', lockState: 'locked' });
});

test('ordinary async errors become unknown and cancellation still propagates', async () => {
  const shell: AndroidScreenShell = async () => { throw new Error('disconnected'); };
  assert.deepEqual(await observeAndroidScreenPower(shell, signal), { screenState: 'unknown', lockState: 'unknown' });
  const aborted = new AbortController();
  aborted.abort(new Error('stop'));
  await assert.rejects(observeAndroidScreenPower(shell, aborted.signal), /stop/);
  assert.throws(() => androidScreenShell('10.0.0.1:5555'), /传输/);
});

test('captures, applies, reads back and restores the timeout for the pinned settings user', async () => {
  const device = phone('45000');
  const change = await prepareAndroidAwakeOverride(device.shell, signal);
  assert.deepEqual(change, { userId: owner, original: 45_000, applied: awakeMs });
  assert.equal(device.writes.length, 0);
  assert.equal(await applyAndroidAwakeOverride(device.shell, change!, signal), true);
  device.selectUser('0');
  assert.equal(await restoreAndroidAwakeOverride(device.shell, change!, signal), true);
  assert.deepEqual(device.writes.map((command) => command.slice(2)), [
    [owner, 'put', 'system', 'screen_off_timeout', String(awakeMs)],
    [owner, 'put', 'system', 'screen_off_timeout', '45000'],
  ]);
});

test('restores an absent setting with delete, leaves changed values intact, and detects a denied restore', async () => {
  const device = phone('null');
  const change = (await prepareAndroidAwakeOverride(device.shell, signal))!;
  assert.equal(change.original, null);
  assert.equal(await applyAndroidAwakeOverride(device.shell, change, signal), true);
  assert.equal(await restoreAndroidAwakeOverride(device.shell, change, signal), true);
  assert.deepEqual(device.writes.at(-1)?.slice(2), [owner, 'delete', 'system', 'screen_off_timeout']);
  assert.equal(await applyAndroidAwakeOverride(device.shell, change, signal), true);
  device.denyWrites();
  assert.equal(await restoreAndroidAwakeOverride(device.shell, change, signal), false);
  device.set('60000');
  const before = device.writes.length;
  assert.equal(await restoreAndroidAwakeOverride(device.shell, change, signal), true);
  assert.equal(device.writes.length, before);
});

test('skips existing longer or unlimited timeouts and refuses unsafe or unverified changes', async () => {
  assert.equal(await prepareAndroidAwakeOverride(phone(String(awakeMs + 1)).shell, signal), undefined);
  assert.equal(await prepareAndroidAwakeOverride(phone('-1').shell, signal), undefined);
  await assert.rejects(prepareAndroidAwakeOverride(phone('permission denied').shell, signal), /自动息屏时长/);
  const device = phone('45000');
  const change = (await prepareAndroidAwakeOverride(device.shell, signal))!;
  device.selectUser('0');
  assert.equal(await applyAndroidAwakeOverride(device.shell, change, signal), false);
  device.selectUser(owner);
  device.set('30000');
  assert.equal(await applyAndroidAwakeOverride(device.shell, change, signal), false);
  assert.equal(device.writes.length, 0);
  device.set('45000');
  device.denyWrites();
  assert.equal(await applyAndroidAwakeOverride(device.shell, change, signal), false);
  await assert.rejects(applyAndroidAwakeOverride(device.shell, { ...change, userId: '1; command' }, signal), /亮屏/);
});

test('iOS lockState only makes the positive passcode-required assertion', async () => {
  const udid = '00008030-001C05AA0A00802E';
  const output = await observeIosScreenPower(udid, signal, async (args) => {
    assert.deepEqual(args, ['devicectl', 'device', 'info', 'lockState', '--device', udid, '--quiet', '--timeout', '5', '--json-output', '-']);
    return JSON.stringify({ info: { outcome: 'success' }, result: { passcodeRequired: true, unlockedSinceBoot: true } });
  });
  assert.deepEqual(output, { screenState: 'unknown', lockState: 'locked' });
  for (const answer of [false, 'true', undefined]) {
    const value = JSON.stringify({ info: { outcome: 'success' }, result: { passcodeRequired: answer } });
    assert.deepEqual(await observeIosScreenPower(udid, signal, async () => value), { screenState: 'unknown', lockState: 'unknown' });
  }
});
