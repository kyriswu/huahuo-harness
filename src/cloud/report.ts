import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { idSchema, type JobResult } from '../shared/protocol.js';
import type { BatchRecord } from './store.js';

const batchLabels: Record<BatchRecord['status'], string> = {
  queued: '待执行',
  running: '进行中',
  completed: '已完成',
  'needs-review': '待核对',
};

const verdictLabels: Record<JobResult['verdict'], string> = {
  passed: '通过',
  failed: '失败',
  blocked: '受阻',
  'needs-review': '待核对',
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
  if (run.status === 'interrupted') {
    return run.result ? `${verdictLabels[run.result.verdict]}（中断后补传）` : '已中断，待核对';
  }
  if (run.result) return verdictLabels[run.result.verdict];
  return run.status === 'running' ? '进行中' : '待执行';
}

export function renderBatchReport(batch: BatchRecord): string {
  const lines = [
    `# ${inline(batch.title)}`,
    '',
    '| 项目 | 详情 |',
    '| --- | --- |',
    `| 批次 | ${inline(batch.batchId)} |`,
    `| 设备 | ${inline(batch.deviceId)} · ${batch.platform === 'ios' ? 'iOS' : 'Android'} |`,
    `| 创建时间 | ${dateFormat.format(batch.createdAt)}（北京时间） |`,
    `| 状态 | ${batchLabels[batch.status]} |`,
    `| 处理进度 | ${batch.finished} / ${batch.total} |`,
    '',
  ];

  for (const [index, entry] of batch.cases.entries()) {
    const { case: source, run, recoveryEvents } = entry;
    lines.push(`## ${index + 1}. ${inline(source.title ?? source.caseId)}`, '', `- 状态 · ${caseStatus(entry)}`);
    lines.push(`- 用例 · ${inline(source.caseId)}（用例版本 ${inline(source.caseVersion)}，策略版本 ${inline(source.policyVersion)}）`);
    if (source.beforeRunIssue) lines.push(`- 未映射原因 · ${inline(source.beforeRunIssue)}`);
    if (run) {
      lines.push(`- 运行编号 · ${inline(run.job.runId)}`);
      if (run.interruptionReason) {
        const reason = run.interruptionReason === 'lease-expired' ? '设备租约到期' : '设备失联';
        lines.push(`- 中断原因 · ${reason}`);
      }
      if (run.result?.stepId) lines.push(`- 对应步骤 · ${inline(run.result.stepId)}`);
      if (run.result?.message) lines.push(`- 执行说明 · ${inline(run.result.message)}`);
    }
    for (const { kind, stepId, message } of recoveryEvents ?? []) {
      const label = kind === 'recovery' ? '恢复' : '提示';
      const step = stepId ? `${inline(stepId)} · ` : '';
      lines.push(`- ${label} · ${step}${inline(message)}`);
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
