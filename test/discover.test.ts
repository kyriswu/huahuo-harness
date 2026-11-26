import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseAdbDevices } from '../src/runner/discover.js';

const canonical = 'adb-android-ABCD42._adb-tls-connect._tcp';
const alias = 'adb-android-ABCD42 (2)._adb-tls-connect._tcp';
const other = 'adb-android-XYZ821 (2)._adb-tls-connect._tcp';

function listing(...lines: string[]) {
  return ['List of devices attached', ...lines].join('\r\n');
}

test('live duplicate mDNS aliases have one stable ID and prefer the unsuffixed transport', () => {
  const live = `${canonical} device model:Pixel_8`;
  const duplicate = `${alias} device model:Pixel_8`;
  const expected = [{ id: canonical, platform: 'android', model: 'Pixel 8', connection: 'connected' }];
  assert.deepEqual(parseAdbDevices(listing(live, duplicate)), expected);
  assert.deepEqual(parseAdbDevices(listing(duplicate, live)), expected);
});

test('a live suffixed alias supersedes an offline canonical transport without changing the device ID', () => {
  const expected = { id: canonical, transportId: alias, platform: 'android', model: 'Pixel 8', connection: 'connected' };
  assert.deepEqual(parseAdbDevices(listing(`${alias} device model:Pixel_8`)), [expected]);
  assert.deepEqual(parseAdbDevices(listing(`${canonical} offline`, `${alias} device model:Pixel_8`)), [expected]);
  assert.equal(parseAdbDevices(listing(`${canonical} device`, `${other} device`)).length, 2);
});

test('existing USB and IP serials stay unchanged and only an opted-in emulator appears', () => {
  const input = listing(
    'ABC1234             unauthorized usb:2-1',
    '192.168.0.27:5555\tdevice model:Pixel_9',
    'emulator-5554\tdevice model:SDK',
    'emulator-5556\tdevice model:SDK',
  );
  assert.deepEqual(parseAdbDevices(input).map(({ id }) => id), ['ABC1234', '192.168.0.27:5555']);
  assert.deepEqual(parseAdbDevices(input, 'emulator-5556').map(({ id }) => id), [
    'ABC1234', '192.168.0.27:5555', 'emulator-5556',
  ]);
});
