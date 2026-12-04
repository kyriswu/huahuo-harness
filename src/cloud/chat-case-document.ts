import { permissionDescription, pickerDescription } from './case-system-surface.js';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { allowsLiveNavigation, branchArm, appIdSchema, batchCaseSchema, handoffWaitMs, idSchema, platformSchema, stateOnlyIssue, type JobStep, type Locator } from '../shared/protocol.js';

export const maxChatCaseDocumentChars = 360_000;
const documentSchema = z.strictObject({
  title: z.string().trim().min(1).max(160),
  platform: platformSchema,
  appId: appIdSchema,
  cases: z.array(batchCaseSchema).min(1).max(60).refine(
    (cases) => new Set(cases.map(({ caseId }) => caseId)).size === cases.length,
    { message: 'Case IDs must be unique' },
  ),
}).superRefine((document, context) => {
  document.cases.forEach((entry, index) => {
    const issue = stateOnlyIssue(entry.steps, document.platform, document.appId);
    if (issue) context.addIssue({ code: 'custom', path: ['cases', index, 'steps'], message: issue });
  });
});
const noteLines = z.array(z.string().trim().min(1).max(600)).max(20);
export const coverageLabels = {
  main: '主流程与分支', exception: '异常与乱序操作', boundary: '边界与极端输入',
  recovery: '中断与恢复', performance: '性能与稳定性', journey: '完整用户旅程',
} as const;
export const caseNoteSchema = z.strictObject({
  coverage: z.array(z.enum(['main', 'exception', 'boundary', 'recovery', 'performance', 'journey'])).max(6),
  priority: z.enum(['P0', 'P1', 'P2']),
  readiness: z.enum(['needs-info', 'needs-tool', 'manual', 'planned']).nullable(),
  source: z.string().max(300).nullable(),
  preconditions: noteLines,
  data: noteLines,
  steps: z.array(z.strictObject({
    action: z.string().min(1).max(600),
    target: z.string().max(600),
    expected: z.string().max(600),
  })).max(30),
});
const notesSchema = z.record(idSchema, caseNoteSchema).refine((notes) => Object.keys(notes).length <= 60);

export type ChatCaseDocument = z.infer<typeof documentSchema>;
export type ChatCaseDocumentNotes = z.infer<typeof notesSchema>;
export type ChatCaseScope = 'focused' | 'comprehensive';
const marker = 'huahuo-chat-case-document:v1';
const markerStart = /<!--\s*huahuo-chat-case-document\b/;
const footerPattern = /^<!-- huahuo-chat-case-document:v1 ([1-9]\d{0,5}) ([A-Za-z0-9_-]+) ([a-f0-9]{64}) -->/;

