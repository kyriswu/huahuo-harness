import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { summarizeExecutions } from '../src/cloud/execution-summary.js';
import { batchTimingFields, renderBatchReport, runTimingFields } from '../src/cloud/report.js';
import { HarnessStore } from '../src/cloud/store.js';
import { batchSchema, jobSchema } from '../src/shared/protocol.js';

const hash = '5'.repeat(64);
const device = { id: hash, hardwareHash: hash, connectionId: 'route', platform: 'android', model: 'fixture', connection: 'connected', readiness: 'ready' } as const;
const step = { id: 'operator', action: 'handoff', target: { using: 'id', value: 'result' }, prompt: '核对结果', waitMs: 5_000 };
const batch = batchSchema.parse({
  batchId: 'two-cases', title: 'two cases', platform: 'android', deviceId: hash, appId: 'test.app',
  cases: [{ caseId: 'one', steps: [step] }, { caseId: 'two', steps: [step] }],
});
const zero = { passed: 0, failed: 0, inconclusive: 0, blocked: 0, needsReview: 0, interrupted: 0, humanRequests: 0, humanWaitMs: 0, timedRuns: 0, executionMs: 0,
  averageMs: null, longestRun: null, mostHumanRequests: null };
const pass = { verdict: 'passed', message: 'OK' } as const;
const fail = { verdict: 'failed', message: 'assertion failed' } as const;

test('fleet totals measure claim through close, count only actual handoffs and link one active batch', (t) => {
  let now = 100;
  const store = new HarnessStore(':memory:', { now: () => now });
  t.after(() => store.close());
  store.heartbeat('one', [device]);
  store.enqueueBatch(batch);
  now = 10_000; // queued time is excluded
  const claim = () => store.claim('one', [hash], [], false, true)!;
  const first = claim();
  assert.equal(store.getRun(first.job.runId)?.batchId, batch.batchId);
  assert.equal(store.listRuns()[0].batchId, batch.batchId);
  assert.equal(store.listDevices()[0].activeBatchId, batch.batchId);
  const handoff = (mode: 'open' | 'observe') => store.handoff('one', first.job.runId, first.leaseToken, step.id, mode);
  handoff('open');
  assert.equal(handoff('open')?.created, false);
  handoff('observe'); // same millisecond, still an actual request
  now += 500;
  assert.ok(store.complete('one', first.job.runId, first.leaseToken, pass));
  assert.ok(store.complete('one', first.job.runId, first.leaseToken, pass));
  assert.equal(store.listBatches()[0].finished, 1);
  assert.equal(store.listDevices()[0].activeBatchId, batch.batchId);
  now += 600; // gap between cases is excluded too
  const second = claim();
  store.handoff('one', second.job.runId, second.leaseToken, step.id, 'observe'); // no one needed to intervene
  now += 200;
  assert.ok(store.complete('one', second.job.runId, second.leaseToken, fail));
  assert.equal(store.listDevices()[0].activeBatchId, undefined);
  assert.equal(store.listBatches()[0].finished, 2);
  const peak = { runId: first.job.runId, caseId: 'one', ties: 1 };
  const expected = { ...zero, passed: 1, failed: 1, humanRequests: 1, timedRuns: 2, executionMs: 700,
    averageMs: 350, longestRun: { ...peak, value: 500 }, mostHumanRequests: { ...peak, value: 1 } };
  assert.deepEqual({ ...summarizeExecutions(store.listRuns()).totals }, expected);
  assert.deepEqual({ ...summarizeExecutions(store.listRuns('one')).totals }, expected);
  assert.deepEqual({ ...summarizeExecutions(store.listRuns('other')).totals }, zero);
  const detail = store.getBatch(batch.batchId, { includeRecoveryEvents: true })!;
  const fields = Object.fromEntries(batchTimingFields(detail).map(f => [f.label, f.value]));
  assert.equal(fields['累计执行耗时'], '700 毫秒（已计时 2 条，已扣除等待人工）');
  assert.equal(fields['已计时用例等待人工'], '0 秒');
  assert.equal(fields['平均每条用例'], '350 毫秒');
  assert.equal(fields['人工确认最多'], 'one · 1 次');
  assert.match(renderBatchReport(detail), /执行耗时 · 200 毫秒/);
});

