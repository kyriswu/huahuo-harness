import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { idSchema, type JobResult, type JobStep } from '../shared/protocol.js';
import type { BatchRecord, RunSummary } from './store.js';
import { locatorDisplayText } from './chat-case-document.js';
import { executionDurationMs, formatExecutionDuration, recordedHumanWaitMs, summarizeExecutions } from './execution-summary.js';
import { diagnosticSignals, diagnosticStages } from './diagnostic-labels.js';
import { diagnoseExecution } from './failure-diagnosis.js';

const batchLabels: Record<BatchRecord['status'], string> = {
  queued: '待执行',
  running: '进行中',
  completed: '已完成',
  'needs-review': '需人工复核',
};

const verdictLabels: Record<JobResult['verdict'], string> = {
  passed: '通过',
  failed: '失败',
  blocked: '受阻',
  inconclusive: '已结束 · 结果未能核实',
  'needs-review': '需人工复核',
};

const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  dateStyle: 'short',
  timeStyle: 'medium',
  hourCycle: 'h23',
});

function inline(value: string): string {
  return value.replace(/\r\n?|\n/g, ' ')
    .replace(/[&<>]/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[character]!)
    .replace(/[\\`*_[\]{}|#!~]/g, '\\$&');
}

function sourceBlock(source: string): string {
  let length = 3;
  for (const match of source.matchAll(/`+/g)) length = Math.max(length, match[0].length + 1);
  const fence = '`'.repeat(length);
  const normalized = source.replace(/\r\n?/g, '\n');
  return `${fence}text\n${normalized}${normalized.endsWith('\n') ? '' : '\n'}${fence}`;
}

function caseStatus(entry: BatchRecord['cases'][number]): string {
  const { case: source, run } = entry;
  if (!run) return source.beforeRunIssue ? '未映射' : '待执行';
  const { result } = run;
  const recoveredAfterExit = result?.verdict === 'passed' && entry.recoveryEvents?.some(
    event => event.appProcess === 'restarted',
  );
  let verdict = result && verdictLabels[result.verdict];
  if (result?.verdict === 'needs-review' && !run.reviewPending) verdict = verdictLabels.inconclusive;
  if (result?.verdict === 'blocked' && result.preparationIssue === 'install-confirmation-timeout' && !run.reviewPending) verdict = '安装确认超时';
  if (result?.verdict === 'blocked' && result.preparationIssue === 'install-cancelled' && !run.reviewPending) verdict = '安装已取消';
  if (recoveredAfterExit) verdict = '通过（应用进程重启后恢复）';
  if (run.status === 'interrupted') {
    if (run.interruptionReason === 'build-preparation-interrupted' && !run.reviewPending) return '安装准备中断';
    return verdict ? `${verdict}（中断后补传）` : run.reviewPending ? '已中断 · 需人工复核' : '已中断';
  }
  if (verdict) return verdict;
  return run.status === 'running' ? '进行中' : '待执行';
}

function stepExpectation(step: JobStep, next?: JobStep, readable = false): string | undefined {
  if (step.action === 'branch') return '按当前页面选择一条路径';
  const target = step.action === 'tap' || step.action === 'typeText' ? step.after : step.target;
  if (!target) return;
  let expected = 'expectedText' in step ? step.expectedText : undefined;
  if (step.action === 'tap' && next?.action === 'assertText' &&
      next.target.using === target.using && next.target.value === target.value) expected = next.expectedText;
  if (expected) return '目标控件显示「' + expected + '」';
  const label = readable && locatorDisplayText(target);
  return label ? '出现「' + label + '」' : '控件可见 · ' + target.using + ' · ' + target.value;
}

export function runTimingFields(run: RunSummary) {
  const ms = executionDurationMs(run);
  const elapsed = ms !== undefined ? formatExecutionDuration(ms)
    : run.status === 'queued' ? '尚未开始' : run.status === 'running' ? '进行中' : '计时不完整';
  const wait = recordedHumanWaitMs(run);
  const waiting = run.status === 'running' && run.humanRequests ? '结束后结算'
    : wait !== undefined ? formatExecutionDuration(wait) : '计时不完整';
  return [{ label: '执行耗时', value: elapsed }, { label: '等待人工', value: waiting },
    { label: '请求人工确认', value: (run.humanRequests ?? 0) + ' 次' }];
}

