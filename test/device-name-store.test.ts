import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HarnessStore } from '../src/cloud/store.js';
import { deviceReportSchema, type DeviceReport } from '../src/shared/protocol.js';

const hardwareHash = 'a'.repeat(64);
const baseDevice: DeviceReport = {
  id: hardwareHash, hardwareHash, connectionId: 'android-qa', model: '22101320C', platform: 'android',
  connection: 'connected', readiness: 'unverified',
};

test('optional device name survives missing metadata and supports rename and explicit clearing', () => {
  const store = new HarnessStore(':memory:');
  try {
    assert.equal(deviceReportSchema.safeParse(baseDevice).success, true);
    assert.equal(deviceReportSchema.safeParse({ ...baseDevice, name: 'a'.repeat(129) }).success, false);
    assert.equal(deviceReportSchema.parse({ ...baseDevice, name: '  登录回归机  ' }).name, '登录回归机');
    store.heartbeat('qa-mac', [{ ...baseDevice, name: '登录回归机' }]);
    store.heartbeat('qa-mac', [{ ...baseDevice, connection: 'offline' }]);
    const wifiDevice = { ...baseDevice, connectionId: '192.0.2.51:45100' };
    store.heartbeat('other-mac', [wifiDevice]);
    assert.equal(store.listDevices(hardwareHash)[0].name, '登录回归机');
    assert.equal(store.listDevices(hardwareHash)[0].hardwareHash, hardwareHash);

    store.heartbeat('other-mac', [{ ...wifiDevice, name: '录音卡测试机' }]);
    assert.equal(store.listDevices()[0].name, '录音卡测试机');
    store.heartbeat('other-mac', [{ ...wifiDevice, name: null }]);
    store.heartbeat('other-mac', [wifiDevice]);
    assert.equal(store.listDevices()[0].name, undefined);
    assert.equal(store.listDevices()[0].model, '22101320C');
  } finally {
    store.close();
  }
});
