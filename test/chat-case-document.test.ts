import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isChatCaseDocument, readChatCaseDocument, renderChatCaseDocument } from '../src/cloud/chat-case-document.js';
import { batchCaseSchema } from '../src/shared/protocol.js';

function readDefinition(document: string) {
  const result = readChatCaseDocument(document, signingKey);
  if (!result) return undefined;
  const { markdown, instruction, ...definition } = result;
  return definition;
}

const signingKey = 'test-only-chat-document-signing-key';
const input = {
  title: '花火页面检查',
  platform: 'android' as const,
  appId: 'com.hangzhouchuda.huahuoai',
  cases: [
    batchCaseSchema.parse({
      caseId: 'help', title: '打开帮助中心', recovery: { navigationLabels: ['帮助中心'] },
      sourceText: '检查「帮助中心」\n<em>保持原文</em>',
      steps: [
        { id: 's1', action: 'tap', target: { using: 'accessibility id', value: '帮助中心' }, after: { using: 'id', value: 'faq' } },
        { id: 's2', action: 'assertText', target: { using: 'id', value: 'faq' }, expectedText: '常见问题' },
      ],
    }),
    batchCaseSchema.parse({ caseId: 'manual', title: '人工登录', beforeRunIssue: '请在目标手机上完成登录。' }),
  ],
};

