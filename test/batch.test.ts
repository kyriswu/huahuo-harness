import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { summarizeExecutions } from '../src/cloud/execution-summary.js';
import { caseReportEvidence, renderBatchReport, writeBatchReport } from '../src/cloud/report.js';
import { readChatCaseDocument, renderChatCaseDocument } from '../src/cloud/chat-case-document.js';
import { splitChatMaterials } from '../src/cloud/chat-materials.js';
import { planChatMaterials } from '../src/cloud/chat-planner.js';
import { HarnessStore, StoreConflict } from '../src/cloud/store.js';
import { assignmentSchema, batchSchema, jobSchema, maxCaseSteps, type DeviceReport } from '../src/shared/protocol.js';

const nodeId = 'runner-mac';
const selectedHash = 'a'.repeat(64);
const spareHash = 'b'.repeat(64);
const selected = {
  id: selectedHash,
  hardwareHash: selectedHash,
  connectionId: 'selected-phone',
  platform: 'android',
  model: 'Selected device',
  connection: 'connected',
  readiness: 'ready',
} satisfies DeviceReport;
const spare = { ...selected, id: spareHash, hardwareHash: spareHash, connectionId: 'spare-phone', model: 'Available alternative' };
const appId = 'com.hangzhouchuda.huahuoai';
const steps = [{ id: 'home', action: 'assertVisible', target: { using: 'accessibility id', value: '花火' } }];
const source = '打开首页。\n```markdown\n# 保留用户原文\n```\n检查标题。';

test('signed case expectations appear beside actual receipts only after the corresponding step finishes', t => {
  const store = new HarnessStore(':memory:');
  t.after(() => store.close());
  const batch = batchSchema.parse({
    batchId: 'proof', title: '硬件绑定', platform: 'android', appId, deviceId: selected.id,
    cases: [{ caseId: 'pair', businessContext: { goal: '验证配对结果', passCondition: '显示 03 号硬件', rules: [] }, steps: [
      { id: 'pair-key', action: 'handoff', prompt: '短按 03 号硬件配对键', completionDescription: '硬件信息页出现',
        target: { using: 'id', value: 'hardware-info' } },
      { id: 'verify', action: 'assertText', expectedText: '03 号硬件', target: { using: 'id', value: 'device-name' } },
    ] }],
  });
  const document = renderChatCaseDocument({ title: batch.title, platform: batch.platform, appId, cases: batch.cases }, 'fixture');
  const imported = readChatCaseDocument(document, 'fixture');
  assert.ok(imported);
  store.enqueueBatch({ ...batch, cases: imported.cases });
  store.heartbeat(nodeId, [selected]);
  const claim = assignmentSchema.parse(store.claim(nodeId, [selectedHash], [], false, true));
  const report = () => store.getBatch(batch.batchId, { includeRecoveryEvents: true })!;
  const { runId } = claim.job;
  const lease = claim.leaseToken;
  assert.ok(store.handoff(nodeId, runId, lease, 'pair-key', 'open'));
  assert.ok(store.handoff(nodeId, runId, lease, 'pair-key', 'observe'));
  assert.deepEqual(caseReportEvidence(report().cases[0]).receipts, {});
  assert.ok(store.appendEvent(nodeId, runId, lease, { sequence: 1, kind: 'step', stepId: 'pair-key', message: '已在手机核实人工步骤。' }));
  assert.ok(store.appendEvent(nodeId, runId, lease, { sequence: 2, kind: 'recovery', stepId: 'verify', message: '返回信息页。' }));
  assert.doesNotMatch(renderBatchReport(report()), /目标控件显示「03 号硬件」/);
  assert.ok(store.appendEvent(nodeId, runId, lease, { sequence: 3, kind: 'step', stepId: 'verify', message: '已核对原步骤。',
    recoveryReceipt: { round: 2, outcome: 'verified' } }));
  assert.ok(store.complete(nodeId, runId, lease, { verdict: 'passed', message: '用例通过。' }));
  const evidence = caseReportEvidence(report().cases[0]);
  assert.deepEqual(evidence.receipts[1], [
    { label: '原定人工操作', value: '短按 03 号硬件配对键' }, { label: '约定完成标志', value: '硬件信息页出现' },
    { label: '本步核验条件', value: '控件可见 · id · hardware-info' },
  ]);
  assert.equal(evidence.receipts[2], undefined);
  assert.deepEqual(evidence.receipts[3], [
    { label: '本步核验条件', value: '目标控件显示「03 号硬件」' }, { label: '视觉恢复', value: '第 2 轮后已核对原步骤' },
  ]);
  const markdown = renderBatchReport(report());
  assert.match(markdown, /测试目标 · 验证配对结果\n- 通过条件 · 显示 03 号硬件/);
  assert.match(markdown, /步骤完成 · pair-key · 已在手机核实人工步骤。\n  - 原定人工操作 · 短按 03 号硬件配对键\n  - 约定完成标志 · 硬件信息页出现\n  - 本步核验条件 · 控件可见 · id · hardware-info/);
  assert.match(markdown, /恢复 · verify · 返回信息页。\n- 步骤完成 · verify · 已核对原步骤。\n  - 本步核验条件 · 目标控件显示「03 号硬件」/);
});

