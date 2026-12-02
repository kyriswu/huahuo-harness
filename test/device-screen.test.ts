import assert from 'node:assert/strict';
import test from 'node:test';
import { HarnessStore } from '../src/cloud/store.js';
import { heartbeatSchema, protocolVersion, type DeviceReport } from '../src/shared/protocol.js';

const hardwareHash = 'f'.repeat(64);
const device: DeviceReport = {
  id: hardwareHash, hardwareHash, connectionId: 'qa-phone', model: 'QA phone', platform: 'android',
  connection: 'connected', readiness: 'ready',
};
const nodeId = 'qa-mac';
const observedAt = 1_799_000_000_000;
const screen = { display: 'on', lock: 'unlocked', keepAwake: 'active', observedAt } as const;
const heartbeat = (report: object) => heartbeatSchema.safeParse({ nodeId, protocolVersion, devices: [report] });

test('Runner heartbeat accepts optional validated device screen observations', () => {
  const old = heartbeat(device);
  assert.equal(old.success, true);
  assert.equal(old.data?.devices[0].screen, undefined);
  const current = heartbeat({ ...device, screen });
  assert.equal(current.success, true);
  assert.deepEqual(current.data?.devices[0].screen, screen);
  for (const malformed of [
    { ...screen, display: 'dim' },
    { ...screen, keepAwake: 'enabled' },
    { ...screen, observedAt: -1 },
    { ...screen, observedAt: observedAt + 0.5 },
    { ...screen, unexpected: true },
  ]) assert.equal(heartbeat({ ...device, screen: malformed }).success, false);
});

test('device listings keep current screen status for the live route only', (t) => {
  let now = observedAt;
  const store = new HarnessStore(':memory:', { heartbeatMs: 45_000, now: () => now });
  t.after(() => store.close());

  store.heartbeat(nodeId, [{ ...device, screen }]);
  assert.deepEqual(store.listDevices()[0].screen, screen);
  store.heartbeat(nodeId, [{ ...device, connection: 'unauthorized', screen }]);
  assert.equal(store.listDevices()[0].screen, undefined);

  store.heartbeat(nodeId, [{ ...device, screen }]);
  now += 45_000;
  const offline = store.listDevices()[0];
  assert.equal(offline.status, 'offline');
  assert.equal(offline.screen, undefined);

  store.heartbeat(nodeId, [{ ...device, screen }]);
  const stale = store.listDevices()[0];
  assert.equal(stale.connection, 'connected');
  assert.equal(stale.screen, undefined);

  const fresh = { display: 'unknown', lock: 'unknown', keepAwake: 'unsupported', observedAt: now } as const;
  store.heartbeat(nodeId, [{ ...device, screen: fresh }]);
  assert.deepEqual(store.listDevices()[0].screen, fresh);
  store.heartbeat(nodeId, [device]);
  assert.equal(store.listDevices()[0].screen, undefined);
});

test('timeout restoration is reserved to the original Runner and excludes a newer lease on the same phone', (t) => {
  let now = observedAt;
  const store = new HarnessStore(':memory:', { now: () => now });
  t.after(() => store.close());
  const otherNode = 'other-mac';
  const otherDevice = { ...device, connectionId: 'second-wireless-route' };
  store.heartbeat(nodeId, [device]);
  store.heartbeat(otherNode, [otherDevice]);
  const job = {
    runId: 'original', caseId: 'original', caseVersion: '1', policyVersion: '1', platform: 'android' as const,
    appId: 'com.hangzhouchuda.huahuoai', deviceId: hardwareHash,
    recovery: { maxAttempts: 1, reactivate: true, bannerWaitMs: 1000, alerts: [] },
    steps: [{ action: 'assertVisible' as const, timeoutMs: 5000, target: { using: 'id' as const, value: 'home' }, id: 'home' }],
  };
  store.enqueue(job);
  const first = store.claim(nodeId);
  assert.ok(first);
  assert.equal(store.grantScreenRestore(otherNode, job.runId, hardwareHash, otherDevice.connectionId), null);
  assert.equal(store.grantScreenRestore(nodeId, job.runId, hardwareHash, otherDevice.connectionId), null);
  const token = store.grantScreenRestore(nodeId, job.runId, hardwareHash, device.connectionId);
  assert.ok(token);
  assert.equal(store.complete(nodeId, job.runId, first.leaseToken, { verdict: 'passed', message: 'done' }), true);
  store.enqueue({ ...job, runId: 'next' });
  assert.equal(store.claim(otherNode), null);
  assert.throws(() => store.requestDevicePreparation(hardwareHash));
  assert.equal(store.releaseScreenRestore(otherNode, job.runId, hardwareHash, token), false);
  assert.equal(store.releaseScreenRestore(nodeId, job.runId, hardwareHash, token), true);
  const next = store.claim(otherNode);
  assert.ok(next);
  assert.equal(next.job.runId, 'next');
  assert.equal(store.grantScreenRestore(nodeId, job.runId, hardwareHash, device.connectionId), null);
  assert.equal(store.complete(otherNode, 'next', next.leaseToken, { verdict: 'passed', message: 'done' }), true);
  const expiredToken = store.grantScreenRestore(nodeId, job.runId, hardwareHash, device.connectionId);
  assert.ok(expiredToken);
  now += 15_001;
  const freshToken = store.grantScreenRestore(nodeId, job.runId, hardwareHash, device.connectionId);
  assert.ok(freshToken);
  assert.notEqual(freshToken, expiredToken);
  assert.equal(store.releaseScreenRestore(nodeId, job.runId, hardwareHash, expiredToken), false);
});

test('screen events affect only the live transport, survive an older heartbeat and never extend its lifetime', (t) => {
  let now = observedAt;
  const store = new HarnessStore(':memory:', { now: () => now, heartbeatMs: 45_000 });
  t.after(() => store.close());
  store.heartbeat(nodeId, [{ ...device, screen }]);
  now += 500;
  const locked = { ...screen, lock: 'locked', unlockedSinceBoot: false, observedAt: now } as const;
  assert.equal(store.updateDeviceScreen('other-mac', hardwareHash, device.connectionId, locked), false);
  assert.equal(store.updateDeviceScreen(nodeId, hardwareHash, 'old-route', locked), false);
  assert.equal(store.updateDeviceScreen(nodeId, hardwareHash, device.connectionId, locked), true);
  assert.equal(store.updateDeviceScreen(nodeId, hardwareHash, device.connectionId, locked), false);
  store.heartbeat(nodeId, [{ ...device, screen }]);
  assert.deepEqual(store.listDevices()[0].screen, locked);
  now += 45_000;
  assert.equal(store.updateDeviceScreen(nodeId, hardwareHash, device.connectionId, { ...locked, observedAt: now }), false);
  assert.equal(store.listDevices()[0].status, 'offline');
  store.heartbeat(nodeId, [{ ...device, connectionId: 'new-route' }]);
  assert.equal(store.listDevices()[0].screen, undefined);
});
