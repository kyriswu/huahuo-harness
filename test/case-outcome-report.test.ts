import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderBatchReport } from '../src/cloud/report.js';
import type { BatchRecord, RunSummary } from '../src/cloud/store.js';
import { batchCaseSchema, type JobEvent } from '../src/shared/protocol.js';

const link = { using: 'accessibility id', value: '隐私政策' };
const title = { using: 'id', value: 'document-title' };
const source = batchCaseSchema.parse({ caseId: 'privacy', steps: [
  { id: 'open', action: 'tap', target: link, after: title },
  { id: 'heading', action: 'assertText', target: title, expectedText: '隐私政策' },
  { id: 'return', action: 'tap', target: { using: 'accessibility id', value: '返回' } },
] });
function report(overrides: Partial<RunSummary>, recoveryEvents?: JobEvent[]) {
  const run: RunSummary = {
    status: 'completed', createdAt: 100, updatedAt: 400, ...overrides,
    job: { ...source, runId: 'run', platform: 'android', appId: 'example.app' },
  };
  const snapshot: BatchRecord = {
    batchId: 'batch', appId: run.job.appId, deviceId: 'a'.repeat(64), title: '协议', platform: 'android',
    status: run.reviewPending ? 'needs-review' : run.status === 'running' ? 'running' : 'completed',
    createdAt: 100, total: 1, finished: run.status === 'running' ? 0 : 1, runs: [run],
    cases: [{ case: source, run, recoveryEvents }],
  };
  return renderBatchReport(snapshot);
}

test('finished unverified navigation records the expectation, observation and missing later receipts without requesting confirmation', () => {
  const result = { verdict: 'inconclusive', stepId: 'open', message: '已打开页面，未能读取标题控件。' } as const;
  const markdown = report({ result }, [{ sequence: 1, kind: 'warning', stepId: 'open', message: '只能读到空容器。' }]);
  assert.match(markdown, /状态 · 已结束 · 结果未能核实/);
  assert.match(markdown, /本步预期 · 目标控件显示「隐私政策」/);
  assert.match(markdown, /执行说明 · 已打开页面，未能读取标题控件。/);
  assert.match(markdown, /后续步骤 · 未记录执行 · 核对文字「隐私政策」 等 2 步/);
  assert.match(markdown, /所需操作 · 当前无需操作设备。可查看本步预期和执行记录/);
  assert.doesNotMatch(markdown, /需人工复核|待核对|请核对/);
  assert.match(report({ result }, [{ sequence: 1, kind: 'recovery', stepId: 'open', message: '本轮读取未能定位步骤目标，正在检查可用的恢复方式。' }]), /请检查步骤 open 的控件定位/);
  assert.doesNotMatch(report({ result }), /后续步骤/);
  assert.doesNotMatch(report({ result }, [{ sequence: 2, kind: 'step', stepId: 'return', message: '已返回。' }]), /未记录执行/);
});

test('an outstanding safety review, an acknowledged historical result and a running handoff history have distinct report labels', () => {
  const result = { verdict: 'needs-review', stepId: 'open', message: '业务结果待核对。' } as const;
  const required = report({ result, reviewPending: true });
  assert.match(required, /状态 · 需人工复核/);
  assert.match(required, /所需操作 · 请核对本次操作的实际结果/);
  const released = report({ result, humanRequests: 1 });
  assert.match(released, /状态 · 已结束 · 结果未能核实/);
  assert.match(released, /所需操作 · 当前无需操作设备。可查看本步预期和执行记录/);
  assert.match(released, /当时记录 · 业务结果待核对。/);
  assert.doesNotMatch(released, /需人工复核|执行说明 · 业务结果待核对/);
  const active = report({ status: 'running', humanRequests: 1 });
  assert.match(active, /状态 · 进行中/);
  assert.doesNotMatch(active, /需人工复核|所需操作 ·/);
  assert.match(report({ status: 'interrupted' }), /状态 · 已中断\n/);
  assert.match(report({ status: 'interrupted', reviewPending: true }), /状态 · 已中断 · 需人工复核/);
});
