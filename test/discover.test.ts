import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { deviceTransportPriority, discoverDevices, parseAdbDevices, parseCoreDeviceDevices } from '../src/runner/discover.js';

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
  assert.deepEqual(parseAdbDevices(input).map(({ usb }) => usb), [true, undefined]);
  assert.deepEqual(parseAdbDevices(input, 'emulator-5556').map(({ id }) => id), [
    'ABC1234', '192.168.0.27:5555', 'emulator-5556',
  ]);
});

test('Android prefers a usable wireless route when idle and keeps a usable active route', () => {
  const usb = { id: 'usb-phone', model: 'Pixel', platform: 'android', connection: 'connected', usb: true } as const;
  const wireless = { id: canonical, model: usb.model, platform: usb.platform, connection: usb.connection } as const;
  assert.ok(deviceTransportPriority(wireless, canonical, usb.id) > deviceTransportPriority(usb, usb.id, usb.id));
  assert.ok(deviceTransportPriority(usb, usb.id, usb.id, true) > deviceTransportPriority(wireless, canonical, usb.id, true));
  assert.ok(deviceTransportPriority(wireless, canonical, usb.id, true)
    > deviceTransportPriority({ ...usb, connection: 'offline' }, usb.id, usb.id, true));
  assert.ok(deviceTransportPriority(usb, usb.id, alias) > deviceTransportPriority(wireless, alias, alias));
});

test('ADB reads device names without losing OS and hardware information when names are unavailable', async (t) => {
  const binaries = await mkdtemp(join(tmpdir(), 'huahuo-discovery-test-'));
  const originalPath = process.env.PATH;
  t.after(async () => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    await rm(binaries, { recursive: true, force: true });
  });

  await Promise.all([
    writeFile(join(binaries, 'adb'), String.raw`#!/bin/sh
if [ "$1" = devices ]; then
  printf 'List of devices attached\nNamedPhone device model:Pixel_9\nNullName device\nBlankName device\nDenied device\nUnauthorized unauthorized\n'
  exit 0
fi
case "$4" in
  getprop*) printf '15\nABC123\n' ;;
  settings)
    case "$2" in
      NamedPhone) printf '  QA\tPhone  \n' ;;
      NullName) printf 'null\n' ;;
      BlankName) printf '  \n' ;;
      Denied) printf 'Permission denied\n'; exit 1 ;;
    esac ;;
esac
`, { mode: 0o700 }),
    writeFile(join(binaries, 'xcrun'), '#!/bin/sh\nexit 1\n', { mode: 0o700 }),
  ]);
  process.env.PATH = binaries;
  const { devices } = await discoverDevices();
  const hardwareId = createHash('sha256').update('ABC123').digest('hex');

  assert.deepEqual(devices.map(({ id, name, osVersion, hardwareHash }) => (
    { id, name, osVersion, hardwareHash }
  )), [
    { id: 'NamedPhone', name: 'QA Phone', osVersion: '15', hardwareHash: hardwareId },
    { id: 'NullName', name: null, osVersion: '15', hardwareHash: hardwareId },
    { id: 'BlankName', name: null, osVersion: '15', hardwareHash: hardwareId },
    { id: 'Denied', name: undefined, osVersion: '15', hardwareHash: hardwareId },
    { id: 'Unauthorized', name: undefined, osVersion: undefined, hardwareHash: undefined },
  ]);
});

test('CoreDevice reads the modern name separately from the hardware model and omits simulators', () => {
  const devices = [
    {
      properties: {
        hardware: { udid: 'physical-iphone', platform: 'iOS', reality: 'physical', marketingName: 'iPhone 16 Pro' },
        state: { name: '  测试\n手机  ' },
        connection: { transportType: 'wired', state: 'disconnected', pairingState: 'paired' },
      },
      deviceProperties: { name: 'Outdated name' },
    },
    {
      properties: {
        hardware: { udid: 'simulator', platform: 'iOS', reality: 'simulated', marketingName: 'iPhone 16 Pro' },
        state: { name: 'Simulator' },
      },
    },
  ];
  assert.deepEqual(parseCoreDeviceDevices({ info: { outcome: 'success' }, result: { devices } }), [{
    id: 'physical-iphone',
    hardwareHash: createHash('sha256').update('ios:physical-iphone').digest('hex'),
    platform: 'ios',
    model: 'iPhone 16 Pro',
    name: '测试 手机',
    connection: 'connected',
  }]);
});

test('CoreDevice reads the legacy name and truncates without splitting an emoji', () => {
  const name = 'a'.repeat(127);
  const devices = [{
    hardwareProperties: { udid: 'legacy-device', platform: 'iOS', reality: 'physical', productType: 'iPad14,6' },
    deviceProperties: { name: `${name}📱`, osVersionNumber: '17.3' },
    connectionProperties: { transportType: 'wired', tunnelState: 'disconnected', pairingState: 'paired' },
  }];
  assert.deepEqual(parseCoreDeviceDevices({ info: { outcome: 'success' }, result: { devices } }), [{
    id: 'legacy-device',
    hardwareHash: createHash('sha256').update('ios:legacy-device').digest('hex'),
    platform: 'ios',
    model: 'iPad14,6',
    name,
    osVersion: '17.3',
    connection: 'connected',
  }]);
});

test('CoreDevice provides a separate WDA tunnel for each paired wireless iPhone', () => {
  const devices = [
    ['iphone-a', 'localNetwork', 'connected', 'paired', 'fd01::a'],
    ['iphone-b', 'localNetwork', 'connected', 'paired', 'fd02::b'],
    ['wired', 'wired', 'connected', 'paired', 'fd03::c'],
    ['unpaired', 'localNetwork', 'connected', 'unpaired', 'fd04::d'],
    ['offline', 'localNetwork', 'disconnected', 'paired', 'fd05::e'],
    ['on-demand', 'localNetwork', 'available', 'paired', 'fd06::f'],
    ['public-ip', 'localNetwork', 'connected', 'paired', '2001:db8::1'],
    ['invalid-ip', 'localNetwork', 'connected', 'paired', 'fd01::1]/status'],
    ['no-tunnel', 'localNetwork', 'connected', 'paired', undefined],
  ].map(([udid, transportType, state, pairingState, tunnelIPAddressString]) => ({
    properties: {
      hardware: { udid, platform: 'iOS', reality: 'physical', marketingName: 'iPhone' },
      connection: { transportType, state, pairingState, tunnelIPAddressString },
    },
  }));
  const results = parseCoreDeviceDevices({ info: { outcome: 'success' }, result: { devices } });
  assert.deepEqual(results.map(({ id, wdaBaseUrl }) => [id, wdaBaseUrl]), [
    ['iphone-a', 'http://[fd01::a]'],
    ['iphone-b', 'http://[fd02::b]'],
    ['wired', undefined],
    ['unpaired', undefined],
    ['offline', undefined],
    ['on-demand', undefined],
    ['public-ip', undefined],
    ['invalid-ip', undefined],
    ['no-tunnel', undefined],
  ]);
});
