import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { HarnessStore, StoreConflict } from '../src/cloud/store.js';
import { assignmentSchema, jobSchema, type DeviceReport, type Job } from '../src/shared/protocol.js';

const nodeId = 'mac-lab';
const android = {
  id: 'android-one',
  platform: 'android',
  model: 'Test Android',
  connection: 'connected',
  readiness: 'ready',
} satisfies DeviceReport;
const ios = { ...android, id: 'iphone-one', platform: 'ios', model: 'Test iPhone' } satisfies DeviceReport;
const target = { using: 'accessibility id', value: 'Home' };

function job(runId: string, overrides: Partial<Job> = {}): Job {
  return jobSchema.parse({
    runId,
    platform: 'android',
    appId: 'com.hangzhouchuda.huahuoai',
    caseId: 'home',
    caseVersion: 'v1',
    policyVersion: 'v1',
    steps: [{ id: 'home', action: 'assertVisible', target }],
    recovery: {},
    ...overrides,
  });
}

function queue(t: TestContext) {
  let now = 1000;
  const store = new HarnessStore(':memory:', { leaseMs: 100, heartbeatMs: 200, now: () => now });
  t.after(() => store.close());
  return { store, advance: (duration: number) => { now += duration; } };
}

test('the job schema rejects duplicate steps, alert rules for other steps and unknown actions', () => {
  const valid = job('run');
  assert.equal(jobSchema.safeParse({ ...valid, steps: [valid.steps[0], valid.steps[0]] }).success, false);
  assert.equal(jobSchema.safeParse({
    ...valid,
    recovery: { alerts: [{ stepId: 'missing', textIncludes: 'Camera', buttonLabel: 'Allow' }] },
  }).success, false);
  assert.equal(jobSchema.safeParse({ ...valid, steps: [{ id: 'shell', action: 'shell', target }] }).success, false);
});

test('claim selects the next compatible ready device and leases it exclusively', (t) => {
  const { store } = queue(t);
  store.enqueue(job('ios-run', { platform: 'ios', deviceId: ios.id }));
  store.enqueue(job('android-first'));
  store.enqueue(job('android-next'));
  store.heartbeat(nodeId, [android, { ...ios, readiness: 'unverified' }]);

  const first = assignmentSchema.parse(store.claim(nodeId));
  assert.equal(first.job.runId, 'android-first');
  assert.equal(first.deviceId, android.id);
  assert.equal(store.claim(nodeId), null);
  assert.equal(store.listDevices().find((device) => device.id === android.id)?.status, 'busy');

  store.heartbeat(nodeId, [android, ios]);
  const second = assignmentSchema.parse(store.claim(nodeId));
  assert.equal(second.job.runId, 'ios-run');
  assert.equal(second.deviceId, ios.id);
  assert.equal(store.claim(nodeId), null);
  assert.equal(store.renew('other-mac', first.job.runId, first.leaseToken), null);

  assert.equal(store.complete(nodeId, first.job.runId, first.leaseToken, { verdict: 'passed', message: 'Home is visible.' }), true);
  assert.equal(store.claim(nodeId)?.job.runId, 'android-next');
});

test('enqueuing and uploading exact duplicates are idempotent while conflicting payloads are rejected', (t) => {
  const { store } = queue(t);
  const submitted = job('run');
  store.enqueue(submitted);
  store.enqueue(submitted);
  assert.throws(() => store.enqueue({ ...submitted, caseVersion: 'v2' }), StoreConflict);
  assert.equal(store.listRuns().length, 1);

  store.heartbeat(nodeId, [android]);
  const { leaseToken } = assignmentSchema.parse(store.claim(nodeId));
  const event = { sequence: 1, kind: 'started', message: 'Started.' } as const;
  assert.equal(store.appendEvent(nodeId, submitted.runId, leaseToken, event), true);
  assert.equal(store.appendEvent(nodeId, submitted.runId, leaseToken, event), true);
  assert.equal(store.appendEvent(nodeId, submitted.runId, leaseToken, { ...event, message: 'Changed.' }), false);
  assert.deepEqual(store.getRun(submitted.runId)?.events, [event]);

  const result = { verdict: 'passed', message: 'Home is visible.' } as const;
  assert.equal(store.complete(nodeId, submitted.runId, leaseToken, result), true);
  assert.equal(store.complete(nodeId, submitted.runId, leaseToken, result), true);
  assert.equal(store.complete(nodeId, submitted.runId, leaseToken, { ...result, verdict: 'failed' }), false);
  assert.deepEqual(store.getRun(submitted.runId)?.result, result);
});

