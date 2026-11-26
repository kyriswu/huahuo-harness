import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { renderBatchReport, writeBatchReport } from '../src/cloud/report.js';
import { HarnessStore, StoreConflict } from '../src/cloud/store.js';
import { assignmentSchema, batchSchema, jobSchema, type DeviceReport } from '../src/shared/protocol.js';

const nodeId = 'runner-mac';
const selected = {
  id: 'selected-phone',
  platform: 'android',
  model: 'Selected device',
  connection: 'connected',
  readiness: 'ready',
} satisfies DeviceReport;
const spare = { ...selected, id: 'spare-phone', model: 'Available alternative' };
const appId = 'com.hangzhouchuda.huahuoai';
const steps = [{ id: 'home', action: 'assertVisible', target: { using: 'accessibility id', value: '花火' } }];
const source = '打开首页。\n```markdown\n# 保留用户原文\n```\n检查标题。';

test('a selected device runs the ordered batch, pauses for review and writes one cumulative report', (t) => {
  const store = new HarnessStore(':memory:');
  t.after(() => store.close());
  const directory = mkdtempSync(join(tmpdir(), 'huahuo-batch-report-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const batch = batchSchema.parse({
    batchId: 'daily-run', title: '花火回归 | <首页>', deviceId: selected.id, platform: selected.platform, appId,
    cases: [
      { caseId: 'first', title: '第一条', sourceText: source, steps },
      { caseId: 'unmapped', title: '第二条 | 手工', beforeRunIssue: '缺少 [入口] 的定位信息', sourceText: '进入未知入口。' },
      { caseId: 'uncertain', title: '第三条', steps },
      { caseId: 'last', title: '第四条', steps },
    ],
  });
  const path = join(directory, `${batch.batchId}.md`);
  function report() {
    const snapshot = store.getBatch(batch.batchId, { includeRecoveryEvents: true });
    assert.ok(snapshot);
    writeBatchReport(snapshot, directory);
    return readFileSync(path, 'utf8');
  }

  store.heartbeat(nodeId, [spare, { ...selected, readiness: 'unverified' }]);
  store.enqueueBatch(batch);
  store.enqueueBatch(batch);
  assert.throws(() => store.enqueueBatch({ ...batch, title: '不同批次内容' }), StoreConflict);
  assert.equal(store.listBatches().length, 1);
  assert.equal(store.claim(nodeId), null);
  const initial = report();
  assert.ok(initial.includes('# 花火回归 \\| &lt;首页&gt;'));
  assert.ok(initial.includes('| 状态 | 待执行 |'));
  assert.ok(initial.includes('| 处理进度 | 1 / 4 |'));
  assert.ok(initial.includes('- 未映射原因 · 缺少 \\[入口\\] 的定位信息'));
  assert.ok(initial.includes(`\`\`\`\`text\n${source}\n\`\`\`\``));
  assert.equal(store.getBatch(batch.batchId)?.cases[1].run, null);

  store.heartbeat(nodeId, [spare, selected]);
  const first = assignmentSchema.parse(store.claim(nodeId));
  assert.equal(first.deviceId, selected.id);
  assert.equal(first.job.caseId, 'first');
  assert.equal(store.batchForRun(first.job.runId), batch.batchId);
  assert.equal(store.claim(nodeId), null);
  assert.equal(store.appendEvent(nodeId, first.job.runId, first.leaseToken, {
    sequence: 1, kind: 'started', message: 'Started executing the case.',
  }), true);
  for (let sequence = 2; sequence <= 14; sequence++) {
    assert.equal(store.appendEvent(nodeId, first.job.runId, first.leaseToken, {
      sequence, kind: 'recovery', stepId: 'home', message: `恢复尝试 ${sequence}。`,
    }), true);
  }
  assert.equal(store.appendEvent(nodeId, first.job.runId, first.leaseToken, {
    sequence: 15, kind: 'warning', stepId: 'home', message: '视觉判断：遇到 <活动提示>。',
  }), true);
  assert.deepEqual(store.getRecentBatchEvents(batch.batchId).map(({ position, event }) => [position, event.sequence]),
    Array.from({ length: 12 }, (_, index) => [0, index + 4]));

  store.enqueue(jobSchema.parse({
    runId: 'outside-batch', caseId: 'outside', caseVersion: 'v1', policyVersion: 'v1', deviceId: selected.id,
    appId, platform: selected.platform, recovery: {}, steps,
  }));
  assert.equal(store.complete(nodeId, first.job.runId, first.leaseToken, {
    verdict: 'failed', stepId: 'home', message: '首页标题不匹配。',
  }), true);
  const afterFirst = report();
  assert.ok(afterFirst.includes('| 处理进度 | 2 / 4 |'));
  assert.ok(afterFirst.includes('- 状态 · 失败'));
  assert.ok(afterFirst.includes('- 执行说明 · 首页标题不匹配。'));
  assert.ok(afterFirst.includes('- 恢复 · home · 恢复尝试 14。'));
  assert.ok(afterFirst.includes('- 提示 · home · 视觉判断：遇到 &lt;活动提示&gt;。'));
  assert.ok(!afterFirst.includes('恢复尝试 3。'));
  assert.ok(!afterFirst.includes('Started executing the case.'));

  const uncertain = assignmentSchema.parse(store.claim(nodeId));
  assert.equal(uncertain.deviceId, selected.id);
  assert.equal(uncertain.job.caseId, 'uncertain');
  assert.equal(store.complete(nodeId, uncertain.job.runId, uncertain.leaseToken, {
    verdict: 'needs-review', stepId: 'home', message: '提交响应丢失。',
  }), true);
  const paused = report();
  assert.ok(paused.includes('| 状态 | 待核对 |'));
  assert.ok(paused.includes('| 处理进度 | 3 / 4 |'));
  assert.ok(paused.includes('- 执行说明 · 提交响应丢失。'));

  store.heartbeat(nodeId, [spare, { ...selected, readiness: 'unverified' }]);
  store.heartbeat(nodeId, [spare, selected]);
  assert.equal(store.claim(nodeId), null, 'The selected device is still reserved for the paused batch');
  assert.equal(store.resolveBatch(batch.batchId), true);
  const last = assignmentSchema.parse(store.claim(nodeId));
  assert.equal(last.deviceId, selected.id);
  assert.equal(last.job.caseId, 'last');
  assert.equal(store.appendEvent(nodeId, last.job.runId, last.leaseToken, {
    sequence: 1, kind: 'step', stepId: 'home', message: 'Step completed.',
  }), true);
  assert.deepEqual(store.getRecentBatchEvents(batch.batchId).map(({ position, event }) => [position, event.sequence]),
    [...Array.from({ length: 11 }, (_, index) => [0, index + 5]), [3, 1]]);
  assert.equal(store.complete(nodeId, last.job.runId, last.leaseToken, { verdict: 'passed', message: '首页标题可见。' }), true);

  const final = report();
  assert.ok(final.includes('| 状态 | 已完成 |'));
  assert.ok(final.includes('| 处理进度 | 4 / 4 |'));
  assert.deepEqual(final.match(/^## .+$/gm), ['## 1. 第一条', '## 2. 第二条 \\| 手工', '## 3. 第三条', '## 4. 第四条']);
  assert.deepEqual(final.match(/^- 状态 · .+$/gm), ['- 状态 · 失败', '- 状态 · 未映射', '- 状态 · 待核对', '- 状态 · 通过']);
  assert.deepEqual(readdirSync(directory), [`${batch.batchId}.md`]);
  assert.equal(store.claim(nodeId)?.job.runId, 'outside-batch');

  const snapshot = store.getBatch(batch.batchId, { includeRecoveryEvents: true });
  assert.ok(snapshot);
  assert.equal(final, renderBatchReport(snapshot));
  assert.throws(() => writeBatchReport({ ...snapshot, batchId: '../outside' }, directory));
});