test('the readable document renders natural steps, expectations and blocked cases', () => {
  const document = renderChatCaseDocument(input, signingKey);
  assert.match(document, /^# 花火页面检查/);
  assert.match(document, /## help · 打开帮助中心/);
  assert.match(document, /## 覆盖清单/);
  assert.match(document, /允许用于找回页面的入口 · 帮助中心/);
  assert.match(document, /序号.*操作.*目标 \/ 数据.*预期结果[\s\S]*点按.*帮助中心/);
  assert.match(document, /预期结果[\s\S]*常见问题/);
  assert.match(document, /需求原文[\s\S]*检查「帮助中心」[\s\S]*&lt;em&gt;/);
  assert.match(document, /人工登录[\s\S]*请在目标手机上完成登录。/);
  assert.equal(isChatCaseDocument(document), true);
  assert.deepEqual(readDefinition(document), input);
});

test('approved case goals, criteria and attributed rules survive the signed Markdown round trip', () => {
  const businessContext = { goal: '核对初次绑定', passCondition: '显示本次分配设备的信息', rules: [
    { source: '配件说明.md', text: '对本型号短按配对键。' },
  ] };
  const definition = { ...input, cases: [{ ...input.cases[0], businessContext }, input.cases[1]] };
  const markdown = renderChatCaseDocument(definition, signingKey);
  assert.match(markdown, /测试目标 · 核对初次绑定/);
  assert.match(markdown, /通过条件 · 显示本次分配设备的信息/);
  assert.match(markdown, /业务规则 · 对本型号短按配对键。（来源 · 配件说明.md）/);
  assert.deepEqual(readDefinition(markdown), definition);
  assert.equal(readDefinition(markdown.replace('短按', '长按')), undefined);
});

test('a signed draft shows when the Runner can choose a visible tab during a check', () => {
  const check = { id: 'history', action: 'assertVisible', target: { using: 'id', value: 'recording-list' } };
  const draft = (recovery: object) => renderChatCaseDocument({ ...input, cases: [
    batchCaseSchema.parse({ caseId: 'history', steps: [check], recovery }),
  ] }, signingKey);
  const markdown = draft({ discoverNavigation: true });
  assert.match(markdown, /现场选路 · 第 1 步.*导航页签.*核对本步原定结果/);
  assert.equal(readDefinition(markdown)?.cases[0].recovery.discoverNavigation, true);
  assert.equal(readDefinition(markdown.replace('现场选路', '自动登录')), undefined);
  assert.doesNotMatch(draft({}), /现场选路/);
  assert.doesNotMatch(draft({ discoverNavigation: true, maxAttempts: 0 }), /现场选路/);
  const scoped = renderChatCaseDocument({ ...input, cases: [batchCaseSchema.parse({
    caseId: 'tour', steps: [check, { ...check, id: 'help' }],
    recovery: { discoverNavigation: true, navigationStepIds: ['help'] },
  })] }, signingKey);
  assert.match(scoped, /现场选路 · 第 2 步/);
});

test('approved operations stay visible, while notes capture blocked journeys and coverage', () => {
  const document = renderChatCaseDocument({ ...input, scope: 'comprehensive', notes: {
    help: {
      coverage: ['main'], priority: 'P0', readiness: null, source: '产品需求', preconditions: ['进入花火首页'], data: [],
      steps: [{ action: '这句没有对应可执行动作', target: '帮助中心', expected: '显示常见问题列表' }],
    },
    manual: {
      coverage: ['journey', 'recovery'], priority: 'P1', readiness: 'manual', source: null, preconditions: [], data: ['专用测试账号'],
      steps: [{ action: '在手机上完成验证码验证', target: '测试账号', expected: '进入花火首页' }],
    },
  } }, signingKey);
  assert.match(document, /前置条件.*进入花火首页/);
  assert.match(document, /点按.*帮助中心/);
  assert.doesNotMatch(document, /这句没有对应可执行动作/);
  assert.match(document, /完整用户旅程.*manual/);
  assert.match(document, /性能与稳定性.*待补充/);
  assert.match(document, /在手机上完成验证码验证.*进入花火首页/);
  const pasted = ('在测试设备上执行以下用例\n\n' + document + '\n\n执行后输出报告。').replace(/\n/g, '\r\n');
  assert.deepEqual(readDefinition(pasted), input);
  assert.equal(readChatCaseDocument(pasted, signingKey)?.markdown, document);
  assert.match(readChatCaseDocument(pasted, signingKey)?.instruction || '', /执行以下用例[\s\S]*输出报告/);
  assert.equal(readChatCaseDocument(document.replace('进入花火首页', '下单付款'), signingKey), undefined);
});

test('marker recognition distinguishes unverified documents from ordinary Markdown', () => {
  const document = renderChatCaseDocument(input, signingKey);
  const marker = document.slice(document.indexOf('<!-- huahuo-chat-case-document:')).trim();
  const changedPayload = document.replace(/(huahuo-chat-case-document:v1 \d+ )([A-Za-z0-9_-])/, (_, prefix, letter) =>
    prefix + (letter === 'A' ? 'B' : 'A'));
  for (const invalid of [
    changedPayload,
    document.replace('点按', '付款'),
    document.replace('document:v1', 'document:v2'),
    document.replace(marker, '<!-- huahuo-chat-case-document:malformed -->'),
    marker,
    document + '\n' + document,
  ]) {
    assert.equal(isChatCaseDocument(invalid), true);
    assert.equal(readChatCaseDocument(invalid, signingKey), undefined);
  }
  assert.equal(readChatCaseDocument(document, 'wrong-key'), undefined);
  assert.equal(readChatCaseDocument(document, ''), undefined);
  assert.equal(isChatCaseDocument('# 花火页面检查\n普通 Markdown'), false);
});

test('duplicate cases and oversized definitions cannot produce a reusable document', () => {
  assert.throws(() => renderChatCaseDocument({ ...input, cases: [input.cases[0], input.cases[0]] }, signingKey), /deduplicate|unique/i);
  assert.throws(() => renderChatCaseDocument(input, ''), /signing key/i);
  assert.throws(() => renderChatCaseDocument({
    ...input,
    cases: Array.from({ length: 16 }, (_, index) => ({ ...input.cases[0], caseId: 'case-' + index, sourceText: '长'.repeat(8_000) })),
  }, signingKey), /360,?000/);
  assert.throws(() => renderChatCaseDocument({ ...input, notes: {
    help: { coverage: [], priority: 'P1', readiness: null, source: null, preconditions: [], data: [],
      steps: [{ action: '操作', target: '', expected: '长'.repeat(120_001) }] },
  } }, signingKey));
  const document = renderChatCaseDocument(input, signingKey);
  assert.equal(readChatCaseDocument('a'.repeat(120_001) + document, signingKey), undefined);
});
