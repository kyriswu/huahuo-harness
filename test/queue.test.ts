import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { executionDurationMs } from '../src/cloud/execution-summary.js';
import { HarnessStore, StoreConflict } from '../src/cloud/store.js';
import { assignmentSchema, heartbeatSchema, jobSchema, protocolVersion, type DeviceReport, type Job } from '../src/shared/protocol.js';

const nodeId = 'mac-lab';
const androidHash = 'a'.repeat(64);
const iosHash = 'b'.repeat(64);
const android = {
  id: androidHash,
  hardwareHash: androidHash,
  connectionId: 'android-one',
  platform: 'android',
  model: 'Test Android',
  connection: 'connected',
  readiness: 'ready',
} satisfies DeviceReport;
const ios = {
  ...android, id: iosHash, hardwareHash: iosHash, connectionId: 'iphone-one', platform: 'ios', model: 'Test iPhone',
} satisfies DeviceReport;
const target = { using: 'accessibility id', value: 'Home' } as const;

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
  assert.equal(jobSchema.safeParse({ ...valid, deviceId: android.connectionId }).success, false);
});

function checkpointRun(t: TestContext, firstIsTap = false) {
  const { store, advance } = queue(t);
  const subject = job('resume-original', { steps: [
    firstIsTap ? { id: 'first', action: 'tap', target, repeatSafe: false, timeoutMs: 1_000 }
      : { id: 'first', action: 'wait', target, timeoutMs: 1_000 },
    { id: 'second', action: 'assertVisible', target, timeoutMs: 1_000 },
  ] });
  store.heartbeat(nodeId, [android]);
  store.enqueue(subject);
  const lease = assignmentSchema.parse(store.claim(nodeId));
  const request = { nodeId, hardwareHash: androidHash, runId: subject.runId, leaseToken: lease.leaseToken,
    checkpoint: 1, stepId: 'second', resumeId: randomUUID() };
  const record = (stepId: string, sequence: number) => store.appendEvent(nodeId, subject.runId, lease.leaseToken,
    { sequence, stepId, kind: 'step', message: 'Verified on the phone.' });
  return { store, advance, request, record };
}

test('live progress counts each declared step with a completion receipt once', (t) => {
  const { store, record, request } = checkpointRun(t);
  const progress = () => store.listRuns(nodeId).find(run => run.job.runId === request.runId)?.completedSteps;
  assert.equal(progress(), 0);
  assert.ok(store.appendEvent(nodeId, request.runId, request.leaseToken, { sequence: 1, kind: 'recovery', stepId: 'first', message: 'Retrying.' }));
  assert.ok(record('other-step', 2));
  assert.equal(progress(), 0);
  assert.ok(record('first', 3));
  assert.ok(record('first', 3)); // Redelivery after a lost response.
  assert.ok(record('first', 4));
  assert.equal(progress(), 1);
  assert.ok(record('second', 5));
  assert.equal(progress(), 2);
  assert.ok(store.complete(nodeId, request.runId, request.leaseToken, { verdict: 'passed', message: 'Done.' }));
  assert.equal(progress(), undefined);
});