export function batchTimingFields(batch: BatchRecord) {
  const { totals } = summarizeExecutions(batch.runs);
  const fields: { label: string; value: string }[] = [];
  if (totals.averageMs !== null) {
    fields.push({ label: '累计执行耗时', value: formatExecutionDuration(totals.executionMs) + '（已计时 ' + totals.timedRuns + ' 条，已扣除等待人工）' },
      { label: '平均每条用例', value: formatExecutionDuration(totals.averageMs) },
      { label: '已计时用例等待人工', value: formatExecutionDuration(totals.humanWaitMs) });
  }
  for (const [label, peak, format] of [
    ['耗时最长', totals.longestRun, formatExecutionDuration],
    ['人工确认最多', totals.mostHumanRequests, (n: number) => n + ' 次'],
  ] as const) {
    if (!peak) continue;
    const name = batch.cases.find(entry => entry.run?.job.runId === peak.runId)?.case.title || peak.caseId;
    fields.push({ label, value: name + ' · ' + format(peak.value) + (peak.ties > 1 ? '（并列 ' + peak.ties + ' 条）' : '') });
  }
  return fields;
}

// Keep the approved expectation separate from what the Runner actually observed.
// A warning, a human reply or a recovered connection is not a completed step.
export function caseReportEvidence(entry: BatchRecord['cases'][number]) {
  const { run, recoveryEvents } = entry;
  const lastConnection = entry.phoneChanges?.reduce<'connected' | 'disconnected' | undefined>(
    (last, { value }) => value === 'connected' || value === 'disconnected' ? value : last, undefined);
  const { advice: diagnosis } = diagnoseExecution(run, recoveryEvents, lastConnection);
  const { businessContext: context, steps } = entry.case;
  const fields = context ? [{ label: '测试目标', value: context.goal }, { label: '通过条件', value: context.passCondition }] : [];
  const scope = run?.result?.screenshotScope ?? (run?.result?.screenshot ? 'viewport' : undefined);
  if (scope) fields.push({ label: '现场截图', value: scope === 'document' && entry.case.publicDocumentScreenshot
    ? '公开文档正文 · 从「' + entry.case.publicDocumentScreenshot.startText + '」到「' + entry.case.publicDocumentScreenshot.endText + '」。'
    : entry.case.publicDocumentScreenshot ? '当前可见区域，未取得完整正文。' : '当前可见区域。' });
  else if (entry.waitActivity?.some(wait => wait.hasReviewScreenshot)) fields.push({ label: '现场截图', value: '可在对应步骤的人工接手记录中查看复核截图。' });
  else if (run?.result && (entry.case.publicDocumentScreenshot || run.result.verdict === 'inconclusive')) fields.push({ label: '现场截图', value: '本次未保存截图。' });
  if (run?.result?.verdict === 'inconclusive' || run?.result?.verdict === 'needs-review') {
    const index = steps.findIndex(step => step.id === run.result?.stepId);
    const step = steps[index];
    if (step) {
      const description = (step.action === 'handoff' && step.completionDescription) || stepExpectation(step, steps[index + 1], true);
      if (description) fields.push({ label: '本步预期', value: description });
      const subsequent = steps.slice(index + 1);
      if (step.action === 'branch' && recoveryEvents && !recoveryEvents.some(event => event.stepId === step.id && event.branchPath)) {
        fields.push({ label: '后续步骤', value: '路径尚未确定，两条路径及汇合后的步骤均未执行。' });
      } else if (subsequent.length && recoveryEvents && !recoveryEvents.some(event =>
        subsequent.some(later => later.id === event.stepId))) {
        const first = subsequent[0];
        const name = first.action === 'assertText' ? first.expectedText : locatorDisplayText(first.target);
        const action = { branch:'选择路径', tap: '点按', typeText: '输入文字', wait: '等待', handoff: '人工操作', assertVisible: '检查', assertText: '核对文字' }[first.action];
        const next = name ? action + '「' + name + '」' : first.id;
        fields.push({ label: '后续步骤', value: '未记录执行 · ' + next + (subsequent.length > 1 ? ' 等 ' + subsequent.length + ' 步' : '') });
      }
    }
    let next = '当前无需操作设备。可查看本步预期和执行记录，复核未确认的结果。';
    if (run.reviewPending) {
      next = '请核对本次操作的实际结果，确认设备可以继续接单。';
    } else if (step && recoveryEvents?.some(event => event.stepId === step.id && event.kind === 'recovery' && event.message.includes('未能定位步骤目标'))) {
      next = `当前无需操作设备。请检查步骤 ${step.id} 的控件定位。`;
    }
    fields.push({ label: '所需操作', value: next });
  }
  for (const wait of entry.waitActivity ?? []) {
    const counts = [wait.rechecks && `请求复查 ${wait.rechecks} 次`, wait.reminders && `后台提醒 ${wait.reminders} 次`].filter(Boolean);
    if (counts.length) fields.push({ label: '等待记录', value: [wait.stepId, ...counts].join(' · ') });
  }
  const receipts: Record<number, Array<{ label: string; value: string }>> = {};
  const interrupted = new Set<string>();
  let unverifiedAction = false;
  for (const event of entry.recoveryEvents ?? []) {
    if (!event.stepId) continue;
    if (event.kind === 'warning' || event.kind === 'recovery') interrupted.add(event.stepId);
    if (event.kind !== 'step') continue;
    const index = entry.case.steps.findIndex(s => s.id === event.stepId);
    const step = entry.case.steps[index];
    if (!step || event.completionSource === 'branch-not-taken') continue;
    const laterAssertion = unverifiedAction && (step.action === 'assertText' || step.action === 'assertVisible');
    if (step.action !== 'branch' && step.action !== 'handoff' && !(step.action === 'tap' && step.externalCompletion) &&
        !laterAssertion && !interrupted.has(step.id) && !event.recoveryReceipt) continue;
    const expectation = stepExpectation(step, entry.case.steps[index + 1]);
    const details = [];
    if (step.action === 'branch' && event.branchPath) {
      const loc = event.branchPath === 'first' ? step.target : step.alternative;
      details.push({ label:'选路依据', value:'页面显示「' + (locatorDisplayText(loc) || loc.value) + '」' });
    }
    if (step.action === 'handoff') {
      details.push({ label: '原定人工操作', value: step.prompt });
      if (event.completionSource === 'operator-skipped' || event.completionSource === 'operator-confirmed') {
        if (step.verifyAction) unverifiedAction = true;
        details.push({label:'处理方式', value:event.completionSource === 'operator-skipped' ? '测试员跳过了本步，未核实。' : '测试员确认本步完成，Runner 未独立核实。'});
      } else if (step.verifyAction) {
        const observed = event.completionSource === 'observed-transition';
        if (!observed) unverifiedAction = true;
        details.push({ label: '本次操作', value: observed ? '已核实用例约定的起点和完成状态。' : '仅核实了完成状态，本次操作经过未能核实。' });
        const origin = entry.case.steps[index - 1];
        if (observed && (origin?.action === 'assertText' || origin?.action === 'assertVisible')) {
          const before = stepExpectation(origin, undefined, true);
          const after = stepExpectation(step, undefined, true);
          details.push({ label: '手机上的变化', value: `交接前已核实${before}，接回后已核实${after}。` });
        }
      }
      if (step.completionDescription) details.push({ label: '约定完成标志', value: step.completionDescription });
    }
    if (step.action === 'tap' && step.externalCompletion) {
      details.push({ label: '完成方式', value: event.completionSource === 'observed-state' ? '手机已具备约定结果，Runner 只读核实后继续。' : '按原定点击步骤执行并核验。' });
    }
    if (event.completionSource === 'operator-confirmed' && step.action === 'tap' && step.manualVerification) {
      details.push({ label: '人工核对', value: step.manualVerification });
    }
    if (expectation) details.push({ label: '本步核验条件', value: expectation });
    if (event.recoveryReceipt) details.push({ label: '视觉恢复', value: '第 ' + event.recoveryReceipt.round + ' 轮后已核对原步骤' });
    if (details.length) receipts[event.sequence] = details;
  }
  return { fields, receipts, diagnosis };
}

