import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { iosSetupMajor } from '../scripts/ios-setup-device.mjs';

test('offline WDA preflight checks developer signing against one selected device', { skip: process.platform !== 'darwin' }, () => {
  execFileSync('/usr/bin/python3', ['-B', fileURLToPath(new URL('./ios_wda_signing_test.py', import.meta.url))]);
});

const udid = '00008020-001A2C881108002E';
test('setup accepts modern and legacy CoreDevice JSON without changing the device system', () => {
  assert.equal(iosSetupMajor({ info: { outcome: 'success' }, result: {
    properties: { hardware: { udid }, software: { osVersionNumber: { stringValue: '18.5' } }, connection: { pairingState: 'paired' } },
  } }, udid), 18);
  assert.equal(iosSetupMajor({ info: { outcome: 'success' }, result: {
    hardwareProperties: { udid }, deviceProperties: { osVersionNumber: '17.7' }, connectionProperties: { pairingState: 'paired' },
  } }, udid), 17);
  for (const version of ['15.0', '15.8.4', '16.0', '16.7.14']) {
    assert.equal(iosSetupMajor({ UniqueDeviceID: udid, ProductVersion: version }, udid), Number(version.split('.')[0]));
  }
});

test('setup rejects unsupported, mismatched and untrusted device evidence', () => {
  for (const value of [null, {}, { UniqueDeviceID: 'other', ProductVersion: '16.0' },
    { UniqueDeviceID: udid, ProductVersion: '14.8' }, { UniqueDeviceID: udid, ProductVersion: '16.0beta' },
    { info: { outcome: 'failure' }, result: { hardwareProperties: { udid } } },
    { info: { outcome: 'success' }, result: { properties: { hardware: { udid }, software: { osVersionNumber: '18.5' }, connection: { pairingState: 'unsupported' } } } },
    { info: { outcome: 'success' }, result: { properties: { hardware: { udid }, software: { osVersionNumber: '18.5' }, connection: { pairingState: 'paired' } }, hardwareProperties: { udid: '00008020-001A2C881108003E' } } },
  ]) assert.throws(() => iosSetupMajor(value, udid));
  assert.throws(() => iosSetupMajor({ UniqueDeviceID: udid, ProductVersion: '16.0' }, 'simulator'));
});