test('each Android batch pins its own optional APK across assignments and the report', (t) => {
  const store = new HarnessStore(':memory:');
  t.after(() => store.close());
  store.heartbeat(nodeId, [selected]);
  const common = {
    title: '花火登录检查', deviceId: selected.id, platform: 'android', appId,
    cases: [{ caseId: 'login', steps }],
  };
  const firstId = '1'.repeat(64);
  const secondId = '2'.repeat(64);
  assert.equal(batchSchema.safeParse({ ...common, platform: 'ios', batchId: 'ios', apkId: firstId }).success, false);
  for (const [batchId, apkId] of [['first-build', firstId], ['second-build', secondId], ['installed-build', undefined]] as const) {
    const batch = batchSchema.parse({ ...common, batchId, ...(apkId ? { apkId } : {}) });
    store.enqueueBatch(batch);
    const assignment = assignmentSchema.parse(store.claim(nodeId));
    assert.equal(assignment.job.apkId, apkId);
    const snapshot = store.getBatch(batchId);
    assert.ok(snapshot);
    assert.equal(snapshot.apkId, apkId);
    assert.equal(renderBatchReport(snapshot).includes(apkId ?? '测试 APK（SHA-256）'), Boolean(apkId));
    assert.equal(store.complete(nodeId, assignment.job.runId, assignment.leaseToken, {
      verdict: 'passed', message: '通过',
    }), true);
  }
});

