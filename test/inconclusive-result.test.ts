import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { summarizeExecutions } from '../src/cloud/execution-summary.js';
import { renderBatchReport } from '../src/cloud/report.js';
import { HarnessStore } from '../src/cloud/store.js';
import { batchSchema, jobResultSchema, type DeviceReport } from '../src/shared/protocol.js';

const hash = '1'.repeat(64);
const phone: DeviceReport = { id: hash, hardwareHash: hash, connectionId: 'usb', platform: 'android',
  model: 'Redmi', connection: 'connected', readiness: 'ready' };
const target = { using: 'id', value: 'agreement' };
const navigation = { id: 'open', action: 'tap', purpose: 'navigation', target, after: { ...target, value: 'document' } };
const read = { id: 'read', action: 'assertVisible', target };
const common = { batchId: 'outcomes', title: '协议页', platform: 'android', deviceId: hash, appId: 'com.example' };
const navMessage = '未能核实指定页面是否已打开。这条用例已结束，未再次点击。';
const readMessage = '控件读取不可用或超时，无法核实当前页面。';
const readRecovery = '页面读取中断，正在本机重新读取并核对当前步骤。';

test('0.1.45 observation results close the case, preserve evidence and release the phone, including legacy result replay', t => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-outcome-'));
  const path = join(dir, 'cloud.sqlite');
  const store = new HarnessStore(path);
  const database = new DatabaseSync(path);
  t.after(() => { database.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.heartbeat('mac', [phone]);
  store.enqueueBatch(batchSchema.parse({ ...common, cases: [
    { caseId: 'agreement', steps: [navigation] }, { caseId: 'settings', steps: [read] },
  ] }));
  const first = store.claim('mac')!;
  const result = { verdict: 'blocked' as const, stepId: 'open', message: navMessage, screenshot: 'AQ==' };
  const canonical = jobResultSchema.parse({ ...result, verdict: 'inconclusive' });
  const complete = (r: typeof result | typeof canonical) => store.complete('mac', first.job.runId, first.leaseToken, r);
  assert.ok(complete(result));
  const persisted = database.prepare('SELECT result_json FROM harness_runs WHERE run_id=?');
  assert.equal(JSON.parse(String(persisted.get(first.job.runId)?.result_json)).verdict, 'inconclusive');
  assert.ok(complete(result));
  assert.ok(complete(canonical));

  // A database from before the upgrade retains its original receipt.
  database.prepare("UPDATE harness_runs SET result_json=json_set(result_json,'$.verdict','blocked') WHERE run_id=?").run(first.job.runId);
  assert.deepEqual(store.getRun(first.job.runId)?.result, canonical);
  const summary = store.listRuns().find(run => run.job.runId === first.job.runId)!;
  assert.equal(summary.result?.screenshot, undefined);
  assert.equal(summary.result?.verdict, 'inconclusive');
  assert.equal(store.getBatch(common.batchId)?.runs[0].result?.verdict, 'inconclusive');
  assert.ok(complete(result));
  assert.ok(complete(canonical));
  assert.equal(complete({ ...canonical, screenshot: 'Ag==' }), false);
  assert.equal(JSON.parse(String(persisted.get(first.job.runId)?.result_json)).verdict, 'blocked');
  assert.equal(store.listDevices()[0].businessReviewPending, undefined);
  const second = store.claim('mac')!;
  assert.equal(second.job.caseId, 'settings');
  assert.ok(store.complete('mac', second.job.runId, second.leaseToken, {verdict: 'passed', message: '已核实'}));
  assert.equal(store.getBatch(common.batchId)?.status, 'completed');
  const { totals, devices } = summarizeExecutions(store.listRuns());
  assert.equal(totals.inconclusive, 1);
  assert.equal(totals.passed + totals.failed, 1);
  assert.equal(devices[0].inconclusive, 1);
});

test('legacy ambiguous reads require execution evidence; setup failures, unmarked taps and outstanding reviews retain their verdict', t => {
  const store = new HarnessStore(':memory:');
  t.after(() => store.close());
  store.heartbeat('mac', [phone]);
  store.enqueueBatch(batchSchema.parse({ ...common, cases: [
    ...['unobserved', 'preparation', 'observed'].map(caseId => ({caseId, steps: [read]})),
    {caseId: 'ordinary-tap', steps: [{ ...navigation, purpose: undefined }]}, {caseId: 'review', steps: [navigation]},
  ] }));
  for (const caseId of ['unobserved', 'preparation', 'observed']) {
    const { job, leaseToken } = store.claim('mac')!;
    assert.equal(job.caseId, caseId);
    if (caseId !== 'unobserved') assert.ok(store.appendEvent('mac', job.runId, leaseToken,
      { sequence: 1, stepId: read.id, kind: 'recovery', message: readRecovery }));
    if (caseId === 'preparation') assert.ok(store.appendEvent('mac', job.runId, leaseToken, {
      sequence: 2, stepId: read.id, kind: 'warning', message: '准备自动化会话时超时。',
      diagnostic: { stage: 'prepare', code: 'ui-unavailable', component: 'runner', observedAt: 1 },
    }));
    const result = {verdict: 'blocked', stepId: read.id, message: readMessage} as const;
    assert.ok(store.complete('mac', job.runId, leaseToken, result));
    assert.equal(store.getRun(job.runId)?.result?.verdict, caseId === 'observed' ? 'inconclusive' : 'blocked');
    if (caseId === 'observed') {
      assert.ok(store.appendEvent('mac', job.runId, leaseToken, {sequence: 2, stepId: read.id, kind: 'warning',
        message: '迟到的诊断', diagnostic: {stage: 'resume', component: 'runner', code: 'session-lost', observedAt: 2}}));
      assert.ok(store.complete('mac', job.runId, leaseToken, result));
      assert.equal(store.getRun(job.runId)?.result?.verdict, 'inconclusive');
    }
  }
  const tap = store.claim('mac')!;
  assert.ok(store.complete('mac', tap.job.runId, tap.leaseToken, {verdict: 'blocked', stepId: 'open', message: navMessage}));
  assert.equal(store.getRun(tap.job.runId)?.result?.verdict, 'blocked');
  const review = store.claim('mac')!;
  assert.ok(store.complete('mac', review.job.runId, review.leaseToken, {verdict: 'needs-review', stepId: 'open', message: navMessage}));
  const { totals } = summarizeExecutions(store.listRuns());
  assert.equal(totals.needsReview, 1);
  assert.equal(totals.blocked, 3);
  assert.equal(totals.inconclusive, 1);
  assert.equal(store.listDevices()[0].businessReviewPending, true);
  assert.equal(store.resolveRunReview(review.job.runId, store.getRun(review.job.runId)?.updatedAt), true);
  const settled = summarizeExecutions(store.listRuns());
  assert.equal(settled.totals.needsReview, 0);
  assert.equal(settled.devices[0].inconclusive, 2);
  assert.equal(store.getRun(review.job.runId)?.result?.verdict, 'needs-review');
});

test('unverified recovery navigation releases the phone; an uncertain business action still holds it', t => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-navigation-'));
  const path = join(dir, 'cloud.sqlite');
  let store = new HarnessStore(path);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const device = { ...phone, platform: 'ios' as const, model: 'iPhone' };
  store.heartbeat('mac', [device]);
  store.enqueueBatch(batchSchema.parse({ ...common, platform: 'ios', cases: [
    {caseId: 'recover-library', steps: [read]}, {caseId: 'submit', steps: [{ ...navigation, purpose: undefined }]},
  ] }));
  const first = store.claim('mac')!;
  const event = { sequence: 1, kind: 'recovery' as const, message: '已记录导航意图，定位到唯一的“返回”入口。' };
  assert.ok(store.appendEvent('mac', first.job.runId, first.leaseToken, { ...event, stepId: read.id }));
  const screenshot = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+Xm/8AAAAASUVORK5CYII=';
  const original = { verdict: 'needs-review' as const, stepId: read.id, screenshot,
    message: '中断前已记录导航操作，未能核实原步骤的目标，请人工确认。' };
  const finish = () => store.complete('mac', first.job.runId, first.leaseToken, original);
  const checkReleased = () => {
    const run = store.getRun(first.job.runId)!;
    assert.equal(run.result?.verdict, 'inconclusive');
    assert.equal(run.reviewPending, undefined);
    assert.equal(store.resultScreenshot(first.job.runId), screenshot);
    assert.deepEqual(store.acknowledgedReviews('mac', [first.job.runId]), [first.job.runId]);
    assert.match(renderBatchReport(store.getBatch(common.batchId)!), /未能核实目标页面，未重复点击/);
    assert.ok(finish(), 'the original Runner receipt can be replayed');
  };
  assert.ok(finish());
  checkReleased();
  // Simulate a hold that a prior server had already written before an upgrade.
  store.close();
  const db = new DatabaseSync(path);
  db.prepare("UPDATE harness_runs SET review_state='required',result_json=? WHERE run_id=?").run(JSON.stringify(original), first.job.runId);
  db.close();
  store = new HarnessStore(path);
  checkReleased();
  const second = store.claim('mac')!;
  assert.equal(second.job.caseId, 'submit');
  assert.ok(store.appendEvent('mac', second.job.runId, second.leaseToken, { ...event, stepId: 'open' }));
  assert.ok(store.complete('mac', second.job.runId, second.leaseToken, { ...original, stepId: 'open' }));
  assert.equal(store.getRun(second.job.runId)?.reviewPending, true);
  assert.deepEqual(store.acknowledgedReviews('mac', [second.job.runId]), []);
});


test('an unreadable page receipt closes the case without a diagnostic or a review', t => {
  const store = new HarnessStore(':memory:');
  t.after(() => store.close());
  store.heartbeat('mac', [phone]);
  store.enqueueBatch(batchSchema.parse({ ...common, cases: [
    { caseId: 'empty-window', steps: [read] }, { caseId: 'next-case', steps: [read] },
  ] }));
  const assignment = store.claim('mac')!;
  const receipt = jobResultSchema.parse({ verdict: 'inconclusive', stepId: read.id, message: '只读到页面容器，无法核实预期控件。' });
  assert.ok(store.complete('mac', assignment.job.runId, assignment.leaseToken, receipt));
  assert.equal(store.getRun(assignment.job.runId)?.result?.verdict, 'inconclusive');
  assert.match(renderBatchReport(store.getBatch(common.batchId)!), /已结束 · 结果未能核实/);
  assert.equal(store.claim('mac')?.job.caseId, 'next-case');
});
