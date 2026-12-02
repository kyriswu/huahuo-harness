import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { HarnessStore, StoreConflict } from '../src/cloud/store.js';
import { batchSchema, jobSchema, type DeviceReport } from '../src/shared/protocol.js';

const nodeId = 'mac-lab';
const hardwareHash = 'a'.repeat(64);
const otherHash = 'b'.repeat(64);
const android: DeviceReport = {
  id: hardwareHash, hardwareHash, connectionId: 'phone-one', platform: 'android', model: 'Test Android',
  connection: 'connected', readiness: 'ready',
};
const otherAndroid: DeviceReport = { ...android, id: otherHash, hardwareHash: otherHash, connectionId: 'phone-two' };
const checkingAndroid = { ...android, readiness: 'unverified', verificationPhase: 'checking' } as const;
const step = { id: 'home', action: 'assertVisible', target: { using: 'accessibility id', value: 'Home' } };

function queue(t: TestContext, heartbeatMs = 200) {
  let now = 1000;
  const store = new HarnessStore(':memory:', { leaseMs: 100, heartbeatMs, now: () => now });
  t.after(() => store.close());
  return { store, advance: (duration: number) => { now += duration; } };
}

test('manual preparation blocks a claim until the matching runner acknowledges it', (t) => {
  const { store } = queue(t);
  store.heartbeat(nodeId, [android, otherAndroid]);
  store.enqueue(jobSchema.parse({
    runId: 'queued-run', platform: 'android', deviceId: android.id, appId: 'com.hangzhouchuda.huahuoai',
    caseId: 'home', caseVersion: 'v1', policyVersion: 'v1', steps: [step], recovery: {},
  }));

  const requested = store.requestDevicePreparation(android.id);
  assert.ok(requested);
  assert.deepEqual(store.requestDevicePreparation(android.id), requested);
  assert.equal(store.listDevices(android.id)[0].preparationPending, true);
  assert.equal(store.listDevices(android.id)[0].verificationPhase, undefined);
  assert.equal(store.claim(nodeId), null);
  assert.deepEqual(store.heartbeat('other-mac', [], [requested]), []);
  assert.deepEqual(store.heartbeat(nodeId, [checkingAndroid, otherAndroid], [
    { ...requested, deviceId: otherAndroid.id }, { ...requested, requestId: 'wrong-request' },
  ]), [requested]);
  assert.equal(store.listDevices(android.id)[0].preparationPending, true);
  assert.equal(store.listDevices(android.id)[0].verificationPhase, 'checking');
  assert.equal(store.claim(nodeId), null);
  assert.deepEqual(store.heartbeat(nodeId, [android, otherAndroid], [requested]), []);
  assert.equal(store.listDevices(android.id)[0].preparationPending, undefined);
  assert.equal(store.listDevices(android.id)[0].verificationPhase, undefined);
  assert.equal(store.claim(nodeId)?.job.runId, 'queued-run');
  assert.throws(() => store.requestDevicePreparation(android.id), StoreConflict);
});

test('only the owner can move a manual check; a late receipt cannot finish the replacement', (t) => {
  const { store } = queue(t);
  store.heartbeat(nodeId, [android]);
  const request = store.requestDevicePreparation(android.id);
  assert.ok(request);

  const alternate = { ...checkingAndroid, connectionId: 'alternate-route' };
  assert.deepEqual(store.heartbeat('earlier-mac', [alternate]), []);
  assert.deepEqual(store.heartbeat(nodeId, [checkingAndroid]), [request]);

  const [replacement] = store.heartbeat(nodeId, [alternate], [request]);
  assert.ok(replacement);
  assert.notEqual(replacement.requestId, request.requestId);
  assert.deepEqual(store.requestDevicePreparation(android.id, nodeId), replacement);
  assert.equal(store.listDevices(android.id)[0].verificationPhase, 'checking');
  assert.deepEqual(store.heartbeat(nodeId, [alternate], [request]), [replacement]);
  assert.deepEqual(store.heartbeat(nodeId, [{ ...android, connectionId: alternate.connectionId }], [replacement]), []);
});

test('switching to USB takes effect on that heartbeat and older snapshots cannot undo it', (t) => {
  const { store, advance } = queue(t, 600_000);
  const usb = { ...checkingAndroid, connectionId: 'usb-device' };
  const heartbeat = (revision: number, devices: DeviceReport[]) =>
    store.heartbeat(nodeId, devices, [], undefined, undefined, [], revision);
  heartbeat(1, [checkingAndroid, otherAndroid]);
  assert.ok(store.canRecheckDevice(nodeId, android.id));
  advance(1);
  heartbeat(3, [usb, otherAndroid]);
  assert.ok(store.canRecheckDevice(nodeId, android.id));
  // The old Wi-Fi result was sent earlier but arrived after USB was granted.
  assert.throws(() => heartbeat(2, [android]), /newer device inventory/);
  assert.equal(store.listDevices(android.id, nodeId)[0].connectionId, usb.connectionId);
  assert.equal(store.listDevices(otherAndroid.id, nodeId)[0].connection, 'connected');
  heartbeat(4, [{ ...android, connectionId: usb.connectionId }, otherAndroid]);
  assert.equal(store.listDevices(android.id, nodeId)[0].status, 'ready');
});