test('the report distinguishes human installation timeout from ordinary blocking and review', (t) => {
  let now = 1_000;
  const store = new HarnessStore(':memory:', { now: () => now, leaseMs: 500 });
  t.after(() => store.close());
  const batch = batchSchema.parse({
    batchId: 'install-status', title: '构建结果', deviceId: selected.id, platform: 'android', appId,
    cases: [
      { caseId: 'manual-install', steps }, { caseId: 'normal-block', steps }, { caseId: 'late-result', steps },
    ],
  });
  store.enqueueBatch(batch);
  store.heartbeat(nodeId, [selected]);
  const timeout = { verdict: 'blocked', preparationIssue: 'install-confirmation-timeout', message: '等待手机确认安装超时。' } as const;
  const first = assignmentSchema.parse(store.claim(nodeId));
  assert.equal(store.complete(nodeId, first.job.runId, first.leaseToken, timeout), true);
  const second = assignmentSchema.parse(store.claim(nodeId));
  assert.equal(store.complete(nodeId, second.job.runId, second.leaseToken, { verdict: 'blocked', message: '没有定位到页面。' }), true);
  const third = assignmentSchema.parse(store.claim(nodeId));
  now += 501;
  assert.equal(store.complete(nodeId, third.job.runId, third.leaseToken, timeout), true);
  const snapshot = store.getBatch(batch.batchId)!;
  assert.equal(snapshot.status, 'needs-review');
  const report = renderBatchReport(snapshot);
  assert.match(report, /## 1\. manual-install\n\n- 状态 · 安装确认超时/);
  assert.match(report, /## 2\. normal-block\n\n- 状态 · 受阻/);
  assert.match(report, /## 3\. late-result\n\n- 状态 · 受阻（中断后补传）/);
  assert.match(report, /执行说明 · 等待手机确认安装超时。/);
  assert.match(report, /执行说明 · 没有定位到页面。/);
});

test('external builds wait for device preparation and reserve the accepted phone until the result', (t) => {
  let now = 10_000;
  const store = new HarnessStore(':memory:', { now: () => now, heartbeatMs: 1000, leaseMs: 5000 });
  t.after(() => store.close());
  const build = {
    installMode: 'android_oss', expectedVersion: '0.1.0', fileHash: '5'.repeat(64),
    ossUrl: 'https://artifacts.example.com/huahuo.apk?signature=private-download-token',
  };
  const common = {
    title: '花火登录检查', deviceId: selected.id, platform: 'android', appId,
    cases: [{ caseId: 'identify', steps }],
  };
  const installed = batchSchema.parse({ ...common, batchId: 'installed-no-build' });
  const external = batchSchema.parse({
    ...common, batchId: 'phone-oss-build', versionConfig: build,
    cases: [
      { caseId: 'unmapped', beforeRunIssue: '缺少页面信息。' },
      ...common.cases,
      { caseId: 'next', steps },
    ],
  });
  assert.equal(external.versionConfig?.installMode, 'android_oss');
  assert.equal(batchSchema.safeParse({ ...external, apkId: '3'.repeat(64) }).success, false);
  assert.equal(batchSchema.safeParse({ ...external, platform: 'ios' }).success, false);
  assert.equal(batchSchema.safeParse({ ...external, versionConfig: { ...build, clearData: true } }).success, false);
  const unprepared = { ...selected, readiness: 'blocked' as const, supportsBuildInstall: true as const };
  store.enqueueBatch(external);
  store.enqueueBatch(installed);
  store.heartbeat(nodeId, [{ ...unprepared, id: 'unidentified-phone', hardwareHash: undefined, readiness: 'ready' }]);
  assert.equal(store.listDevices()[0]?.canInstallBuild, undefined);
  assert.equal(store.claim(nodeId, [selected.id], [selected.id]), null);
  store.heartbeat(nodeId, [{ ...unprepared, readiness: 'ready' }]);
  now += 2000;
  assert.equal(store.listDevices(selected.id)[0]?.status, 'offline');
  assert.equal(store.listDevices(selected.id)[0]?.canInstallBuild, undefined);
  assert.equal(store.claim(nodeId, [selected.id], [selected.id]), null);
  store.heartbeat(nodeId, [unprepared]);
  assert.equal(store.listDevices(selected.id)[0]?.canInstallBuild, undefined);
  assert.equal(store.listDevices(selected.id)[0]?.quarantined, true);
  assert.equal(store.claim(nodeId, [selected.id], [selected.id]), null);
  const request = store.requestDevicePreparation(selected.id, nodeId);
  assert.ok(request);
  assert.deepEqual(store.heartbeat(nodeId, [{ ...unprepared, readiness: 'unverified', verificationPhase: 'checking' }]), [request]);
  store.heartbeat(nodeId, [{ ...unprepared, readiness: 'ready' }], [request]);
  assert.equal(store.listDevices(selected.id)[0]?.canInstallBuild, true);
  assert.equal(store.claim(nodeId, [], [selected.id]), null, 'the runner must still consider the device ready');
  const run = assignmentSchema.parse(store.claim(nodeId, [selected.id], [selected.id]));
  assert.equal(store.batchForRun(run.job.runId), external.batchId);
  assert.equal(run.job.buildCheckOnly, undefined);
  assert.deepEqual(run.job.versionConfig, { ...build, delivery: 'phone' });
  assert.equal(store.claim(nodeId, [selected.id], [selected.id]), null);
  assert.equal(store.appendEvent(nodeId, run.job.runId, run.leaseToken, {
    sequence: 1, kind: 'preparation', message: '请在手机确认安装。',
  }), true);
  assert.equal(store.complete(nodeId, run.job.runId, run.leaseToken, { verdict: 'blocked', message: '等待安装超时。' }), true);
  const next = assignmentSchema.parse(store.claim(nodeId, [selected.id], [selected.id]));
  assert.equal(next.job.buildCheckOnly, true);
  assert.deepEqual(next.job.versionConfig, run.job.versionConfig);
  assert.equal(store.complete(nodeId, next.job.runId, next.leaseToken, { verdict: 'blocked', message: '指定构建仍未安装。' }), true);
  const report = renderBatchReport(store.getBatch(external.batchId, { includeRecoveryEvents: true })!);
  assert.match(report, /Android · 0\.1\.0 · 手机确认安装/);
  assert.match(report, /版本准备 · 请在手机确认安装/);
  assert.doesNotMatch(report, /artifacts\.example|private-download-token/);
  assert.equal(store.claim(nodeId, [], [selected.id]), null);
  assert.equal(store.batchForRun(assignmentSchema.parse(store.claim(nodeId, [selected.id])).job.runId), installed.batchId);
  now += 6000;
  store.heartbeat(nodeId, [{ ...unprepared, readiness: 'ready' }]);
  assert.equal(store.listDevices(selected.id)[0]?.canInstallBuild, undefined, 'an expired device lease still requires hardware recheck');
  store.enqueueBatch({ ...external, batchId: 'build-after-expired-lease' });
  assert.equal(store.claim(nodeId, [selected.id], [selected.id]), null);
});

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
  assert.ok(afterFirst.includes('恢复尝试 3。'), 'the report keeps earlier recovery evidence across longer runs');
  assert.ok(!afterFirst.includes('Started executing the case.'));

  const uncertain = assignmentSchema.parse(store.claim(nodeId));
  assert.equal(uncertain.deviceId, selected.id);
  assert.equal(uncertain.job.caseId, 'uncertain');
  assert.equal(store.complete(nodeId, uncertain.job.runId, uncertain.leaseToken, {
    verdict: 'needs-review', stepId: 'home', message: '提交响应丢失。',
  }), true);
  const paused = report();
  assert.ok(paused.includes('| 状态 | 需人工复核 |'));
  assert.ok(paused.includes('| 处理进度 | 3 / 4 |'));
  assert.ok(paused.includes('- 执行说明 · 提交响应丢失。'));

  store.heartbeat(nodeId, [spare, { ...selected, readiness: 'unverified', verificationPhase: 'checking' }]);
  store.heartbeat(nodeId, [spare, selected]);
  assert.equal(store.claim(nodeId), null, 'The selected device is still reserved for the paused batch');
  assert.equal(store.resolveBatch(batch.batchId), true);
  store.heartbeat(nodeId, [spare, { ...selected, readiness: 'unverified', verificationPhase: 'checking' }]);
  assert.equal(store.canRecheckDevice(nodeId, selected.id), true);
  store.heartbeat(nodeId, [spare, selected]);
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
  assert.deepEqual(final.match(/^- 状态 · .+$/gm), ['- 状态 · 失败', '- 状态 · 未映射', '- 状态 · 已结束 · 结果未能核实', '- 状态 · 通过']);
  assert.deepEqual(readdirSync(directory), [`${batch.batchId}.md`]);
  assert.equal(store.claim(nodeId)?.job.runId, 'outside-batch');

  const snapshot = store.getBatch(batch.batchId, { includeRecoveryEvents: true });
  assert.ok(snapshot);
  assert.equal(final, renderBatchReport(snapshot));
  assert.throws(() => writeBatchReport({ ...snapshot, batchId: '../outside' }, directory));
});

test('the report attributes phone transitions once to the running case and keeps its completed steps', (t) => {
  let now = 100_000;
  const store = new HarnessStore(':memory:', { now: () => now });
  t.after(() => store.close());
  const batch = batchSchema.parse({
    batchId: 'phone-history', deviceId: selected.id, title: '手机恢复', platform: 'android', appId,
    cases: [{ caseId: 'visible', steps }],
  });
  const screen = (lock: 'locked' | 'unlocked') => ({
    lock, observedAt: now, display: lock === 'locked' ? 'off' as const : 'on' as const, keepAwake: 'active' as const,
  });
  store.heartbeat(nodeId, [selected]);
  store.enqueueBatch(batch);
  const a = assignmentSchema.parse(store.claim(nodeId));
  const report = () => store.getBatch(batch.batchId, { includeRecoveryEvents: true })!;
  now++;
  store.heartbeat(nodeId, [{ ...selected, screen: screen('unlocked') }]);
  store.heartbeat(nodeId, [{ ...selected, screen: screen('unlocked') }]);
  now++;
  assert.equal(store.updateDeviceScreen(nodeId, selectedHash, selected.connectionId, screen('locked')), true);
  assert.equal(store.updateDeviceScreen(nodeId, selectedHash, selected.connectionId, { ...screen('unlocked'), observedAt: now - 1 }), false);
  store.heartbeat('different-mac', [{ ...selected, screen: screen('unlocked') }]);
  now++;
  store.heartbeat(nodeId, []);
  now++;
  store.heartbeat(nodeId, [{ ...selected, connectionId: 'new-wireless-port', screen: screen('unlocked') }]);
  assert.deepEqual(report().cases[0].phoneChanges?.map(x => x.value),
    ['connected', 'unlocked', 'locked', 'disconnected', 'connected', 'unlocked']);
  assert.ok(store.appendEvent(nodeId, a.job.runId, a.leaseToken, { sequence: 1, kind: 'step', stepId: 'home', message: '已从原步骤核对人工操作。' }));
  assert.match(renderBatchReport(report()), /步骤完成 · home · 已从原步骤核对人工操作。/);
  assert.match(renderBatchReport(report()), /手机状态 · .* · 设备连接中断/);
  assert.ok(store.complete(nodeId, a.job.runId, a.leaseToken, { verdict: 'passed', message: '完成' }));
  now++;
  store.heartbeat(nodeId, [selected]);
  assert.equal(report().cases[0].phoneChanges?.length, 6);
});

test('a legacy click receipt does not count as business success or halt the next case', (t) => {
  const store = new HarnessStore(':memory:');
  t.after(() => store.close());
  const tap = { id: 'tap', action: 'tap', target: { using: 'id', value: 'title' } };
  const batch = batchSchema.parse({
    batchId: 'business-proof', title: '业务结果', platform: 'android', appId, deviceId: selectedHash,
    cases: [{ caseId: 'unverified', steps: [tap, ...steps] }, { caseId: 'verified', steps }],
  });
  store.enqueueBatch(batch);
  store.heartbeat(nodeId, [selected]);
  const first = assignmentSchema.parse(store.claim(nodeId));
  const legacyPass = { verdict: 'passed', message: 'All steps completed.' } as const;
  assert.ok(store.complete(nodeId, first.job.runId, first.leaseToken, legacyPass));
  assert.ok(store.complete(nodeId, first.job.runId, first.leaseToken, legacyPass), 'result retry is idempotent');
  const stored = store.getRun(first.job.runId);
  assert.equal(stored?.result?.verdict, 'blocked');
  assert.equal(stored.result.stepId, tap.id);
  assert.equal(stored.reviewPending, undefined);
  const totals = summarizeExecutions(store.listRuns()).totals;
  assert.deepEqual([totals.passed, totals.failed, totals.blocked], [0, 0, 1]);
  assert.match(renderBatchReport(store.getBatch(batch.batchId)!), /执行说明 · .*业务结果未核实/);
  const second = assignmentSchema.parse(store.claim(nodeId));
  assert.equal(second.job.caseId, 'verified');
});

test('a passed case distinguishes bringing back the same process from recovery after exit', (t) => {
  const store = new HarnessStore(':memory:');
  t.after(() => store.close());
  const batch = batchSchema.parse({
    batchId: 'process-history', title: '前台恢复', platform: 'android', appId, deviceId: selectedHash,
    cases: [{ caseId: 'home', steps }, { caseId: 'stopped', steps }, { caseId: 'unknown', steps }],
  });
  store.enqueueBatch(batch);
  store.heartbeat(nodeId, [selected]);
  for (const event of [
    { kind: 'recovery', appProcess: 'same', message: 'Android 应用切后台，原进程仍在。' },
    { kind: 'warning', appProcess: 'restarted', message: '设备以新进程恢复了花火。' },
    { kind: 'warning', appProcess: 'unknown', message: 'Android 应用进程状态未知。' },
  ] as const) {
    const run = assignmentSchema.parse(store.claim(nodeId));
    assert.ok(store.appendEvent(nodeId, run.job.runId, run.leaseToken, { sequence: 1, stepId: 'home', ...event }));
    assert.ok(store.complete(nodeId, run.job.runId, run.leaseToken, { verdict: 'passed', message: '首页标题可见。' }));
  }
  const report = renderBatchReport(store.getBatch(batch.batchId, { includeRecoveryEvents: true })!);
  assert.deepEqual(report.match(/^- 状态 · .+$/gm), [
    '- 状态 · 通过', '- 状态 · 通过（应用进程重启后恢复）', '- 状态 · 通过',
  ]);
  assert.match(report, /恢复 · home · Android 应用切后台/);
  assert.match(report, /提示 · home · Android 应用进程状态未知/);
});

test('the report distinguishes a fully verified late result from an interrupted case', t => {
  let now = 1_000_000;
  const store = new HarnessStore(':memory:', {now: () => now});
  t.after(() => store.close());
  const submission = batchSchema.parse({batchId: 'late-report', title:'首页检查', platform:'android', appId,
    deviceId:selectedHash, cases:[{caseId:'inspect', steps}, {caseId:'second', steps}]});
  store.enqueueBatch(submission);
  store.heartbeat(nodeId, [selected]);
  const {job, leaseToken} = assignmentSchema.parse(store.claim(nodeId));
  assert.ok(store.appendEvent(nodeId, job.runId, leaseToken, {kind:'step', sequence:1, stepId:'home', message:'找到标题'}));
  now += 31_000;
  assert.ok(store.complete(nodeId, job.runId, leaseToken, {verdict:'passed', message:'首页检查通过'}));
  const report = renderBatchReport(store.getBatch(submission.batchId, {includeRecoveryEvents:true})!);
  assert.match(report, /状态 · 通过/);
  assert.match(report, /执行耗时 · 计时不完整/);
  assert.match(report, /连接中断后收到最终结果，已核对本次用例全部步骤/);
});

test('500 ordered step receipts survive case import and are offered only to a compatible Runner', async t => {
  const store = new HarnessStore(':memory:');
  t.after(() => store.close());
  const material = ['# 真机测试', '## HH-APP-001 · 依序核对', '步骤：',
    ...Array.from({ length: maxCaseSteps }, (_, index) => `${index + 1}. 检查「测试检查点 ${index + 1}」可见。`),
  ].join('\n');
  const request = { text: '执行附件用例', platform: 'android' as const, appId,
    files: [{ name: '验收.md', status: 'read' as const, text: material }] };
  const plan = await planChatMaterials(request, false, 'focused', splitChatMaterials(request.text, request.files, false));
  assert.equal(plan.kind, 'run');
  assert.equal(plan.cases?.length, 1);
  const steps = plan.cases![0].steps;
  assert.equal(steps.length, maxCaseSteps);
  const input = { batchId: 'long-case', title: '长用例', platform: 'android', appId, deviceId: selected.id, cases: plan.cases };
  const batch = batchSchema.parse(input);
  assert.equal(batchSchema.safeParse({ ...input, cases: [{ caseId: 'flow', steps: [...steps,
    { ...steps[0], id: 'extra' },
  ] }] }).success, false);
  const document = renderChatCaseDocument({ title: batch.title, platform: batch.platform, appId, cases: batch.cases }, 'fixture');
  const imported = readChatCaseDocument(document, 'fixture');
  assert.equal(imported?.cases[0].steps.length, maxCaseSteps);
  store.enqueueBatch({ ...batch, cases: imported!.cases });
  store.heartbeat(nodeId, [selected]);
  const claimRequests = { [selectedHash]: 'ab1a841d-dc6b-45a8-b0d6-9124514726d8' };
  const claim = (supportsLongCases: boolean) => store.claim(nodeId, [selectedHash], [],
    false, false, undefined, false, false, false, claimRequests, false, false, false, supportsLongCases);
  assert.equal(claim(false), null);
  const offer = assignmentSchema.parse(claim(true));
  assert.equal(claim(false), null);
  assert.equal(claim(true)?.leaseToken, offer.leaseToken);
  const { runId } = offer.job;
  const grant = store.acceptClaim(nodeId, runId, selectedHash, selected.connectionId, offer.leaseToken);
  assert.ok(grant && typeof grant === 'object');
  for (const [index, { id }] of steps.entries()) {
    assert.equal(store.isCurrentStep(offer.job, id), true, `checkpoint at step ${index + 1}`);
    assert.ok(store.appendEvent(nodeId, runId, grant.leaseToken,
      { sequence: index + 1, kind: 'step', stepId: id, message: `Checked ${id}` }));
  }
  assert.ok(store.complete(nodeId, runId, grant.leaseToken, { verdict: 'passed', message: '用例通过。' }));
  const report = renderBatchReport(store.getBatch(input.batchId, { includeRecoveryEvents: true })!);
  assert.match(report, new RegExp(`Checked ${steps.at(-1)!.id}`));
});