test('three minutes of human wait in a five-minute run is reported separately from every execution metric', t => {
  let now = 1_000;
  const store = new HarnessStore(':memory:', { now: () => now, leaseMs: 600_000, heartbeatMs: 600_000 });
  t.after(() => store.close());
  const definition = batchSchema.parse({ ...batch, cases: batch.cases.map(c => ({
    ...c, steps: [{ ...step, waitMs: 900_000 }],
  })) });
  store.heartbeat('one', [device]);
  store.enqueueBatch(definition);
  const claim = () => store.claim('one', [hash], [], false, true)!;
  const first = claim();
  const handoff = (mode: 'open' | 'observe') => store.handoff('one', first.job.runId, first.leaseToken, step.id, mode)!;
  now += 60_000;
  const request = handoff('open').handoff;
  now += 90_000;
  assert.equal(handoff('open').created, false);
  assert.equal(store.requestHandoffRecheck(request.requestId, '00000000-0000-4000-8000-000000000001')?.accepted, true);
  now += 90_000;
  handoff('observe');
  handoff('observe');
  now += 60_000;
  assert.ok(store.complete('one', first.job.runId, first.leaseToken, pass));
  const second = claim();
  store.handoff('one', second.job.runId, second.leaseToken, step.id, 'observe');
  now += 180_000;
  assert.ok(store.complete('one', second.job.runId, second.leaseToken, pass));
  const detail = store.getBatch(batch.batchId, { includeRecoveryEvents: true })!;
  const { totals } = summarizeExecutions(detail.runs);
  assert.equal(totals.executionMs, 300_000);
  assert.equal(totals.averageMs, 150_000);
  assert.equal(totals.longestRun?.runId, second.job.runId);
  assert.equal(totals.longestRun.value, 180_000);
  assert.equal(totals.humanWaitMs, 180_000);
  assert.equal(totals.humanRequests, 1);
  assert.equal(totals.mostHumanRequests?.runId, first.job.runId);
  assert.deepEqual(runTimingFields(store.getRun(first.job.runId)!), [
    { label: '执行耗时', value: '2 分 0 秒' }, { label: '等待人工', value: '3 分 0 秒' }, { label: '请求人工确认', value: '1 次' },
  ]);
  assert.match(renderBatchReport(detail), /累计执行耗时 \| 5 分 0 秒/);
});

test('interruption has no measured duration or duplicate outcome even when an earlier runner uploads its result later', (t) => {
  let now = 100;
  const store = new HarnessStore(':memory:', { now: () => now, leaseMs: 50 });
  t.after(() => store.close());
  store.heartbeat('one', [device]);
  store.enqueue(jobSchema.parse({ runId: 'interrupted', deviceId: hash, platform: 'android', appId: 'test.app', caseId: 'standalone',
    caseVersion: 'v1', policyVersion: 'v1', recovery: {}, steps: [{ id: 'home', action: 'assertVisible', target: { using: 'id', value: 'home' } }] }));
  const run = store.claim('one', [hash])!;
  now += 70;
  const expected = { ...zero, interrupted: 1 };
  assert.deepEqual({ ...summarizeExecutions(store.listRuns()).totals }, expected);
  now += 10_000;
  assert.ok(store.complete('one', run.job.runId, run.leaseToken, pass));
  assert.deepEqual({ ...summarizeExecutions(store.listRuns()).totals }, expected);
  assert.equal(runTimingFields(store.getRun(run.job.runId)!)[0].value, '计时不完整');
});