test('preparation pauses during a disconnect or stale heartbeat and stays with its owner', (t) => {
  const { store, advance } = queue(t);
  assert.equal(store.requestDevicePreparation(android.id), null);
  store.heartbeat(nodeId, [android]);
  const first = store.requestDevicePreparation(android.id);
  assert.ok(first);

  store.heartbeat(nodeId, []);
  assert.throws(() => store.requestDevicePreparation(android.id), StoreConflict);
  assert.deepEqual(store.heartbeat('other-mac', [{ ...android, connectionId: 'other-route' }]), []);
  store.enqueue(jobSchema.parse({
    runId: 'waiting-for-preparation', platform: 'android', deviceId: android.id, appId: 'com.hangzhouchuda.huahuoai',
    caseId: 'home', caseVersion: 'v1', policyVersion: 'v1', steps: [step], recovery: {},
  }));
  assert.equal(store.claim('other-mac', [hardwareHash]), null);
  assert.deepEqual(store.heartbeat(nodeId, [android]), [first]);
  assert.deepEqual(store.requestDevicePreparation(android.id), first);

  advance(201);
  assert.throws(() => store.requestDevicePreparation(android.id), StoreConflict);
  assert.deepEqual(store.heartbeat(nodeId, [android]), [first]);
});

test('a pending preparation expires even while the phone remains connected', (t) => {
  const { store, advance } = queue(t, 600_000);
  store.heartbeat(nodeId, [android]);
  const first = store.requestDevicePreparation(android.id);
  assert.ok(first);
  advance(300_001);
  assert.deepEqual(store.heartbeat(nodeId, [android]), []);
  assert.notEqual(store.requestDevicePreparation(android.id)?.requestId, first.requestId);
});

test('automatic recheck requires a fresh unverified report and grants one runner permission at a time', (t) => {
  const { store, advance } = queue(t);
  store.heartbeat(nodeId, [checkingAndroid, otherAndroid]);
  assert.equal(store.canRecheckDevice(nodeId, android.id), true);
  assert.equal(store.canRecheckDevice('other-mac', android.id), false);
  assert.equal(store.canRecheckDevice(nodeId, otherAndroid.id), false);

  store.heartbeat('other-mac', [{ ...checkingAndroid, connectionId: 'other-route' }]);
  assert.equal(store.canRecheckDevice('other-mac', android.id), false);
  store.heartbeat('other-mac', []);
  assert.equal(store.canRecheckDevice(nodeId, android.id), true);

  advance(201);
  assert.equal(store.canRecheckDevice(nodeId, android.id), false);
  store.heartbeat(nodeId, [{ ...android, verificationPhase: 'checking' }]);
  assert.equal(store.canRecheckDevice(nodeId, android.id), false);
  store.heartbeat(nodeId, [{ ...android, readiness: 'unverified' }]);
  assert.equal(store.canRecheckDevice(nodeId, android.id), false);
});

test('automatic recheck prevents new manual preparation only while checking is reported', (t) => {
  const { store } = queue(t);
  store.heartbeat(nodeId, [checkingAndroid]);
  assert.equal(store.listDevices()[0].verificationPhase, 'checking');
  assert.equal(store.listDevices()[0].canPrepare, undefined);
  assert.throws(() => store.requestDevicePreparation(android.id), /正在自动检查.*再试/);

  store.heartbeat(nodeId, [{ ...android, readiness: 'unverified' }]);
  assert.equal(store.listDevices()[0].verificationPhase, undefined);
  assert.equal(store.listDevices()[0].canPrepare, true);
  const requested = store.requestDevicePreparation(android.id);
  assert.ok(requested);
  assert.deepEqual(store.heartbeat(nodeId, [checkingAndroid]), [requested]);
  assert.deepEqual(store.requestDevicePreparation(android.id), requested);
  assert.equal(store.canRecheckDevice(nodeId, android.id), false);
  assert.equal(store.listDevices()[0].preparationPending, true);
  assert.equal(store.listDevices()[0].verificationPhase, 'checking');
});

test('automatic recheck waits for an active run and allows a started batch to recover between cases', (t) => {
  const { store } = queue(t);
  store.heartbeat(nodeId, [android]);
  store.enqueueBatch(batchSchema.parse({
    batchId: 'batch', title: 'Test batch', platform: 'android', deviceId: android.id,
    appId: 'com.hangzhouchuda.huahuoai', cases: [{ caseId: 'home', steps: [step] }, { caseId: 'second', steps: [step] }],
  }));
  const assigned = store.claim(nodeId);
  assert.ok(assigned);
  store.heartbeat(nodeId, [checkingAndroid]);
  assert.equal(store.canRecheckDevice(nodeId, android.id), false);
  assert.equal(store.complete(nodeId, assigned.job.runId, assigned.leaseToken, { verdict: 'passed', message: 'Complete.' }), true);
  assert.equal(store.getBatch('batch')?.status, 'running');
  assert.equal(store.canRecheckDevice(nodeId, android.id), true);
  assert.equal(store.claim(nodeId), null);

  store.heartbeat(nodeId, [android]);
  assert.equal(store.claim(nodeId)?.job.caseId, 'second');
});