export function renderBatchReport(batch: BatchRecord): string {
  const build = batch.versionConfig;
  const buildLabel = build?.installMode === 'ios_testflight'
    ? `TestFlight · ${inline(build.expectedVersion)}（${inline(build.expectedBuild)}）`
    : build && `Android · ${inline(build.expectedVersion)} · ${build.delivery === 'phone' ? '手机确认安装' : 'Runner 安装'}`;
  const lines = [
    `# ${inline(batch.title)}`,
    '',
    '| 项目 | 详情 |',
    '| --- | --- |',
    `| 批次 | ${inline(batch.batchId)} |`,
    ...(batch.parentBatchId ? [`| 回归自批次 | ${inline(batch.parentBatchId)} |`] : []),
    `| 设备 | ${inline(batch.deviceId)} · ${batch.platform === 'ios' ? 'iOS' : 'Android'} |`,
    ...(batch.hostedBuild ? [`| 版本库构建 | ${batch.androidBuild === 'latest' ? '下发时的最新版' : '指定版本'} · ${inline(batch.hostedBuild.versionName)}（${batch.hostedBuild.versionCode}） |`] : []),
    ...(batch.apkId ? [`| 测试 APK（SHA-256） | \`${batch.apkId}\` |`] : []),
    ...(!build && !batch.apkId && batch.platform === 'android' ? ['| 测试版本 | 手机当前版本 |'] : []),
    ...(buildLabel ? [`| 指定构建 | ${buildLabel} |`] : []),
    ...(build?.installMode === 'android_oss' ? [`| 测试 APK（SHA-256） | \`${build.fileHash}\` |`] : []),
    `| 创建时间 | ${dateFormat.format(batch.createdAt)}（北京时间） |`,
    `| 状态 | ${batchLabels[batch.status]} |`,
    `| 处理进度 | ${batch.finished} / ${batch.total} |`,
    ...batchTimingFields(batch).map(field => `| ${field.label} | ${inline(field.value)} |`),
    '',
  ];

  for (const [index, entry] of batch.cases.entries()) {
    const { case: source, run, recoveryEvents } = entry;
    const evidence = caseReportEvidence(entry);
    lines.push(`## ${index + 1}. ${inline(source.title ?? source.caseId)}`, '', `- 状态 · ${caseStatus(entry)}`);
    lines.push(`- 用例 · ${inline(source.caseId)}（用例版本 ${inline(source.caseVersion)}，策略版本 ${inline(source.policyVersion)}）`);
    if (evidence.diagnosis) {
      lines.push(`- 故障诊断 · ${inline(evidence.diagnosis.title)}`, `- 处理方法 · ${inline(evidence.diagnosis.next)}`);
    }
    for (const { label, value } of evidence.fields) lines.push(`- ${label} · ${inline(value)}`);
    if (source.beforeRunIssue) lines.push(`- 未映射原因 · ${inline(source.beforeRunIssue)}`);
    if (run) {
      lines.push(`- 运行编号 · ${inline(run.job.runId)}`);
      for (const field of runTimingFields(run)) lines.push(`- ${field.label} · ${field.value}`);
      if (run.status === 'completed' && run.interruptionReason === 'lease-expired') {
        lines.push('- 结果补传 · 连接中断后收到最终结果，已核对本次用例全部步骤。');
      } else if (run.interruptionReason) {
        const reason = run.interruptionReason === 'build-preparation-interrupted'
          ? '安装准备期间设备租约到期'
          : run.interruptionReason === 'lease-expired' ? '设备租约到期' : '设备失联';
        lines.push(`- 中断原因 · ${reason}`);
      }
      if (run.result?.stepId) lines.push(`- 对应步骤 · ${inline(run.result.stepId)}`);
      if (run.result?.message) {
        const label = evidence.diagnosis || (run.result.verdict === 'needs-review' && !run.reviewPending) ? '当时记录' : '执行说明';
        lines.push(`- ${label} · ${inline(run.result.message)}`);
      }
    }
    for (const { at, value } of entry.phoneChanges ?? []) {
      const status = { locked: '手机已锁屏', unlocked: '手机已解锁', connected: '设备连接可用', disconnected: '设备连接中断' }[value];
      lines.push(`- 手机状态 · ${dateFormat.format(at)} · ${status}`);
    }
    for (const { sequence, kind, stepId, message, diagnostic, completionSource } of recoveryEvents ?? []) {
      if (kind === 'started') continue;
      const label = completionSource === 'branch-not-taken' ? '本次未走' : completionSource === 'operator-skipped' ? '步骤跳过' : kind === 'recovery' ? '恢复' : kind === 'preparation' ? '版本准备' : kind === 'step' ? '步骤完成' : '提示';
      const step = stepId ? `${inline(stepId)} · ` : '';
      lines.push(`- ${label} · ${step}${inline(message)}`);
      for (const field of evidence.receipts[sequence] ?? []) lines.push(`  - ${field.label} · ${inline(field.value)}`);
      if (diagnostic) {
        lines.push(`  - 执行器诊断 · ${dateFormat.format(diagnostic.observedAt)} · ${diagnosticStages[diagnostic.stage]} · ${inline(diagnostic.component)} / ${inline(diagnostic.code)}`);
        if (diagnostic.signals?.length) lines.push(`  - 观测记录 · ${diagnostic.signals.map(signal => diagnosticSignals[signal]).join('、')}`);
        for (const moment of diagnostic.timeline ?? []) lines.push(`  - 连接时间线 · ${dateFormat.format(moment.at)} · ${diagnosticSignals[moment.signal]}`);
        if (diagnostic.nativeErrors?.length) lines.push(`  - 系统错误码 · ${diagnostic.nativeErrors.map(inline).join('、')}`);
        if (diagnostic.evidenceId) lines.push(`  - 执行 Mac 上的取证编号 · ${inline(diagnostic.evidenceId)}`);
      }
    }
    lines.push('');
    if (source.sourceText) {
      lines.push('**原始用例**', '', sourceBlock(source.sourceText), '');
    }
  }

  return lines.join('\n');
}

export function writeBatchReport(batch: BatchRecord, directory: string): void {
  const batchId = idSchema.parse(batch.batchId);
  const report = renderBatchReport(batch);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const target = join(directory, `${batchId}.md`);
  const temporary = join(directory, `.${batchId}.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, report, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    renameSync(temporary, target);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}