test('checkpoint window readiness follows the current connection, Runner receipt and unfinished step', t => {
  const { store, record, request, advance } = checkpointRun(t);
  const { runId, leaseToken, stepId } = request;
  let sequence = 1;
  assert.ok(record('first', sequence++));
  const report = (message: string, kind: 'recovery' | 'warning' = 'recovery') => {
    assert.ok(store.appendEvent(nodeId, runId, leaseToken, {sequence: sequence++, stepId, kind, message}));
  };
  const expectPhase = (expected?: 'waiting' | 'verified') => {
    const runs = [store.listRuns(nodeId)[0], store.getRun(runId), store.getRun(runId, {includeScreenshot: false})];
    for (const run of runs) assert.equal(run?.stepMonitoring?.windowRecovery, expected);
  };
  const waiting = '设备已重新连接，正在等待目标 App 窗口。';
  const verified = '已读到目标 App 的可见窗口，从保存的步骤继续。';
  store.heartbeat(nodeId, [android]);
  report('同一台设备已重新连接，从保存的步骤核对现场。');
  expectPhase();
  report(verified, 'warning');
  expectPhase();
  report(waiting + '已取得设备租约。');
  expectPhase('waiting');
  report(verified);
  expectPhase('verified');
  store.heartbeat(nodeId, []);
  expectPhase();
  store.heartbeat(nodeId, [android]);
  expectPhase();
  assert.doesNotMatch(store.getRun(runId)!.stepMonitoring!.message, /已读到/);
  report(waiting);
  expectPhase('waiting');
  report(verified);
  expectPhase('verified');
  advance(101);
  store.heartbeat(nodeId, [android]);
  const resumed = store.resumeCheckpoint(request);
  assert.ok(resumed && typeof resumed === 'object');
  expectPhase();
  assert.ok(store.appendEvent(nodeId, runId, resumed.leaseToken, {sequence: sequence++, stepId, kind: 'recovery', message: verified}));
  expectPhase('verified');
  assert.ok(store.appendEvent(nodeId, runId, resumed.leaseToken, {sequence, stepId, kind: 'step', message: 'Verified.'}));
  expectPhase();
  assert.ok(store.complete(nodeId, runId, resumed.leaseToken, {verdict:'passed', message:'Done.'}));
  expectPhase();
});

test('an expired read-only checkpoint reserves its phone, rotates the lease and fences the old run holder', (t) => {
  const { store, advance, request, record } = checkpointRun(t);
  assert.equal(record('first', 1), true);
  advance(101);
  store.enqueue(job('next-case'));
  store.heartbeat('other-mac', [android]);
  assert.equal(store.claim('other-mac'), null);
  assert.equal(store.resumeCheckpoint({ ...request, nodeId: 'other-mac' }), null);
  assert.equal(store.resumeCheckpoint({ ...request, hardwareHash: iosHash }), null);
  assert.equal(store.resumeCheckpoint(request), 'device-unavailable');
  store.heartbeat(nodeId, [{ ...android, connectionId: 'new-wifi-port' }]);
  const resumed = store.resumeCheckpoint(request);
  assert.ok(resumed && typeof resumed === 'object');
  assert.equal(resumed.connectionId, 'new-wifi-port');
  assert.notEqual(resumed.leaseToken, request.leaseToken);
  assert.deepEqual(store.resumeCheckpoint(request), resumed);
  store.heartbeat(nodeId, [{ ...android, connectionId: 'another-wifi-port' }]);
  assert.deepEqual(store.resumeCheckpoint(request), { ...resumed, connectionId: 'another-wifi-port' });
  assert.equal(store.resumeCheckpoint({ ...request, resumeId: randomUUID() }), null);
  assert.equal(store.reconnect(nodeId, request.runId, request.leaseToken, androidHash), null);
  assert.equal(store.complete(nodeId, request.runId, request.leaseToken, { verdict: 'passed', message: 'stale' }), false);
  assert.equal(record('second', 2), false);
  assert.equal(store.claim('other-mac'), null);
  assert.equal(store.appendEvent(nodeId, request.runId, resumed.leaseToken, { kind: 'step', sequence: 2, stepId: 'second', message: 'Verified.' }), true);
  assert.equal(store.complete(nodeId, request.runId, resumed.leaseToken, { verdict: 'passed', message: 'Done.' }), true);
  assert.equal(store.getRun(request.runId)?.reviewPending, undefined);
  assert.equal(store.resumeCheckpoint(request), null);
  assert.equal(store.resumeCheckpoint({ ...request, settlementOnly: true }), 'settled');
});

test('checkpoint resume cannot skip an unacknowledged tap, roll back a receipt, or revive a settled review', (t) => {
  const { store, advance, request, record } = checkpointRun(t, true);
  advance(101);
  store.heartbeat(nodeId, [android]);
  assert.equal(store.resumeCheckpoint(request), null);
  assert.equal(store.resumeCheckpoint({ ...request, checkpoint: 0, stepId: 'first' }), null);
  assert.equal(record('first', 1), true);
  assert.equal(store.resumeCheckpoint({ ...request, stepId: 'first' }), null);
  assert.equal(record('second', 2), true);
  assert.equal(store.resumeCheckpoint(request), null);
  assert.equal(store.resolveRunReview(request.runId), true);
  assert.equal(store.resumeCheckpoint(request), null);
});