test('a business review blocks device preparation until acknowledged', (t) => {
  const { store } = queue(t);
  store.heartbeat(nodeId, [android]);
  store.enqueueBatch(batchSchema.parse({
    batchId: 'batch', title: 'Test batch', platform: 'android', deviceId: android.id,
    appId: 'com.hangzhouchuda.huahuoai', cases: [{ caseId: 'home', steps: [step] }],
  }));
  const assigned = store.claim(nodeId);
  assert.ok(assigned);
  store.complete(nodeId, assigned.job.runId, assigned.leaseToken, {
    verdict: 'needs-review', message: 'Operation unconfirmed.',
  });
  assert.equal(store.listDevices()[0].businessReviewPending, true);
  assert.equal(store.listDevices()[0].canPrepare, undefined);
  assert.throws(() => store.requestDevicePreparation(android.id), StoreConflict);

  store.heartbeat(nodeId, [checkingAndroid]);
  assert.equal(store.canRecheckDevice(nodeId, android.id), false);
  store.heartbeat(nodeId, []);
  store.heartbeat('other-mac', [checkingAndroid]);
  assert.equal(store.canRecheckDevice('other-mac', android.id), false);
  store.heartbeat('other-mac', []);
  store.heartbeat(nodeId, [android]);
  assert.equal(store.resolveBatch('batch'), true);
  assert.equal(store.listDevices()[0].canPrepare, true);
  assert.ok(store.requestDevicePreparation(android.id));
});

test('manual checks follow current screen evidence and defer to the existing unlock recheck', (t) => {
  const { store, advance } = queue(t);
  const blocked = { ...android, readiness: 'blocked', detail: '请解锁测试手机并保持亮屏' } as const;
  const screen = { lock: 'locked', display: 'off', observedAt: 1000, keepAwake: 'inactive' } as const;
  const current = () => store.listDevices(android.id)[0];
  store.heartbeat(nodeId, [{ ...blocked, screen }]);
  assert.equal(current().preparationHold, 'unlock');
  assert.equal(current().canPrepare, undefined);
  assert.throws(() => store.requestDevicePreparation(android.id), /解锁/);
  advance(1);
  store.updateDeviceScreen(nodeId, android.id, android.connectionId, { ...screen, lock: 'unlocked', observedAt: 1001 });
  assert.equal(current().preparationHold, 'wake');
  assert.throws(() => store.requestDevicePreparation(android.id), /点亮/);
  advance(1);
  store.updateDeviceScreen(nodeId, android.id, android.connectionId, { ...screen, lock: 'unlocked', display: 'on', observedAt: 1002 });
  assert.equal(current().preparationHold, 'auto-recheck');
  assert.equal(current().readiness, 'blocked');
  assert.throws(() => store.requestDevicePreparation(android.id), /自动检查/);
  store.heartbeat(nodeId, [checkingAndroid]);
  assert.ok(store.canRecheckDevice(nodeId, android.id));
  store.heartbeat(nodeId, [android]);
  assert.equal(current().preparationHold, undefined);
  assert.equal(current().readiness, 'ready');
});

test('a missing screen observation or an unrelated probe failure keeps the manual check available', (t) => {
  const { store, advance } = queue(t);
  const blocked = { ...android, readiness: 'blocked', detail: '请解锁测试手机并保持亮屏' } as const;
  const current = () => store.listDevices(android.id)[0];
  store.heartbeat(nodeId, [blocked]);
  assert.equal(current().preparationHold, undefined);
  assert.equal(current().canPrepare, true);
  const screen = { lock: 'unlocked', display: 'on', observedAt: 1000, keepAwake: 'inactive' } as const;
  store.heartbeat(nodeId, [{ ...blocked, detail: '读取前台应用失败', screen }]);
  assert.equal(current().preparationHold, undefined);
  assert.equal(current().canPrepare, true);
  advance(250);
  store.heartbeat(nodeId, [{ ...blocked, screen }]);
  assert.equal(current().preparationHold, undefined);
  assert.ok(store.requestDevicePreparation(android.id));
});

test('an idle iPhone follows its passcode signal, and an expired unlock no longer promises an automatic check', (t) => {
  const { store, advance } = queue(t, 60_000);
  const phone = { ...android, platform: 'ios', readiness: 'blocked', detail: '请解锁测试手机并保持亮屏' } as const;
  const screen = { lock: 'unknown', display: 'off', passcodeRequired: false, observedAt: 1000, keepAwake: 'unsupported' } as const;
  store.heartbeat(nodeId, [{ ...phone, screen }]);
  assert.equal(store.listDevices(phone.id)[0].preparationHold, 'auto-recheck');
  advance(30_000);
  store.heartbeat(nodeId, [{ ...phone, screen: { ...screen, display: 'unknown' } }]);
  assert.equal(store.listDevices(phone.id)[0].canPrepare, true);
});