test('lease expiry interrupts once and late reporting cannot release another run lease', (t) => {
  const { store, advance } = queue(t);
  store.enqueue(job('old-run'));
  store.enqueue(job('new-run'));
  store.heartbeat(nodeId, [android]);
  const oldRun = assignmentSchema.parse(store.claim(nodeId));

  advance(50);
  assert.deepEqual(store.renew(nodeId, oldRun.job.runId, oldRun.leaseToken), { leaseExpiresAt: 1150 });
  advance(100);
  assert.equal(store.getRun('old-run')?.status, 'interrupted');
  assert.equal(store.getRun('old-run')?.interruptionReason, 'lease-expired');
  assert.equal(store.renew(nodeId, oldRun.job.runId, oldRun.leaseToken), null);
  store.heartbeat(nodeId, [android]);
  assert.equal(store.claim(nodeId), null);
  assert.equal(store.listDevices()[0].quarantined, true);

  store.heartbeat(nodeId, [{ ...android, readiness: 'unverified' }]);
  assert.equal(store.claim(nodeId), null);
  store.heartbeat(nodeId, [android]);
  assert.equal(store.claim(nodeId)?.job.runId, 'new-run');
  const result = { verdict: 'needs-review', stepId: 'home', message: 'Operation unconfirmed.' } as const;
  assert.equal(store.complete(nodeId, oldRun.job.runId, oldRun.leaseToken, result), true);
  assert.equal(store.getRun('old-run')?.status, 'interrupted');
  assert.deepEqual(store.getRun('old-run')?.result, result);
  assert.equal(store.getRun('new-run')?.status, 'running');
  assert.equal(store.listDevices()[0].status, 'busy');
});

test('removing a device from inventory interrupts its active task', (t) => {
  const { store } = queue(t);
  store.heartbeat(nodeId, [android]);
  store.enqueue(job('running'));
  store.enqueue(job('waiting'));
  assert.equal(store.claim(nodeId)?.job.runId, 'running');
  store.heartbeat(nodeId, []);
  assert.equal(store.getRun('running')?.interruptionReason, 'device-unreachable');
  assert.equal(store.listDevices()[0].status, 'offline');
  assert.equal(store.claim(nodeId), null);
});

test('on-disk queue retains a completed task and its evidence after reopening', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'huahuo-harness-queue-test-'));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  const path = join(directory, 'queue.sqlite');
  const result = { verdict: 'passed', message: 'Case finished.' } as const;
  const event = { sequence: 1, kind: 'started', message: 'Started.' } as const;
  const first = new HarnessStore(path);
  try {
    first.enqueue(job('persisted'));
    first.heartbeat(nodeId, [android]);
    const { leaseToken } = assignmentSchema.parse(first.claim(nodeId));
    assert.equal(first.appendEvent(nodeId, 'persisted', leaseToken, event), true);
    assert.equal(first.complete(nodeId, 'persisted', leaseToken, result), true);
  } finally {
    first.close();
  }
  const reopened = new HarnessStore(path);
  try {
    const saved = reopened.getRun('persisted');
    assert.equal(saved?.status, 'completed');
    assert.deepEqual(saved?.result, result);
    assert.deepEqual(saved?.events, [event]);
  } finally {
    reopened.close();
  }
});