test('read-only steps with delayed receipts can reconcile but the grace period is measured from the original expiry', (t) => {
  const { store, advance, request } = checkpointRun(t);
  advance(100 + 5 * 60_000 - 1);
  store.heartbeat(nodeId, [android]);
  assert.equal(store.resumeCheckpoint({ ...request, stepId: 'missing' }), null);
  advance(1);
  assert.equal(store.resumeCheckpoint(request), null);
  const other = checkpointRun(t);
  other.advance(101);
  other.store.heartbeat(nodeId, [android]);
  const resumed = other.store.resumeCheckpoint(other.request);
  assert.ok(resumed && typeof resumed === 'object');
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

test('device inventory and run history keep the same Android identity across transports', (t) => {
  const { store } = queue(t);
  const otherHash = 'c'.repeat(64);
  const direct = { ...android, connectionId: '192.0.2.11:39747' };
  const discovered = { ...android, connectionId: 'adb-phone._adb-tls-connect._tcp' };
  const sameModel = { ...android, id: otherHash, hardwareHash: otherHash, connectionId: 'other-phone' };
  const unidentified = {
    ...android, id: 'unidentified-phone', hardwareHash: undefined, connectionId: 'unidentified-phone', readiness: 'blocked',
  } as const;
  const visibleIds = [androidHash, otherHash].sort();
  const reports = [direct, sameModel, unidentified];
  store.heartbeat(nodeId, reports);
  assert.deepEqual(store.listDevices().map(({ id }) => id).sort(), visibleIds);
  assert.deepEqual(store.listPendingConnections().map((route) => route.connectionId), [unidentified.connectionId]);
  assert.equal(heartbeatSchema.safeParse({ nodeId, protocolVersion, devices: reports }).success, true);

  store.enqueue(job('direct-run', { deviceId: androidHash }));
  const lease = assignmentSchema.parse(store.claim(nodeId));
  assert.equal(lease.connectionId, direct.connectionId);
  assert.equal(store.listDevices(androidHash)[0]?.status, 'busy');
  assert.equal(store.complete(nodeId, 'direct-run', lease.leaseToken, { verdict: 'passed', message: 'Complete.' }), true);

  store.heartbeat(nodeId, [{ ...discovered, readiness: 'unverified', verificationPhase: 'checking' }, sameModel, unidentified]);
  assert.equal(store.canRecheckDevice(nodeId, androidHash), true);
  store.heartbeat(nodeId, [discovered, sameModel, unidentified]);
  assert.deepEqual(store.listDevices().map(({ id }) => id).sort(), visibleIds);
  assert.deepEqual(store.listDevices(androidHash).map(({ id, connectionId, status }) => ({ id, connectionId, status })), [
    { id: androidHash, connectionId: discovered.connectionId, status: 'ready' },
  ]);
  assert.equal(store.getRun('direct-run')?.deviceId, androidHash);
  store.enqueue(job('next-route-run', { deviceId: androidHash }));
  const next = assignmentSchema.parse(store.claim(nodeId, [androidHash]));
  assert.equal(next.connectionId, discovered.connectionId);
  assert.equal(next.deviceId, androidHash);
});

test('an unidentified connection remains visible in pairing diagnostics and cannot receive a run', (t) => {
  const { store } = queue(t);
  store.heartbeat(nodeId, [{
    id: 'unidentified-phone', connectionId: 'unidentified-phone', model: 'Test Android',
    platform: 'android', connection: 'connected', readiness: 'blocked',
  }]);
  store.enqueue(job('unsafe-fallback'));
  assert.equal(store.listDevices().length, 0);
  assert.equal(store.listPendingConnections()[0]?.connectionId, 'unidentified-phone');
  assert.equal(store.canRecheckDevice(nodeId, 'unidentified-phone'), false);
  assert.throws(() => store.requestDevicePreparation('unidentified-phone'), StoreConflict);
  assert.equal(store.claim(nodeId), null);
  assert.equal(store.claim(nodeId, [androidHash]), null);
  assert.equal(store.getRun('unsafe-fallback')?.status, 'queued');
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
  assert.equal(store.listDevices()[0].businessReviewPending, true);

  store.heartbeat(nodeId, [{ ...android, readiness: 'unverified', verificationPhase: 'checking' }]);
  assert.equal(store.claim(nodeId), null);
  assert.equal(store.canRecheckDevice(nodeId, androidHash), false);
  assert.equal(store.resolveRunReview(oldRun.job.runId), true);
  assert.equal(store.canRecheckDevice(nodeId, androidHash), true);
  store.heartbeat(nodeId, [android]);
  assert.equal(store.claim(nodeId)?.job.runId, 'new-run');
  const result = { verdict: 'needs-review', stepId: 'home', message: 'Operation unconfirmed.' } as const;
  assert.equal(store.complete(nodeId, oldRun.job.runId, oldRun.leaseToken, result), true);
  assert.equal(store.getRun('old-run')?.status, 'interrupted');
  assert.deepEqual(store.getRun('old-run')?.result, result);
  assert.equal(store.getRun('new-run')?.status, 'running');
  assert.equal(store.listDevices()[0].status, 'busy');
});

test('removing a device from inventory reserves its lease until it expires', (t) => {
  const { store, advance } = queue(t);
  store.heartbeat(nodeId, [android]);
  store.enqueue(job('running'));
  store.enqueue(job('waiting'));
  const assignment = assignmentSchema.parse(store.claim(nodeId));
  assert.equal(assignment.job.runId, 'running');
  store.heartbeat(nodeId, []);
  assert.equal(store.getRun('running')?.status, 'running');
  assert.equal(store.renew(nodeId, 'running', assignment.leaseToken), null);
  assert.equal(store.listDevices()[0].connection, 'offline');
  assert.equal(store.claim(nodeId), null);
  advance(100);
  assert.equal(store.getRun('running')?.interruptionReason, 'lease-expired');
  assert.equal(store.listDevices()[0].businessReviewPending, true);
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

test('lost checkpoint grant survives another expiry only for its original proof and grace window', t => {
  const { store, advance, request, record } = checkpointRun(t, true);
  assert.ok(record('first', 1));
  advance(101);
  store.heartbeat(nodeId, [android]);
  const hint = { ...android, hardwareHash: undefined, readiness: 'unverified' as const, identityUnconfirmed: true };
  store.heartbeat(nodeId, [hint]);
  assert.equal(store.resumeCheckpoint(request), 'device-unavailable');
  store.heartbeat(nodeId, [android]);
  const first = store.resumeCheckpoint(request);
  assert.ok(first && typeof first === 'object');
  assert.equal(store.resumeCheckpoint({ ...request, settlementOnly: true }), null);

  advance(101);
  assert.equal(store.resumeCheckpoint(request), 'device-unavailable');
  store.heartbeat(nodeId, [{ ...android, connectionId: 'after-outage' }]);
  for (const mismatch of [{ nodeId: 'other-mac' }, { hardwareHash: iosHash }, { resumeId: randomUUID() },
    { leaseToken: randomUUID() }, { checkpoint: 0, stepId: 'first' }]) {
    assert.equal(store.resumeCheckpoint({ ...request, ...mismatch }), null);
  }
  const second = store.resumeCheckpoint(request);
  assert.ok(second && typeof second === 'object');
  assert.notEqual(second.leaseToken, first.leaseToken);
  assert.equal(second.connectionId, 'after-outage');
  assert.equal(store.grantScreenRestore(nodeId, request.runId, androidHash, second.connectionId), null);
  assert.equal(store.reconnect(nodeId, request.runId, first.leaseToken, androidHash), null);
  assert.deepEqual(store.resumeCheckpoint(request), second);
  advance(5 * 60_000 - 102);
  store.heartbeat(nodeId, [android]);
  assert.equal(store.resumeCheckpoint(request), null);
  assert.equal(store.resumeCheckpoint({ ...request, settlementOnly: true }), null);
  assert.ok(store.resolveRunReview(request.runId));
  assert.equal(store.resumeCheckpoint(request), null);
  assert.equal(store.resumeCheckpoint({ ...request, settlementOnly: true }), 'settled');
  for (const mismatch of [{ nodeId: 'other' }, { hardwareHash: iosHash }, { resumeId: randomUUID() },
    { leaseToken: first.leaseToken }, { checkpoint: 0, stepId: 'first' }]) {
    assert.equal(store.resumeCheckpoint({ ...request, ...mismatch, settlementOnly: true }), null);
  }
});

test('an advanced checkpoint cannot grant an earlier step; only a settled cloud outcome releases its stale journal', t => {
  const { store, advance, request, record } = checkpointRun(t, true);
  assert.ok(record('first', 1));
  advance(101);
  store.heartbeat(nodeId, [android]);
  const grant = store.resumeCheckpoint(request);
  assert.ok(grant && typeof grant === 'object');
  assert.ok(store.appendEvent(nodeId, request.runId, grant.leaseToken, { sequence: 2, stepId: 'second', kind: 'step', message: 'Done.' }));
  advance(101);
  store.heartbeat(nodeId, [android]);
  assert.equal(store.resumeCheckpoint(request), null);
  assert.equal(store.resumeCheckpoint({ ...request, settlementOnly: true }), null);
  const verdict = { verdict: 'needs-review', message: 'Authoritative result' } as const;
  assert.ok(store.complete(nodeId, request.runId, grant.leaseToken, verdict));
  assert.equal(store.resumeCheckpoint({ ...request, settlementOnly: true }), null);
  assert.ok(store.resolveRunReview(request.runId));
  assert.equal(store.resumeCheckpoint({ ...request, settlementOnly: true }), 'settled');
  assert.equal(store.getRun(request.runId)?.result?.message, verdict.message);
});

test('an unanswered first claim survives both restarts and 31 seconds without blocking another phone', t => {
  const root = mkdtempSync(join(tmpdir(), 'harness-offer-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let now = 1_000;
  const open = () => new HarnessStore(join(root, 'harness.db'), { now: () => now });
  let store = open();
  t.after(() => store.close());
  const intents = { [androidHash]: randomUUID(), [iosHash]: randomUUID() };
  const poll = (id: string, key = intents[id]) =>
    store.claim(nodeId, [id], [], false, true, 'installed', false, false, false, { [id]: key });
  const a = job('offered-tap', { deviceId: androidHash, steps: [
    { id: 'submit', action: 'tap', target, timeoutMs: 1_000, repeatSafe: false },
  ] });
  const b = job('other-phone', { platform: 'ios', deviceId: iosHash });
  store.heartbeat(nodeId, [android, ios]);
  store.enqueue(a); store.enqueue(b);
  const lost = poll(androidHash)!; // Connection breaks after the transaction commits.
  assert.equal(lost.claimRequestId, intents[androidHash]);
  assert.equal(store.renew(nodeId, a.runId, lost.leaseToken), null);
  assert.equal(store.complete(nodeId, a.runId, lost.leaseToken, { verdict: 'passed', message: 'Invalid token' }), false);
  const other = poll(iosHash)!;
  const bGrant = store.acceptClaim(nodeId, b.runId, iosHash, ios.connectionId, other.leaseToken);
  assert.ok(bGrant && typeof bGrant === 'object');
  assert.ok(store.complete(nodeId, b.runId, bGrant.leaseToken, { verdict: 'passed', message: 'Other phone ran.' }));
  store.close(); store = open(); now += 31_000;
  const changed = {...android, connectionId: 'android-after-restart'};
  store.heartbeat(nodeId, [changed, ios]);
  const replay = poll(androidHash)!;
  assert.equal(replay.job.runId, a.runId);
  assert.equal(replay.leaseToken, lost.leaseToken);
  assert.equal(replay.connectionId, changed.connectionId);
  assert.equal(store.acceptClaim(nodeId, a.runId, androidHash, android.connectionId, replay.leaseToken), 'device-unavailable');
  const first = store.acceptClaim(nodeId, a.runId, androidHash, changed.connectionId, replay.leaseToken);
  assert.ok(first && typeof first === 'object');
  assert.notEqual(first.leaseToken, replay.leaseToken);
  assert.equal(poll(androidHash), null);
  // Lose the acceptance response too. An untouched journal still has only
  // its offer token, so it has had no means to authorize a click.
  now += 31_000; store.heartbeat(nodeId, [changed, ios]);
  const accepted = store.acceptClaim(nodeId, a.runId, androidHash, changed.connectionId, replay.leaseToken);
  assert.ok(accepted && typeof accepted === 'object');
  assert.notEqual(accepted.leaseToken, first.leaseToken);
  assert.equal(store.renew(nodeId, a.runId, first.leaseToken), null);
  assert.ok(store.appendEvent(nodeId, a.runId, accepted.leaseToken, { sequence: 1, kind: 'step', stepId: 'submit', message: 'Confirmed once.' }));
  assert.equal(store.acceptClaim(nodeId, a.runId, androidHash, changed.connectionId, replay.leaseToken), null,
    'a delayed acceptance cannot re-issue an execution grant after a step receipt');
  assert.ok(store.complete(nodeId, a.runId, accepted.leaseToken, { verdict: 'passed', message: 'Done.' }));
  store.enqueue(job('next-offer', {deviceId: androidHash}));
  assert.equal(store.acceptClaim(nodeId, a.runId, androidHash, changed.connectionId, replay.leaseToken), null);
  assert.equal(poll(androidHash), null, 'an already used request must never reserve a different run');
});

test('abandoned, unaccepted grants return to the queue and their offer tokens cannot start the run', t => {
  const { store, advance } = queue(t);
  store.heartbeat(nodeId, [android]); store.enqueue(job('orphaned-offer'));
  const pick = () => store.claim(nodeId, [androidHash], [], false, false, 'installed', false, false, false, { [androidHash]: randomUUID() })!;
  const initial = pick();
  advance(301_000);
  store.heartbeat(nodeId, [{...android, connectionId: 'after-grace'}]);
  assert.equal(store.acceptClaim(nodeId, initial.job.runId, androidHash, 'after-grace', initial.leaseToken), null);
  const next = pick();
  assert.equal(next.job.runId, initial.job.runId);
  assert.notEqual(next.leaseToken, initial.leaseToken);
});

test('an expired tap may resume only to read its declared postcondition on the original phone', t => {
  const { store, advance } = queue(t);
  const subject = job('pending-save', { steps: [
    { id: 'save', action: 'tap', target, after: { using: 'id', value: 'saved' }, repeatSafe: false, timeoutMs: 1_000 },
    { id: 'next', action: 'assertVisible', target, timeoutMs: 1_000 },
  ] });
  store.heartbeat(nodeId, [android]);
  store.enqueue(subject);
  const lease = assignmentSchema.parse(store.claim(nodeId));
  const request = { nodeId, hardwareHash: androidHash, runId: subject.runId, leaseToken: lease.leaseToken,
    checkpoint: 0, stepId: 'save', resumeId: randomUUID() };
  advance(101);
  assert.equal(store.resumeCheckpoint({ ...request, verifyAfterTap: true }), 'device-unavailable');
  store.heartbeat(nodeId, [{ ...android, connectionId: 'new-route' }]);
  assert.equal(store.resumeCheckpoint(request), null);
  assert.equal(store.resumeCheckpoint({ ...request, hardwareHash: iosHash, verifyAfterTap: true }), null);
  assert.equal(store.resumeCheckpoint({ ...request, checkpoint: 1, stepId: 'next', verifyAfterTap: true }), null);
  const granted = store.resumeCheckpoint({ ...request, verifyAfterTap: true });
  assert.ok(granted && typeof granted === 'object');
  assert.equal(granted.connectionId, 'new-route');
  assert.deepEqual(store.resumeCheckpoint({ ...request, verifyAfterTap: true }), granted);
  assert.equal(store.renew(nodeId, subject.runId, lease.leaseToken), null);
  const plain = checkpointRun(t, true);
  plain.advance(101);
  plain.store.heartbeat(nodeId, [android]);
  assert.equal(plain.store.resumeCheckpoint({ ...plain.request, checkpoint: 0, stepId: 'first', verifyAfterTap: true }), null);
});

test('late results with complete ordered receipts close only their own run and permit automatic device recheck', t => {
  for (const ids of [['first', 'second'], ['first'], ['second', 'first'], ['first', 'first'], []]) {
    const { store, advance, request, record } = checkpointRun(t);
    for (const [i, id] of ids.entries()) assert.equal(record(id, i+1), true);
    advance(101);
    store.heartbeat(nodeId, [android]);
    const result = {verdict:'passed', message:'Verified'} as const;
    const complete = ids.join(',') === 'first,second';
    assert.ok(store.complete(nodeId, request.runId, request.leaseToken, result));
    assert.ok(store.complete(nodeId, request.runId, request.leaseToken, result));
    const run = store.getRun(request.runId)!;
    assert.equal(run.result?.verdict, complete ? 'passed' : 'needs-review');
    assert.equal(run.status, complete ? 'completed' : 'interrupted');
    assert.equal(run.interruptionReason, 'lease-expired');
    assert.equal(Boolean(run.reviewPending), !complete);
    assert.equal(executionDurationMs(run), undefined, 'a delayed upload cannot establish actual execution duration');
    store.enqueue(job('next-job'));
    store.heartbeat(nodeId, [{...android, readiness:'unverified', verificationPhase:'checking'}]);
    assert.equal(store.canRecheckDevice(nodeId, androidHash), complete);
    store.heartbeat(nodeId, [android]);
    assert.equal(store.claim(nodeId)?.job.runId, complete ? 'next-job' : undefined);
  }
});

test('a delayed final result can wait for its missing step without rewriting a subsequent lease', t => {
  for (const acknowledged of [false, true]) {
    const { store, advance, request, record } = checkpointRun(t);
    const result = {verdict:'passed', message:'Verified'} as const;
    assert.ok(record('first', 1));
    advance(101);
    assert.ok(store.complete(nodeId, request.runId, request.leaseToken, result));
    assert.equal(store.getRun(request.runId)?.result?.verdict, 'needs-review');
    if (acknowledged) {
      assert.equal(store.resolveRunReview(request.runId), true);
      store.enqueue(job('another-case'));
      store.heartbeat(nodeId, [{...android, readiness:'unverified', verificationPhase:'checking'}]);
      assert.equal(store.canRecheckDevice(nodeId, androidHash), true);
      store.heartbeat(nodeId, [android]);
      assert.equal(store.claim(nodeId)?.job.runId, 'another-case');
    }
    assert.ok(record('second', 2));
    assert.equal(store.getRun(request.runId)?.status, acknowledged ? 'interrupted' : 'completed', 'the last receipt settles without another final RPC');
    assert.ok(store.complete(nodeId, request.runId, request.leaseToken, result));
    assert.equal(store.getRun(request.runId)?.status, acknowledged ? 'interrupted' : 'completed');
    if (acknowledged) assert.equal(store.getRun('another-case')?.status, 'running');
  }
});

test('a gap before the last completed step cannot hide a crash in a late report', t => {
  for (const crashed of [false, true]) {
    const { store, advance, request, record } = checkpointRun(t);
    assert.ok(record('first', 1));
    assert.ok(record('second', 3));
    advance(101);
    assert.ok(store.complete(nodeId, request.runId, request.leaseToken, {verdict:'passed', message:'Verified'}));
    assert.equal(store.getRun(request.runId)?.result?.verdict, 'needs-review');
    assert.ok(store.appendEvent(nodeId, request.runId, request.leaseToken, {sequence:2, kind:'warning', stepId:'second',
      message:'Device observation', ...(crashed && {appProcess:'crashed' as const})}));
    assert.equal(store.getRun(request.runId)?.result?.verdict, crashed ? 'needs-review' : 'passed');
  }
});