test('an unlock pause overlapping a handoff is deducted once; missing unlock evidence is never timed as execution', t => {
  let now = 1_000;
  const store = new HarnessStore(':memory:', { now: () => now });
  t.after(() => store.close());
  const screen = (lock: 'locked' | 'unlocked') => store.heartbeat('one', [{ ...device, screen: {
    observedAt: now, display: 'on', lock, keepAwake: 'active',
  } }]);
  screen('unlocked');
  store.enqueueBatch(batch);
  for (const recordUnlock of [true, false]) {
    const { job, leaseToken } = store.claim('one', [hash], [], false, true)!;
    now += 500;
    store.handoff('one', job.runId, leaseToken, step.id, 'open');
    now += 1_000;
    screen('locked');
    assert.ok(store.appendEvent('one', job.runId, leaseToken, {
      sequence: 1, kind: 'warning', stepId: step.id, message: '检测到手机已锁屏，保留当前步骤，等待解锁。',
    }));
    now += 1_000;
    store.handoff('one', job.runId, leaseToken, step.id, 'observe');
    now += 1_000;
    if (recordUnlock) screen('unlocked');
    now += 500;
    store.complete('one', job.runId, leaseToken, pass);
    const run = store.getRun(job.runId)!;
    assert.equal(run.humanWaitMs, recordUnlock ? 3_000 : null);
    assert.equal(runTimingFields(run)[0].value, recordUnlock ? '1 秒' : '计时不完整');
  }
  assert.equal(summarizeExecutions(store.listRuns()).totals.timedRuns, 1);
});

