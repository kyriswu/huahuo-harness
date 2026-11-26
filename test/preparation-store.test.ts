import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { HarnessStore, StoreConflict } from '../src/cloud/store.js';
import { batchSchema, jobSchema, type DeviceReport } from '../src/shared/protocol.js';

const nodeId = 'mac-lab';
const android: DeviceReport = {
  id: 'phone-one', platform: 'android', model: 'Test Android', connection: 'connected', readiness: 'ready',
};
const otherAndroid: DeviceReport = { ...android, id: 'phone-two' };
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

  const requested = store.requestDevicePreparation(nodeId, android.id);
  assert.ok(requested);
  assert.deepEqual(store.requestDevicePreparation(nodeId, android.id), requested);
  assert.equal(store.listDevices()[0].preparationPending, true);
  assert.equal(store.claim(nodeId), null);
  assert.deepEqual(store.heartbeat('other-mac', [android], [requested]), []);
  assert.deepEqual(store.heartbeat(nodeId, [android, otherAndroid], [
    { ...requested, deviceId: otherAndroid.id }, { ...requested, requestId: 'wrong-request' },
  ]), [requested]);
  assert.deepEqual(store.heartbeat(nodeId, [android, otherAndroid], [requested]), []);
  assert.equal(store.listDevices()[0].preparationPending, undefined);
  assert.equal(store.claim(nodeId)?.job.runId, 'queued-run');
  assert.throws(() => store.requestDevicePreparation(nodeId, android.id), StoreConflict);
});

test('preparation is discarded when a phone disconnects or its heartbeat is stale', (t) => {
  const { store, advance } = queue(t);
  assert.equal(store.requestDevicePreparation(nodeId, android.id), null);
  store.heartbeat(nodeId, [android]);
  const first = store.requestDevicePreparation(nodeId, android.id);
  assert.ok(first);

  store.heartbeat(nodeId, []);
  assert.throws(() => store.requestDevicePreparation(nodeId, android.id), StoreConflict);
  assert.deepEqual(store.heartbeat(nodeId, [android]), []);
  const next = store.requestDevicePreparation(nodeId, android.id);
  assert.ok(next);
  assert.notEqual(next.requestId, first.requestId);

  advance(201);
  assert.throws(() => store.requestDevicePreparation(nodeId, android.id), StoreConflict);
  assert.deepEqual(store.heartbeat(nodeId, [android]), []);
});

test('a pending preparation expires even while the phone remains connected', (t) => {
  const { store, advance } = queue(t, 600_000);
  store.heartbeat(nodeId, [android]);
  const first = store.requestDevicePreparation(nodeId, android.id);
  assert.ok(first);
  advance(300_001);
  assert.deepEqual(store.heartbeat(nodeId, [android]), []);
  assert.notEqual(store.requestDevicePreparation(nodeId, android.id)?.requestId, first.requestId);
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
  assert.throws(() => store.requestDevicePreparation(nodeId, android.id), StoreConflict);

  assert.equal(store.resolveBatch('batch'), true);
  assert.equal(store.listDevices()[0].canPrepare, true);
  assert.ok(store.requestDevicePreparation(nodeId, android.id));
});
