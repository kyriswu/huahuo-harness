import assert from 'node:assert/strict';
import test from 'node:test';
import { Agent } from '@mastra/core/agent';
import { planChat, planChatMaterials } from '../src/cloud/chat-planner.js';
import { splitChatMaterials } from '../src/cloud/chat-materials.js';
import { readChatCaseDocument, renderChatCaseDocument } from '../src/cloud/chat-case-document.js';
import { normalizeCases } from '../src/cloud/normalize.js';
import { readHumanWait } from '../src/cloud/case-human-wait.js';

const request = { platform: 'android' as const, appId: 'com.example.huahuo', files: [] };
const first = '等待人工「完成第一项」直到看到「第一项完成」';
const second = '等待人工「完成第二项」直到看到「第二项完成」';
const long = '这条用例人工配合最多等 2 小时';
const short = '第 1 步人工最多等 15 分钟';

test('approved chat and signed preview retain the case waiting policy and explicit step override', async () => {
  const input = { ...request, text: [first, second, long, short].join('；') };
  for (const plan of [await planChat(input), await planChatMaterials(input, false, 'focused')]) {
    assert.equal(plan.kind, 'run');
    const entry = plan.cases![0];
    assert.equal(entry.humanWaitMs, 7_200_000);
    assert.deepEqual(entry.steps.map(s => s.action === 'handoff' && s.waitMs), [900_000, 7_200_000]);
    const doc = renderChatCaseDocument({ platform: request.platform, appId: request.appId, title: '人工验收', cases: [entry] }, 'test-key');
    assert.match(doc, /每次人工最长等待 · 2 小时/);
    assert.match(doc, /最多 15 分钟/);
    assert.deepEqual(readChatCaseDocument(doc, 'test-key')?.cases, [entry]);
  }
});

test('only the specified case in a batch receives a human wait override', async () => {
  const text = ['## 用例 A', first, long, '## 用例 B', second].join('\n');
  const sources = splitChatMaterials(text, [], false)!;
  const plan = await planChatMaterials({ ...request, text }, false, 'focused', sources);
  assert.equal(plan.kind, 'run');
  assert.deepEqual(plan.cases?.map(c => c.humanWaitMs), [7_200_000, undefined]);
  const repeated = long + '\n' + text.replace('\n' + long, '');
  const ambiguous = await planChatMaterials({ ...request, text: repeated }, false, 'focused', splitChatMaterials(repeated, [], false));
  assert.equal(ambiguous.kind, 'needs-input');
  assert.equal(ambiguous.cases, undefined);
});

test('permission case uses explicit chat budget for unexpected handoffs, without changing action timeout', async () => {
  const base = '点击「录音」，麦克风权限选择「拒绝」，检查「录音不可用」可见';
  const plain = await planChatMaterials({ ...request, text: base }, false, 'focused');
  const withWait = await planChatMaterials({ ...request, text: base + '。' + long }, false, 'focused');
  assert.equal(withWait.cases?.[0].humanWaitMs, 7_200_000);
  assert.deepEqual(withWait.cases?.[0].steps, plain.cases?.[0].steps);
  const [imported] = await normalizeCases({ platform: request.platform, appId: request.appId, sourceText: '# 测试用例\n' + base + '。' + long });
  assert.equal(imported.humanWaitMs, 7_200_000);
  assert.deepEqual(imported.steps, withWait.cases?.[0].steps);
  const invalid = await planChatMaterials({ ...request, text: base + '。第 1 步人工最多等 15 分钟' }, false, 'focused');
  assert.equal(invalid.kind, 'needs-input');
});

test('only explicit current operator wait clauses apply', async () => {
  for (const title of ['人工配合最多等 2 小时', '测试，' + long]) {
    const text = '检查「' + title + '」可见';
    assert.deepEqual(readHumanWait(text).limits, []);
  }
  const old = await planChatMaterials({ ...request, text: first, history: [{ text: long, reply: '之前的设置' }] }, false, 'focused');
  assert.equal(old.cases?.[0].humanWaitMs, undefined);
  assert.deepEqual(old.cases?.[0].steps.map(s => s.action === 'handoff' && s.waitMs), [1_800_000]);
  const invalid = await planChat({ ...request, text: first + '。这条用例人工配合最多等 3 小时' });
  assert.equal(invalid.kind, 'needs-input');
});

test('a generated handoff cannot choose its own wait duration', async t => {
  const previous = process.env.HARNESS_PLANNER_MODEL;
  process.env.HARNESS_PLANNER_MODEL = 'openai/test';
  t.after(() => {
    if (previous === undefined) delete process.env.HARNESS_PLANNER_MODEL;
    else process.env.HARNESS_PLANNER_MODEL = previous;
  });
  t.mock.method(Agent.prototype, 'generate', async () => ({ object: { cases: [{ caseId: 'case-1', steps: [
    { action: 'handoff', id: 'ask', target: { using: 'id', value: 'ready' }, prompt: '请完成资料', waitMs: 7_200_000 },
    { action: 'assertVisible', id: 'proof', target: { using: 'id', value: 'done' } },
  ] }] } }));
  const base = '# 资料确认\n资料由人工操作，进入 ready 后应显示 done。';
  for (const [sourceText, expected] of [[base, 1_800_000], [base + '第 1 步人工最多等 15 分钟', 900_000]] as const) {
    const [entry] = await normalizeCases({ platform: request.platform, appId: request.appId, sourceText });
    assert.equal(entry.beforeRunIssue, undefined);
    assert.equal(entry.steps[0].action === 'handoff' && entry.steps[0].waitMs, expected);
  }
});