test('replacement prompts use their own starts and a late timeout check cannot extend a human wait', t => {
  let now = 100;
  const dir = mkdtempSync(join(tmpdir(), 'human-intervals-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'state.sqlite');
  const store = new HarnessStore(db, { now: () => now });
  store.heartbeat('one', [device]);
  store.enqueue(jobSchema.parse({ runId: 'chain', deviceId: hash, platform: 'android', appId: 'test.app',
    caseId: 'chain', caseVersion: '1', policyVersion: '1', recovery: {}, steps: [{ id: 'home', action: 'assertVisible', target: { using: 'id', value: 'home' } }] }));
  const { job, leaseToken } = store.claim('one', [hash])!;
  const first = store.handoff('one', job.runId, leaseToken, 'home', 'open', 'permission')!.handoff;
  now += 2_000;
  store.handoff('one', job.runId, leaseToken, 'home', 'observe', 'permission');
  now += 1_500;
  store.handoff('one', job.runId, leaseToken, 'home', 'open', 'biometric', first.requestId);
  now += 3_000;
  store.handoff('one', job.runId, leaseToken, 'home', 'observe', 'biometric', first.requestId);
  assert.ok(store.appendEvent('one', job.runId, leaseToken, { sequence: 1, kind: 'step', stepId: 'home', message: 'verified' }));
  assert.ok(store.complete('one', job.runId, leaseToken, pass));
  assert.equal(store.getRun(job.runId)?.humanWaitMs, 5_000);
  assert.equal(summarizeExecutions(store.listRuns()).totals.executionMs, 1_500);
  store.enqueueBatch(batch);
  const next = store.claim('one', [hash], [], false, true)!;
  store.handoff('one', next.job.runId, next.leaseToken, step.id, 'open');
  now += 8_000;
  assert.equal(store.handoff('one', next.job.runId, next.leaseToken, step.id, 'expire')?.handoff.state, 'expired');
  assert.ok(store.complete('one', next.job.runId, next.leaseToken, { verdict: 'blocked', message: 'expired' }));
  assert.equal(store.getRun(next.job.runId)?.humanWaitMs, 5_000);
  store.close();
  const legacy = new DatabaseSync(db);
  legacy.exec(`DROP TRIGGER harness_accumulate_human_wait; ALTER TABLE harness_runs DROP COLUMN human_wait_ms;
    ALTER TABLE harness_handoffs DROP COLUMN opened_at`);
  legacy.close();
  const restored = new HarnessStore(db, { now: () => now });
  t.after(() => restored.close());
  assert.equal(restored.getRun(job.runId)?.humanWaitMs, null); // old successor shared its predecessor's deadline
  assert.equal(summarizeExecutions(restored.listRuns()).totals.executionMs, 3_000);
});

test('a case requiring phone installation starts timing after preparation and repeated begin receipts preserve its start', t => {
  let now = 1_000;
  const store = new HarnessStore(':memory:', { now: () => now });
  t.after(() => store.close());
  store.heartbeat('one', [{ ...device, supportsBuildInstall: true }]);
  store.enqueueBatch(batchSchema.parse({ ...batch, versionConfig: { installMode: 'android_oss', delivery: 'phone',
    expectedVersion: '1.0', fileHash: hash, ossUrl: 'https://artifacts.example.com/app.apk' } }));
  const { job, leaseToken } = store.claim('one', [hash], [hash], true, true)!;
  now += 8_000;
  assert.ok(store.beginCase('one', job.runId, leaseToken));
  now += 600;
  assert.ok(store.beginCase('one', job.runId, leaseToken));
  store.handoff('one', job.runId, leaseToken, step.id, 'observe');
  now += 400;
  assert.ok(store.complete('one', job.runId, leaseToken, pass));
  assert.equal(summarizeExecutions(store.listRuns()).totals.executionMs, 1_000);
});

test('historical occupancy uses only provable starts and explicit request history, across reopening', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-metrics-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'data.sqlite');
  let now = 100;
  const open = () => new HarnessStore(db, { now: () => now });
  const old = open();
  old.heartbeat('one', [device]);
  old.enqueueBatch(batch);
  now += 500;
  const claim = () => old.claim('one', [hash], [], false, true)!;
  const first = claim();
  old.handoff('one', first.job.runId, first.leaseToken, step.id, 'open');
  now += 50;
  old.handoff('one', first.job.runId, first.leaseToken, step.id, 'observe');
  old.complete('one', first.job.runId, first.leaseToken, pass);
  const second = claim();
  old.handoff('one', second.job.runId, second.leaseToken, step.id, 'observe');
  now += 400;
  old.complete('one', second.job.runId, second.leaseToken, { verdict: 'blocked', message: 'device became unavailable' });
  old.close();
  const legacy = new DatabaseSync(db);
  legacy.exec(`DROP TRIGGER harness_accumulate_human_wait; ALTER TABLE harness_runs DROP COLUMN human_wait_ms;
    ALTER TABLE harness_handoffs DROP COLUMN opened_at;
    ALTER TABLE harness_runs DROP COLUMN claimed_at; ALTER TABLE harness_runs DROP COLUMN human_requests`);
  legacy.close();

  for (let i = 0; i < 2; i++) {
    const restored = open();
    const peak = { runId: first.job.runId, caseId: 'one', ties: 1 };
    assert.deepEqual({ ...summarizeExecutions(restored.listRuns()).totals }, { ...zero, passed: 1, blocked: 1, humanRequests: 1, humanWaitMs: 50, timedRuns: 1,
      averageMs: 0, longestRun: { ...peak, value: 0 }, mostHumanRequests: { ...peak, value: 1 } });
    restored.close();
  }
});