function inline(value: string): string {
  return value.replace(/\p{Cc}/gu, ' ')
    .replace(/[&<>]/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[character]!)
    .replace(/[\\\x60*_[\]{}|#!~]/g, '\\$&');
}

// The planner emits exact visible labels in these locator forms. Other selectors
// can describe structure or an internal ID with no corresponding screen text.
export function locatorDisplayText({ using, value }: Locator): string | undefined {
  if (using === 'accessibility id') return value;
  if (using === '-android uiautomator') {
    return /^new UiSelector\(\)\.text\("([^"\\]*)"\);new UiSelector\(\)\.description\("\1"\)$/.exec(value)?.[1];
  }
  if (using === 'xpath') {
    const match = /^\/\/\*\[@(?:label|text)=(['"])([^'"]+)\1/.exec(value);
    if (!match) return;
    const attributes = value.startsWith('//*[@label=') ? ['label', 'name', 'value'] : ['text', 'content-desc'];
    const literal = match[1] + match[2] + match[1];
    const selector = '//*[' + attributes.map(attribute => '@' + attribute + '=' + literal).join(' or ') + ']';
    if (value === selector || value === selector + '[count(' + selector + ')=1]') return match[2];
  }
}

function locatorLabel(locator: Locator): string {
  const { using, value } = locator;
  const label = using === 'xpath' ? undefined : locatorDisplayText(locator);
  if (label) return '「' + inline(label) + '」';
  if (using === '-android uiautomator') {
    const field = /^new UiSelector\(\)\.className\("android\.widget\.EditText"\)\.enabled\(true\)\.focusable\(true\)\.instance\((\d{1,4})\)$/.exec(value)?.[1];
    if (field !== undefined) return '第 ' + (Number(field) + 1) + ' 个可用且可聚焦的文本输入框';
  }
  if (using === 'id') return '资源 ID「' + inline(value) + '」对应的控件';
  return '定位符「' + inline(value) + '」对应的控件';
}

function waitDuration(ms: number): string {
  if (ms % 3_600_000 === 0) return ms / 3_600_000 + ' 小时';
  if (ms % 60_000 === 0) return ms / 60_000 + ' 分钟';
  return ms / 1_000 + ' 秒';
}

function describeStep(step: JobStep, defaultWaitMs: number) {
  const target = locatorLabel(step.target);
  switch (step.action) {
    case 'branch': {
      const marker = (loc: Locator) => '「' + inline(locatorDisplayText(loc) || loc.value) + '」';
      return { action: '按页面选择路径', target: marker(step.target) + ' / ' + marker(step.alternative), expected: '只有一个标志可见时进入对应路径' };
    }
    case 'wait':
      return { action: '等待', target, expected: target + '出现' };
    case 'assertVisible':
      return { action: '检查是否可见', target, expected: target + '可见' };
    case 'typeText':
      return { action: '输入测试文字', target, expected: locatorLabel(step.after) + '显示「' + inline(step.expectedText) + '」' };
    case 'assertText':
      return { action: '核对文字', target, expected: '显示「' + inline(step.expectedText) + '」' };
    case 'handoff':
      return {
        action: '等待人工「' + inline(step.prompt) + '」' + (step.waitMs !== defaultWaitMs ? '（最多 ' + waitDuration(step.waitMs) + '）' : ''), target,
        expected: (step.completionDescription ? inline(step.completionDescription) : (step.expectedText ? '显示「' + inline(step.expectedText) + '」' : target + '可见'))
          + (step.verifyAction ? '（需核实本次操作）' : ''),
      };
    case 'tap':
      if ((step.permission || step.picker) && step.after) return {
        action: '点按，' + inline(step.permission ? permissionDescription(step.permission) : pickerDescription(step.picker!)),
        target, expected: '返回被测应用后，' + locatorLabel(step.after) + '可见' + (step.permission?.afterProvesChoice ? '（用例约定仅在本权限选择后出现）' : ''),
      };
      if (step.externalCompletion && step.after) return { action: step.repeatSafe ? '只验结果，允许安全重复点击' : '只验结果，无法确认时暂停', target,
        expected: '在' + locatorLabel(step.externalCompletion.surface) + '核对' + locatorLabel(step.after) + '从人工等待前不可见变为可见' };
      return { action: step.purpose === 'navigation' ? '仅打开页面（无法核实时结束本条用例）' : '点按', target, expected: step.after ? locatorLabel(step.after) + '出现' : '—' };
  }
}

function renderBody(document: ChatCaseDocument, notes: ChatCaseDocumentNotes | undefined, scope: ChatCaseScope): string {
  const lines = [
    '# ' + inline(document.title), '',
    '- 平台 · ' + (document.platform === 'android' ? 'Android' : 'iOS'),
    '- 应用 · ' + inline(document.appId),
    '- 范围 · ' + (scope === 'comprehensive' ? '多维覆盖' : '按本轮目标'), '',
    '## 覆盖清单', '',
    '| 维度 | 用例 |', '|---|---|',
  ];
  const noteFor = (caseId: string) => notes && Object.hasOwn(notes, caseId) ? notes[caseId] : undefined;
  for (const tag of Object.keys(coverageLabels) as (keyof typeof coverageLabels)[]) {
    const matching = document.cases.filter(({ caseId }) => {
      const tags = noteFor(caseId)?.coverage;
      return tags?.length ? tags.includes(tag) : tag === 'main';
    });
    const listed = matching.length ? matching.map(({ caseId }) => inline(caseId)).join('、')
      : scope === 'comprehensive' ? '待补充，现有用例未覆盖' : '本次未选';
    lines.push('| ' + coverageLabels[tag] + ' | ' + listed + ' |');
  }
  lines.push('');
  const reasonLabels = { 'needs-info': '预期或资料待确认', 'needs-tool': '待接入执行能力', manual: '需要人工', planned: '功能待实现' };
  for (const entry of document.cases) {
    const title = inline(entry.title ?? entry.caseId);
    const note = noteFor(entry.caseId);
    const ready = entry.steps.length > 0;
    lines.push('## ' + inline(entry.caseId) + ' · ' + title, '');
    lines.push('- 适用平台 · ' + (document.platform === 'android' ? 'Android' : 'iOS'));
    if (note?.priority) lines.push('- 优先级 · ' + note.priority);
    lines.push('- 执行就绪 · ' + (ready ? '可确认执行' : note?.readiness ? reasonLabels[note.readiness] : '待处理'));
    if (entry.recovery.maxAttempts > 0 && entry.recovery.discoverNavigation) {
      const destinations = entry.steps.flatMap((step, i) => allowsLiveNavigation(entry, step) ? [i + 1] : []);
      if (destinations.length) lines.push('- 现场选路 · 第 ' + destinations.join('、') + ' 步可选择目标应用里当前可见的导航页签，进入后核对本步原定结果。');
    }
    if (ready && entry.recovery.maxAttempts > 0 && entry.recovery.navigationLabels?.length) {
      lines.push('- 允许用于找回页面的入口 · ' + entry.recovery.navigationLabels.map(inline).join('、'));
    }
    if (entry.humanWaitMs !== undefined) lines.push('- 每次人工最长等待 · ' + waitDuration(entry.humanWaitMs));
    if (entry.beforeRunIssue) lines.push('- 原因 · ' + inline(entry.beforeRunIssue));
    if (entry.publicDocumentScreenshot) lines.push('- 公开文档截图范围 · 从「' + inline(entry.publicDocumentScreenshot.startText)
      + '」到「' + inline(entry.publicDocumentScreenshot.endText) + '」');
    if (entry.businessContext) {
      const { goal, passCondition, rules } = entry.businessContext;
      lines.push('- 测试目标 · ' + inline(goal), '- 通过条件 · ' + inline(passCondition));
      for (const rule of rules) lines.push('- 业务规则 · ' + inline(rule.text) + '（来源 · ' + inline(rule.source) + '）');
    }
    if (note?.source) lines.push('- 来源 · ' + inline(note.source));
    if (note?.preconditions.length) lines.push('- 前置条件 · ' + note.preconditions.map(inline).join('。'));
    if (note?.data.length) lines.push('- 测试数据 · ' + note.data.map(inline).join('。'));
    const suggested = note?.steps.map(({ action, target, expected }) => ({
      action: inline(action), target: target ? inline(target) : '—', expected: expected ? inline(expected) : '待确认',
    }));
    // A ready case displays the approved runner steps; draft prose supplies steps for a blocked case.
    const operations = ready ? entry.steps.map(step => describeStep(step, entry.humanWaitMs ?? handoffWaitMs)) : suggested;
    if (operations?.length) {
      lines.push('', '| 序号 | 操作 | 目标 / 数据 | 预期结果 |', '|---|---|---|---|');
      operations.forEach(({ action, target, expected }, index) => {
        const arm = ready && branchArm(entry.steps, index);
        const loc = arm && (arm.path === 'first' ? arm.fork.target : arm.fork.alternative);
        const join = ready && entry.steps.some((s,i) => s.action === 'branch' && i+1+s.firstSteps+s.secondSteps === index);
        const scope = loc ? '若「' + inline(locatorDisplayText(loc) || loc.value) + '」可见 · ' : join ? '汇合后 · ' : '';
        lines.push('| ' + (index + 1) + ' | ' + scope + action + ' | ' + target + ' | ' + expected + ' |');
      });
    }
    if (entry.sourceText) {
      lines.push('', '### 需求原文', '', ...entry.sourceText.split(/\r\n?|\n/).map((line) => '> ' + inline(line)));
    }
    lines.push('');
  }
  return lines.join('\n') + '\n';
}

function signature(body: string, payload: string, signingKey: string): Buffer {
  return createHmac('sha256', signingKey).update(marker + '\0').update(body).update('\0').update(payload).digest();
}

export function renderChatCaseDocument(input: ChatCaseDocument & { notes?: ChatCaseDocumentNotes; scope?: ChatCaseScope }, signingKey: string): string {
  if (!signingKey) throw new Error('A case document signing key is required');
  const { notes, scope = 'focused', ...definition } = input;
  const document = documentSchema.parse(definition);
  const validNotes = notes === undefined ? undefined : notesSchema.parse(notes);
  const body = renderBody(document, validNotes, scope);
  const payload = Buffer.from(JSON.stringify(document)).toString('base64url');
  const mac = signature(body, payload, signingKey).toString('hex');
  const markdown = body + '<!-- ' + [marker, body.length, payload, mac].join(' ') + ' -->\n';
  if (markdown.length > maxChatCaseDocumentChars) throw new RangeError(`Case document exceeds ${maxChatCaseDocumentChars} characters`);
  return markdown;
}

export function isChatCaseDocument(text: string): boolean {
  return markerStart.test(text);
}

export function readChatCaseDocument(text: string, signingKey: string): (ChatCaseDocument & { markdown: string; instruction: string }) | undefined {
  if (!signingKey || text.length > maxChatCaseDocumentChars * 2) return undefined;
  const normalized = text.replace(/\r\n?/g, '\n');
  if (normalized.length > maxChatCaseDocumentChars + 2_000) return undefined;
  const start = markerStart.exec(normalized)?.index;
  if (start === undefined) return undefined;
  const footer = footerPattern.exec(normalized.slice(start));
  if (!footer || isChatCaseDocument(normalized.slice(start + footer[0].length))) return undefined;
  const [, length, payload, mac] = footer;
  const bodyStart = start - Number(length);
  if (bodyStart < 0) return undefined;
  const body = normalized.slice(bodyStart, start);
  if (!body.startsWith('# ') || !timingSafeEqual(Buffer.from(mac, 'hex'), signature(body, payload, signingKey))) return undefined;
  try {
    const json = Buffer.from(payload, 'base64url');
    if (json.toString('base64url') !== payload) return undefined;
    const result = documentSchema.safeParse(JSON.parse(json.toString('utf8')));
    const end = start + footer[0].length;
    if (!result.success || end - bodyStart > maxChatCaseDocumentChars || bodyStart + normalized.length - end > 2_000) return undefined;
    return {
      ...result.data, markdown: normalized.slice(bodyStart, end) + '\n',
      instruction: (normalized.slice(0, bodyStart) + '\n' + normalized.slice(end)).trim(),
    };
  } catch {
    return undefined;
  }
}