test('a zero-length run is timed; queued work, retries and ties do not inflate the peaks', t => {
  const store = new HarnessStore(':memory:', { now: () => 100 });
  t.after(() => store.close());
  store.heartbeat('one', [device]);
  store.enqueueBatch(batch);
  for (let i = 0; i < 2; i++) {
    const { job, leaseToken } = store.claim('one', [hash], [], false, true)!;
    const wait = (mode: 'open' | 'observe') => store.handoff('one', job.runId, leaseToken, step.id, mode)!;
    const original = wait('open');
    assert.equal(wait('open').created, false);
    assert.ok(store.requestHandoffRecheck(original.handoff.requestId, '00000000-0000-4000-8000-000000000001'));
    wait('observe');
    assert.ok(store.complete('one', job.runId, leaseToken, pass));
  }
  const report = store.getBatch(batch.batchId, { includeRecoveryEvents: true })!;
  for (const entry of report.cases) {
    assert.equal(entry.run?.humanRequests, 1);
    assert.deepEqual(entry.waitActivity, [{ stepId: step.id, rechecks: 1, reminders: 0 }]);
  }
  const { totals } = summarizeExecutions(report.runs);
  assert.equal(totals.averageMs, 0);
  assert.equal(totals.longestRun?.value, 0);
  assert.equal(totals.longestRun?.ties, 2);
  assert.equal(totals.mostHumanRequests?.value, 1);
  assert.equal(totals.mostHumanRequests?.ties, 2);
  assert.match(renderBatchReport(report), /并列 2 条/);
});

test('device analysis uses the assigned hardware across nodes and separates inconclusive results and queued work', (t) => {
  const store = new HarnessStore(':memory:');
  t.after(() => store.close());
  store.heartbeat('one', [device]);
  store.enqueueBatch(batch);
  assert.deepEqual(summarizeExecutions(store.listRuns()), { totals: zero, devices: [] });
  const first = store.claim('one', [hash], [], false, true)!;
  assert.equal(summarizeExecutions(store.listRuns()).devices[0].attempts, 1);
  store.handoff('one', first.job.runId, first.leaseToken, step.id, 'observe');
  store.complete('one', first.job.runId, first.leaseToken, fail);
  const run = store.getRun(first.job.runId)!;
  const ios = '6'.repeat(64);
  const summary = summarizeExecutions([run, { ...run, nodeId: 'second-mac', job: { ...run.job, runId: 'later' },
    updatedAt: run.updatedAt + 5 }, { ...run, status: 'interrupted', result: fail },
    { ...run, deviceId: ios, job: { ...run.job, platform: 'ios' }, result: { verdict: 'blocked', message: 'locked' } }]);
  assert.deepEqual(summary.devices.map(({ deviceId, platform, attempts, passed, failed, blocked, interrupted, latestFailure }) =>
    [deviceId, platform, attempts, passed, failed, blocked, interrupted, latestFailure?.runId]), [
    [hash, 'android', 3, 0, 2, 0, 1, 'later'], [ios, 'ios', 1, 0, 0, 1, 0, undefined],
  ]);
});

test('unreadable handoff time belongs to the runner, with a fresh human wait after a verified negative', t => {
  let now = 1_000;
  const store = new HarnessStore(':memory:', {now: () => now});
  t.after(() => store.close());
  store.heartbeat('one', [device]);
  store.enqueueBatch(batch);
  const {job, leaseToken} = store.claim('one', [hash], [], false, true)!;
  const handoff = store.handoff('one', job.runId, leaseToken, step.id, 'open')!.handoff;
  const reading = (sequence: number, phase: 'recovering' | 'waiting', at: number) =>
    store.appendEvent('one', job.runId, leaseToken, {sequence, stepId: step.id, kind: 'recovery', message: 'read', handoffRead: { requestId: handoff.requestId, phase, at }});
  now = 2_500;
  assert.ok(reading(1, 'recovering', 2_000));
  now = 3_000;
  assert.ok(reading(2, 'waiting', now));
  now = 4_500;
  assert.ok(reading(3, 'recovering', 4_000));
  now = 5_000;
  store.handoff('one', job.runId, leaseToken, step.id, 'observe');
  assert.ok(store.complete('one', job.runId, leaseToken, pass));
  assert.equal(store.getRun(job.runId)?.humanWaitMs, 2_000);
  assert.ok(reading(3, 'recovering', 4_000));
  assert.equal(store.getRun(job.runId)?.humanWaitMs, 2_000);
});
