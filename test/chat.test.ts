import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Agent } from '@mastra/core/agent';
import { HarnessChat, chatRequestSchema } from '../src/cloud/chat.js';
import { HarnessStore } from '../src/cloud/store.js';
import { batchCaseSchema, type DeviceReport } from '../src/shared/protocol.js';
import { locatorDisplayText, renderChatCaseDocument } from '../src/cloud/chat-case-document.js';

const hardwareHash = 'a'.repeat(64);
const android = {
  id: hardwareHash, hardwareHash, connectionId: 'android-smoke', platform: 'android', model: 'Pixel test',
  connection: 'connected', readiness: 'ready',
} satisfies DeviceReport;

async function settled(chat: HarnessChat, id: string) {
  for (let tries = 0; tries < 100; tries++) {
    const turn = chat.read(id).messages.at(-1);
    if (turn && turn.status !== 'planning') return turn;
    await delay(10);
  }
  throw new Error('Chat did not settle');
}

function confirmation(conversationId: string, draftId: string, messageId = randomUUID()) {
  return chatRequestSchema.parse({
    conversationId, messageId, text: '', attachments: [], runDocumentFrom: draftId,
  });
}

test('chat retains status and per-case result, and a transport retry does not enqueue again', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'huahuo-chat-'));
  const harness = new HarnessStore(':memory:');
  const nodeId = 'mac';
  harness.heartbeat(nodeId, [android]);
  const chat = new HarnessChat(join(directory, 'chat.sqlite'), harness, async (batch, recipient) => {
    harness.enqueueBatch(batch, null, recipient);
  });
  const payload = chatRequestSchema.parse({ conversationId: randomUUID(), messageId: randomUUID(), text: '检查“无限花火”是否可见', attachments: [] });
  try {
    const recipient = { openId: 'ou_confirmer', tenantKey: 'tenant', appId: 'cli_fixture' };
    const other = { ...recipient, openId: 'ou_draft_author' };
    chat.accept(payload, other);
    const draft = await settled(chat, payload.conversationId);
    assert.ok('document' in draft && draft.canRunDocument);
    assert.match(draft.document, /覆盖清单[\s\S]*预期结果/);
    assert.equal(harness.listBatches().length, 0);
    const confirm = confirmation(payload.conversationId, payload.messageId);
    chat.accept(confirm, recipient);
    assert.equal((await settled(chat, payload.conversationId)).status, 'queued');
    const submitted = chat.read(payload.conversationId).messages.find(message => message.id === payload.messageId);
    assert.ok(submitted && 'document' in submitted);
    assert.equal(submitted.canRunDocument, false);
    assert.equal('batchId' in submitted && submitted.batchId, harness.listBatches()[0].batchId);
    chat.accept(confirm, other);
    assert.equal(harness.listBatches().length, 1);
    const assignment = harness.claim(nodeId);
    assert(assignment);
    assert.equal(assignment.deviceId, android.id);
    const runId = assignment.job.runId;
    assert.deepEqual({ ...harness.feishuRecipientForRun(runId) }, recipient);
    assert.doesNotMatch(JSON.stringify(chat.read(payload.conversationId)), /ou_confirmer/);
    assert.doesNotMatch(JSON.stringify(harness.listBatches()), /ou_confirmer/);
    harness.appendEvent(nodeId, runId, assignment.leaseToken, { sequence: 1, kind: 'recovery', message: '测试通知已消失。', stepId: 'step-1' });
    assert.equal(chat.read(payload.conversationId).messages.at(-1)?.status, 'running');
    harness.complete(nodeId, runId, assignment.leaseToken, { verdict: 'failed', message: '未找到标题。', stepId: 'step-1' });
    const result = chat.read(payload.conversationId).messages.at(-1)!;
    assert.equal(result.status, 'completed');
    assert('cases' in result);
    assert.equal(result.cases?.[0].detail, '未找到标题。');
    assert.match(result.events?.[0].text || '', /测试通知已消失/);
    assert.equal(result.reportAvailable, true);
  } finally {
    harness.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('an existing login draft asks directly for the text that proves login succeeded', async t => {
  const harness = new HarnessStore(':memory:');
  t.after(() => harness.close());
  const documentKey = 'local-test-signing-key';
  const chat = new HarnessChat(':memory:', harness, async batch => { harness.enqueueBatch(batch); }, documentKey);
  const markdown = renderChatCaseDocument({
    title: '登录验证', platform: 'android', appId: 'com.hangzhouchuda.huahuoai',
    cases: [batchCaseSchema.parse({ caseId: 'login', title: '通过验证码登录', beforeRunIssue:
      '缺少登录成功后独有的准确页面文字或控件 ID，无法配置 handoff 完成定位。请仅补充登录成功标志。' })],
  }, documentKey);
  const conversationId = randomUUID();
  chat.accept(chatRequestSchema.parse({ conversationId, messageId: randomUUID(), text: markdown, attachments: [] }));
  const draft = await settled(chat, conversationId);
  assert.ok('document' in draft && !draft.canRunDocument);
  assert.match(draft.reply, /登录成功后，手机上会出现哪个只有登录后才能看到的标题或按钮/);
  assert.match(draft.reply, /例如.*工作台/);
  assert.doesNotMatch(draft.reply, /handoff|控件 ID/);

  chat.accept(chatRequestSchema.parse({ conversationId, messageId: randomUUID(), text: '确认测试', attachments: [] }));
  const blocked = await settled(chat, conversationId);
  assert.equal(blocked.status, 'needs-input');
  assert.equal(blocked.reply, draft.reply);
  assert.equal(harness.listBatches().length, 0);
});

test('a standalone 确认测试 confirms the latest draft exactly once', async t => {
  const harness = new HarnessStore(':memory:');
  t.after(() => harness.close());
  harness.heartbeat('mac', [android]);
  const chat = new HarnessChat(':memory:', harness, async batch => { harness.enqueueBatch(batch); });
  const conversationId = randomUUID();
  const send = async (text: string, attachments: { name: string; mimeType: string; content: string }[] = []) => {
    chat.accept(chatRequestSchema.parse({ conversationId, messageId: randomUUID(), text, attachments }));
    return settled(chat, conversationId);
  };
  const draft = await send('检查“无限花火”是否可见');
  assert.ok('document' in draft && draft.canRunDocument);
  const attachment = { name: '用例.md', mimeType: 'text/markdown', content: Buffer.from(draft.document).toString('base64') };
  const withAttachment = await send('确认测试', [attachment]);
  assert.ok('document' in withAttachment && withAttachment.canRunDocument);
  const followup = await send('确认测试范围\n<!-- huahuo-chat-case-document:malformed -->');
  assert.equal(followup.status, 'needs-input');
  assert.equal((await send('确认测试')).reply, followup.reply);
  assert.equal((await send('确认测试')).status, 'needs-input');
  assert.equal((await send('为什么？')).reply, followup.reply);
  assert.equal((await send('确认执行')).reply, followup.reply);
  assert.equal((await send('确认下发')).status, 'needs-input');
  assert.equal(harness.listBatches().length, 0);
  await send(draft.document);
  assert.equal((await send('确认测试')).status, 'queued');
  assert.equal((await send('确认测试')).status, 'completed');
  assert.equal(harness.listBatches().length, 1);
});

test('a follow-up includes twenty prior turns of the same conversation', async t => {
  const previous = process.env.HARNESS_PLANNER_MODEL;
  process.env.HARNESS_PLANNER_MODEL = 'openai/offline-chat-test';
  t.after(() => {
    if (previous === undefined) delete process.env.HARNESS_PLANNER_MODEL;
    else process.env.HARNESS_PLANNER_MODEL = previous;
  });
  const harness = new HarnessStore(':memory:');
  t.after(() => harness.close());
  const chat = new HarnessChat(':memory:', harness, async batch => { harness.enqueueBatch(batch); });
  const model = t.mock.method(Agent.prototype, 'generate', async (messages: { content: { text: string }[] }[]) => {
    const { history } = JSON.parse(messages[0].content[0].text);
    assert.deepEqual(history.map((turn: { text: string }) => turn.text),
      Array.from({ length: 20 }, (_, index) => '先保存资料 ' + (index + 2)));
    return { object: { kind: 'answer', reply: '已确认前面的资料。', title: null, cases: [] } };
  });
  const conversationId = randomUUID();
  for (let turn = 1; turn <= 21; turn++) {
    chat.accept(chatRequestSchema.parse({ conversationId, messageId: randomUUID(), text: '先保存资料 ' + turn, attachments: [] }));
    await settled(chat, conversationId);
  }
  chat.accept(chatRequestSchema.parse({ conversationId, messageId: randomUUID(), text: '按前面的资料，你觉得有没有遗漏？', attachments: [] }));
  assert.equal((await settled(chat, conversationId)).reply, '已确认前面的资料。');
  assert.equal(model.mock.callCount(), 1);
});

test('the examples copied from the admin queue on each platform from pasted Markdown or an attachment without a model', async (t) => {
  const { adminHtml } = await import('../src/cloud/admin.js');
  const prompt = adminHtml.match(/<textarea id="chat-authoring-prompt"[^>]*>([\s\S]*?)<\/textarea>/)?.[1];
  assert.ok(prompt);
  const examples = prompt.split(/\n\s*\n/).filter(block => /^## HH-APP-\d+/.test(block));
  assert.equal(examples.length, 3);
  const markdown = examples.join('\n\n').replace('1. 点击', '**前置条件**：已安装花火。\n1. 点击');
  assert.match(adminHtml, /GitHub 分支、PR 或 commit 链接（可选）/);
  assert.match(adminHtml, /相关 API 文档链接或仓库内路径（可选）/);
  const priorModel = process.env.HARNESS_PLANNER_MODEL;
  delete process.env.HARNESS_PLANNER_MODEL;
  t.after(() => { if (priorModel !== undefined) process.env.HARNESS_PLANNER_MODEL = priorModel; });
  for (const platform of ['android', 'ios'] as const) {
    for (const delivery of ['paste', 'attachment'] as const) {
      await t.test(platform + ' ' + delivery, async subtest => {
        const harness = new HarnessStore(':memory:');
        subtest.after(() => harness.close());
        harness.heartbeat('mac', [{ ...android, platform }]);
        const chat = new HarnessChat(':memory:', harness, async batch => harness.enqueueBatch(batch));
        const attachment = { name: '测试用例.md', mimeType: 'text/markdown', content: Buffer.from(markdown).toString('base64') };
        const payload = chatRequestSchema.parse({
          conversationId: randomUUID(), messageId: randomUUID(), deviceId: android.id,
          text: delivery === 'paste' ? markdown : '', attachments: delivery === 'paste' ? [] : [attachment],
        });
        chat.accept(payload);
        const draft = await settled(chat, payload.conversationId);
        assert.ok('document' in draft && draft.canRunDocument);
        assert.equal(draft.document.match(/执行就绪 · 可确认执行/g)?.length, 3);
        assert.equal(harness.listBatches().length, 0);
        chat.accept(confirmation(payload.conversationId, payload.messageId));
        assert.equal((await settled(chat, payload.conversationId)).status, 'queued');
        const batch = harness.getBatch(harness.listBatches()[0].batchId);
        assert.ok(batch);
        assert.deepEqual(batch.cases.map(entry => entry.case.caseId), ['HH-APP-001', 'HH-APP-002', 'HH-APP-003']);
        const branch = batch.cases[1].case.steps;
        assert.deepEqual(branch.map(step => step.action), ['branch', 'assertVisible', 'assertVisible', 'assertVisible']);
        assert.ok(branch[0].action === 'branch');
        assert.deepEqual([branch[0].firstSteps, branch[0].secondSteps], [1, 1]);
        assert.equal(locatorDisplayText(branch[0].alternative), '设备已连接');
        assert.deepEqual(branch.map(step => locatorDisplayText(step.target)), ['尚未绑定', '添加设备', '查看设备', '设备管理']);
        const manual = batch.cases[2].case.steps;
        assert.deepEqual(manual.map(step => step.action), ['handoff', 'assertVisible']);
        assert.ok(manual[0].action === 'handoff');
        assert.equal(manual[0].prompt, '按下测试硬件的配对键');
        assert.deepEqual(manual.map(step => locatorDisplayText(step.target)), ['硬件已连接', '硬件已连接']);
        const job = harness.claim('mac')?.job;
        assert.ok(job);
        assert.equal(job.platform, platform);
        assert.deepEqual(job.steps.map(step => step.action), ['tap', 'assertVisible']);
        assert.ok(job.steps[0].action === 'tap');
        assert.match(job.steps[0].target.value, /搜索/);
        assert.match(job.steps[0].after?.value ?? '', /搜索历史/);
        assert.deepEqual(job.steps[0].after, job.steps[1].target);
      });
    }
  }
});

test('a material agent draft must keep the final check from the uploaded file', async t => {
  const priorModel = process.env.HARNESS_PLANNER_MODEL;
  process.env.HARNESS_PLANNER_MODEL = 'openai/offline-chat-test';
  t.after(() => {
    if (priorModel === undefined) delete process.env.HARNESS_PLANNER_MODEL;
    else process.env.HARNESS_PLANNER_MODEL = priorModel;
  });
  const sourceId = 'HH-APP-002';
  const body = ['## ' + sourceId + ' · 检索样例', '1. 检查「检索词」可见。',
    '2. 在「检索词」中填入普通测试文字「云雀」并读回该值。', '通过条件：检查「匹配结果」可见。'].join('\n');
  const target = { using: 'text', value: '检索词' };
  const read = { action: 'assertVisible', target, expectedText: null, after: null };
  const input = { action: 'typeText', target, expectedText: '云雀', after: target };
  let complete = false;
  const model = t.mock.method(Agent.prototype, 'generate', async () => ({ object: { kind: 'run', reply: '草稿', title: null,
    cases: [{ title: '检索样例', sourceId, sourceText: body, issue: null,
      steps: complete ? [read, input, { ...read, target: { using: 'text', value: '匹配结果' } }] : [read, input],
      notes: { coverage: ['main'], priority: 'P1', readiness: null, source: null, preconditions: [], data: [], steps: [] } }] } }));
  const harness = new HarnessStore(':memory:');
  t.after(() => harness.close());
  harness.heartbeat('mac', [android]);
  const chat = new HarnessChat(':memory:', harness, async batch => harness.enqueueBatch(batch));
  for (complete of [false, true]) {
    const payload = chatRequestSchema.parse({ conversationId: randomUUID(), messageId: randomUUID(), text: '', deviceId: android.id,
      attachments: [{ name: '检索.md', mimeType: 'text/markdown', content: Buffer.from(body).toString('base64') }] });
    chat.accept(payload);
    const draft = await settled(chat, payload.conversationId);
    assert.ok('document' in draft);
    assert.equal(draft.canRunDocument, complete);
    if (!complete) {
      assert.match(draft.document, /整理后的操作或检查与原用例不一致/);
      assert.equal(harness.listBatches().length, 0);
      continue;
    }
    chat.accept(confirmation(payload.conversationId, payload.messageId));
    assert.equal((await settled(chat, payload.conversationId)).status, 'queued');
    const job = harness.claim('mac')?.job;
    assert.deepEqual(job?.steps.map(s => s.action), ['assertVisible', 'typeText', 'assertVisible']);
    assert.match(job!.steps[2].target.value, /匹配结果/);
  }
  assert.equal(model.mock.callCount(), 2);
});

test('a model outage on a plain-language request gives the recorded reason on follow-up without another call', async t => {
  const previous = process.env.HARNESS_PLANNER_MODEL;
  process.env.HARNESS_PLANNER_MODEL = 'openai/offline-chat-test';
  t.after(() => { if (previous === undefined) delete process.env.HARNESS_PLANNER_MODEL; else process.env.HARNESS_PLANNER_MODEL = previous; });
  const model = t.mock.method(Agent.prototype, 'generate', async () => { throw Object.assign(new Error('upstream'), { statusCode: 429 }); });
  const harness = new HarnessStore(':memory:');
  t.after(() => harness.close());
  const chat = new HarnessChat(':memory:', harness, async batch => harness.enqueueBatch(batch));
  const conversationId = randomUUID();
  const send = (text: string) => chat.accept(chatRequestSchema.parse({ conversationId, messageId: randomUUID(), text, attachments: [] }));
  send('我想看看会员的权益说明能不能找到');
  const first = await settled(chat, conversationId);
  assert.equal(first.status, 'failed');
  assert.match(first.reply, /尚未发到设备.*限流/);
  send('为什么呢？');
  const followUp = await settled(chat, conversationId);
  assert.equal(followUp.status, 'completed');
  assert.equal(followUp.reply, first.reply);
  assert.equal(model.mock.callCount(), 1);
  assert.equal(harness.listBatches().length, 0);
});

test('chat cases retain the manual install timeout label and the actual failure detail', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'huahuo-chat-install-status-'));
  const harness = new HarnessStore(':memory:');
  const nodeId = 'mac';
  harness.heartbeat(nodeId, [android]);
  const chat = new HarnessChat(join(directory, 'chat.sqlite'), harness, async (batch) => { harness.enqueueBatch(batch); });
  const payload = chatRequestSchema.parse({
    conversationId: randomUUID(), messageId: randomUUID(), attachments: [],
    text: '1. 断言可见 id=login-title\n2. 断言可见 id=phone-field',
  });
  try {
    chat.accept(payload);
    assert.equal((await settled(chat, payload.conversationId)).status, 'completed');
    chat.accept(confirmation(payload.conversationId, payload.messageId));
    assert.equal((await settled(chat, payload.conversationId)).status, 'queued');
    const timeout = { verdict: 'blocked', preparationIssue: 'install-confirmation-timeout', message: '等待手机确认安装超时。' } as const;
    const first = harness.claim(nodeId);
    assert.ok(first);
    assert.equal(harness.complete(nodeId, first.job.runId, first.leaseToken, timeout), true);
    const second = harness.claim(nodeId);
    assert.ok(second);
    assert.equal(harness.complete(nodeId, second.job.runId, second.leaseToken, { verdict: 'blocked', message: '没有定位到页面。' }), true);
    const result = chat.read(payload.conversationId).messages.at(-1)!;
    assert.equal(result?.status, 'completed');
    assert.ok('cases' in result);
    assert.deepEqual(result.cases?.map(({ status, detail }) => [status, detail]), [
      ['install-confirmation-timeout', '等待手机确认安装超时。'], ['blocked', '没有定位到页面。'],
    ]);
  } finally {
    harness.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a same-message retry can recover planning interrupted before the batch existed', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'huahuo-chat-'));
  const path = join(directory, 'chat.sqlite');
  const documentKey = 'shared-test-document-key';
  const harness = new HarnessStore(':memory:');
  harness.heartbeat('mac', [android]);
  const input = chatRequestSchema.parse({
    conversationId: randomUUID(), messageId: randomUUID(), text: '检查「手机号」可见', attachments: [],
  });
  try {
    let markProcessing!: () => void;
    const processing = new Promise<void>((resolve) => { markProcessing = resolve; });
    const beforeRestart = new HarnessChat(path, harness, () => {
      markProcessing();
      return new Promise<void>(() => {});
    }, documentKey);
    beforeRestart.accept(input);
    await settled(beforeRestart, input.conversationId);
    const confirm = confirmation(input.conversationId, input.messageId);
    beforeRestart.accept(confirm);
    await processing;
    assert.equal(beforeRestart.read(input.conversationId).messages.at(-1)?.status, 'planning');
    const afterRestart = new HarnessChat(path, harness, async (batch) => { harness.enqueueBatch(batch); }, documentKey);
    afterRestart.accept(confirm);
    assert.equal((await settled(afterRestart, input.conversationId)).status, 'queued');
    afterRestart.accept(confirm);
    assert.equal(harness.listBatches().length, 1);
  } finally {
    harness.close();
    rmSync(directory, { recursive: true, force: true });
  }
});


test('a short request can be drafted offline, pasted into another chat, and dispatched only on explicit confirmation', async (context) => {
  const harness = new HarnessStore(':memory:');
  context.after(() => harness.close());
  const chat = new HarnessChat(':memory:', harness, async (batch) => { harness.enqueueBatch(batch); });
  const conversationId = randomUUID();
  const text = '生成花火登录页测试用例，先不执行';
  const short = chatRequestSchema.parse({ conversationId, messageId: randomUUID(), text: '检查花火登录页', attachments: [] });
  chat.accept(short);
  const draft = await settled(chat, conversationId);
  assert.ok('document' in draft && draft.canRunDocument);
  assert.match(draft.document, /范围 · 按本轮目标/);
  assert.match(draft.document, /完整用户旅程.*本次未选/);
  assert.equal(harness.listBatches().length, 0);
  const next = randomUUID();
  const pasted = chatRequestSchema.parse({
    conversationId: next, messageId: randomUUID(), text: text + '\n\n' + draft.document, attachments: [],
  });
  // Standalone pasted Markdown stays reviewable even with an execution request attached to it.
  chat.accept({ ...pasted, text: '按文档执行，先给我看\n\n' + draft.document });
  const review = await settled(chat, next);
  assert.ok('document' in review && review.canRunDocument);
  assert.equal(review.document, draft.document);
  assert.equal(harness.listBatches().length, 0);
  chat.accept(confirmation(next, pasted.messageId));
  assert.equal((await settled(chat, next)).status, 'needs-input');
  assert.equal(harness.listBatches().length, 0);
  assert.equal(chat.read(next).messages[0] && 'canRunDocument' in chat.read(next).messages[0], true);
  harness.heartbeat('mac', [android]);
  chat.accept(confirmation(next, pasted.messageId));
  assert.equal((await settled(chat, next)).status, 'queued');
  chat.accept(confirmation(next, pasted.messageId));
  assert.equal((await settled(chat, next)).status, 'completed');
  assert.equal(harness.listBatches().length, 1);
  assert.deepEqual(harness.claim('mac')?.job.steps.map(({ action }) => action), ['assertVisible', 'assertVisible', 'assertVisible']);
});

test('an ordinary Markdown document and earlier attachments produce a comprehensive review with actionable limits', async (context) => {
  const originalModel = process.env.HARNESS_PLANNER_MODEL;
  process.env.HARNESS_PLANNER_MODEL = 'openai/offline-chat-test';
  context.after(() => {
    if (originalModel === undefined) delete process.env.HARNESS_PLANNER_MODEL;
    else process.env.HARNESS_PLANNER_MODEL = originalModel;
  });
  const harness = new HarnessStore(':memory:');
  context.after(() => harness.close());
  const chat = new HarnessChat(':memory:', harness, async (batch) => { harness.enqueueBatch(batch); });
  harness.heartbeat('mac', [android]);
  const conversationId = randomUUID();
  const product = Buffer.from('验证码登录页包含手机号。五小时音频转写尚未开发。').toString('base64');
  chat.accept(chatRequestSchema.parse({
    conversationId, messageId: randomUUID(), text: '先收下资料', attachments: [{ name: '产品原型.md', mimeType: 'text/markdown', content: product }],
  }));
  await settled(chat, conversationId);
  const notes = { priority: 'P1', source: '产品原型.md', preconditions: [], data: [] };
  context.mock.method(Agent.prototype, 'generate', async (messages: unknown) => {
    assert.match(JSON.stringify(messages), /comprehensive.*五小时音频转写尚未开发/);
    const cases = [
      { title: '验证码登录页', sourceId: null, sourceText: '验证码登录页包含手机号', issue: null,
        steps: [{ action: 'assertVisible', target: { using: 'text', value: '手机号' }, expectedText: null, after: null }],
        notes: { ...notes, coverage: ['main'], readiness: null, steps: [{ action: '检查可见', target: '手机号', expected: '显示手机号' }] } },
      { title: '超长音频转写全流程', sourceId: null, sourceText: '五小时音频转写尚未开发', issue: '产品资料说明音频转写尚未实现。',
        steps: [], notes: { ...notes, coverage: ['boundary', 'recovery', 'journey'], readiness: 'planned',
          steps: [{ action: '上传音频并断网复连', target: '五小时样例', expected: '待确认恢复策略' }] } },
      { title: '启动稳定性', sourceId: null, sourceText: '', issue: null, steps: [],
        notes: { ...notes, coverage: ['performance', 'exception'], readiness: 'needs-tool',
          steps: [{ action: '测量启动到可交互的耗时', target: '冷启动', expected: '阈值待确认' }] } },
    ];
    return { object: { kind: 'run', title: '花火完整回归', reply: '草稿', cases } };
  });
  const input = chatRequestSchema.parse({ conversationId, messageId: randomUUID(), text: '按照前面资料生成完整测试用例，先不执行', attachments: [] });
  chat.accept(input);
  const draft = await settled(chat, conversationId);
  assert.ok('document' in draft && draft.canRunDocument);
  for (const label of ['异常与乱序', '边界与极端', '完整用户旅程', '性能与稳定性', '功能待实现', '待接入执行能力']) assert.match(draft.document, new RegExp(label));
  assert.match(draft.document, /五小时样例/);
  assert.equal(harness.listBatches().length, 0);
  chat.accept(confirmation(randomUUID(), input.messageId));
  assert.equal(harness.listBatches().length, 0);
  chat.accept(confirmation(conversationId, input.messageId));
  const run = await settled(chat, conversationId);
  assert.ok('cases' in run);
  assert.deepEqual(run.cases?.map(({ title }) => title), ['验证码登录页', '超长音频转写全流程', '启动稳定性']);
});

test('signed attachments and raw case files cannot bypass confirmation or hide destructive context', async (context) => {
  const harness = new HarnessStore(':memory:');
  context.after(() => harness.close());
  const chat = new HarnessChat(':memory:', harness, async (batch) => { harness.enqueueBatch(batch); });
  harness.heartbeat('mac', [android]);
  const conversationId = randomUUID();
  const base = { conversationId, attachments: [] };
  chat.accept(chatRequestSchema.parse({ ...base, messageId: randomUUID(), text: '检查花火登录页' }));
  const draft = await settled(chat, conversationId);
  assert.ok('document' in draft && draft.canRunDocument);
  chat.accept(chatRequestSchema.parse({
    ...base, messageId: randomUUID(), text: '先保存这份文档，不要执行',
    attachments: [{ name: '测试用例.md', mimeType: 'text/markdown', content: Buffer.from(draft.document).toString('base64') }],
  }));
  const saved = await settled(chat, conversationId);
  assert.ok('document' in saved && saved.canRunDocument);
  assert.equal(harness.listBatches().length, 0);
  chat.accept(chatRequestSchema.parse({ ...base, messageId: randomUUID(), text: [
    '## 用例：删除记录', '步骤：点击「确定」', '预期结果：检查「列表」可见',
  ].join('\n') }));
  const blocked = await settled(chat, conversationId);
  assert.ok('document' in blocked && blocked.canRunDocument === false);
  assert.match(blocked.document, /删除记录/);
  assert.match(blocked.reply, /删除记录/);
  assert.equal(harness.listBatches().length, 0);
});

test('Android version library draft resolves latest on confirmation and selects an APK-capable node', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'huahuo-build-chat-'));
  const harness = new HarnessStore(':memory:');
  const installedOnly = '1'.repeat(64);
  harness.heartbeat('current-only', [{ ...android, id: installedOnly, hardwareHash: installedOnly }]);
  harness.heartbeat('apk-mac', [android]);
  harness.claim('current-only', [], [], false, false, 'installed');
  harness.claim('apk-mac', [], [], false, false, 'uploaded-apk');
  const appId = process.env.HARNESS_ANDROID_APP_ID || 'com.hangzhouchuda.huahuoai';
  harness.publishAndroidBuild('a'.repeat(64), { appId, versionName: '1.0', versionCode: 1 });
  const chat = new HarnessChat(join(directory, 'chat.sqlite'), harness, async batch => harness.enqueueBatch(batch));
  const payload = chatRequestSchema.parse({ conversationId: randomUUID(), messageId: randomUUID(), text: '检查“无限花火”是否可见', attachments: [], androidBuild: 'latest' });
  try {
    chat.accept(payload);
    const draft = await settled(chat, payload.conversationId);
    assert.ok('draftTarget' in draft && draft.draftTarget.includes('最新版'));
    harness.publishAndroidBuild('b'.repeat(64), { appId, versionName: '1.1', versionCode: 2 });
    chat.accept(confirmation(payload.conversationId, payload.messageId));
    assert.equal((await settled(chat, payload.conversationId)).status, 'queued');
    const [batch] = harness.listBatches();
    assert.equal(batch?.deviceId, android.hardwareHash);
    assert.equal(batch?.apkId, 'b'.repeat(64));
  } finally { harness.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('a revision uses the submitted single-case material for read-only checkpoints across follow-ups', async t => {
  const previousModel = process.env.HARNESS_PLANNER_MODEL;
  process.env.HARNESS_PLANNER_MODEL = 'openai/offline-chat-test';
  t.after(() => {
    if (previousModel === undefined) delete process.env.HARNESS_PLANNER_MODEL;
    else process.env.HARNESS_PLANNER_MODEL = previousModel;
  });
  const store = new HarnessStore(':memory:');
  t.after(() => store.close());
  store.heartbeat('mac', [{ ...android, platform: 'ios' }]);
  const chat = new HarnessChat(':memory:', store, async () => { throw new Error('Drafting must not dispatch'); });
  const conversationId = randomUUID();
  async function send(text: string, attachments: Array<{name: string; mimeType: string; content: string}> = []) {
    chat.accept(chatRequestSchema.parse({ conversationId, messageId: randomUUID(), deviceId: hardwareHash, text, attachments }));
    return settled(chat, conversationId);
  }
  const revision = '同意改为本人在手机上完成验证码登录，保留登录前后检查';
  const notes = { source: null, readiness: null, priority: 'P1', coverage: ['main'], data: [], steps: [], preconditions: [] };
  const screen = (value: string) => ({using: 'text', value});
  const read = (value: string) => ({action: 'assertVisible', target: screen(value), expectedText: null, after: null});
  let after = '我的资产';
  t.mock.method(Agent.prototype, 'generate', async () => ({object: {kind: 'run', reply: '草稿', title: '验证码登录', cases: [{
    title: '验证码登录', sourceText: revision, sourceId: null, notes, issue: null,
    steps: [read('验证码登录'), {...read(after), action: 'handoff', prompt: '请在手机上完成验证码登录', verifyAction: true}, read(after)],
  }]}}));
  const file = (text: string) => ({name: '用例.md', mimeType: 'text/markdown', content: Buffer.from(text).toString('base64')});
  await send('', [file('## OTHER-001 · 无关资料\n1. 检查「管理中心」可见。')]);
  await send('', [file('# 登录场景\n参考页面文案「我的资产」。\n## HH-APP-001 · 登录\n1. 检查「验证码登录」可见。')]);
  const fixed = await send(revision);
  assert.ok('document' in fixed && fixed.canRunDocument, fixed.reply);
  after = '管理中心';
  const other = await send(revision);
  assert.ok('document' in other && !other.canRunDocument, other.reply);
  assert.equal(store.listBatches().length, 0);
});

test('a delegated goal survives chat confirmation, and only a capable Runner receives the original checks', async t => {
  const prior = process.env.HARNESS_PLANNER_MODEL;
  process.env.HARNESS_PLANNER_MODEL = 'openai/offline-chat-test';
  t.after(() => {
    if (prior === undefined) delete process.env.HARNESS_PLANNER_MODEL;
    else process.env.HARNESS_PLANNER_MODEL = prior;
  });
  const text = '帮我找到历史记录，确认能看到录音列表，怎么进去由你看页面决定';
  const checks = ['历史记录', '录音列表'].map(value => ({
    action: 'assertVisible', target: { using: 'text', value }, expectedText: null, after: null,
  }));
  const planner = t.mock.method(Agent.prototype, 'generate', async () => ({ object: {
    kind: 'run', reply: '已整理', title: '核对录音列表', cases: [{
      title: '核对录音列表', sourceId: null, sourceText: text, issue: null, discoverNavigation: true, steps: checks,
      notes: { coverage: ['main'], priority: 'P1', readiness: null, source: null, preconditions: [], data: [], steps: [] },
    }],
  } }));
  const store = new HarnessStore(':memory:');
  t.after(() => store.close());
  store.heartbeat('fixture-mac', [{ ...android, platform: 'ios' }]);
  const chat = new HarnessChat(':memory:', store, async batch => { store.enqueueBatch(batch); });
  const conversationId = randomUUID();
  const send = (message: string) => chat.accept(chatRequestSchema.parse({
    messageId: randomUUID(), conversationId, deviceId: hardwareHash, text: message, attachments: [],
  }));
  send(text);
  const draft = await settled(chat, conversationId);
  assert.ok('document' in draft && draft.canRunDocument, draft.reply);
  assert.match(draft.document, /现场选路/);
  assert.equal(store.listBatches().length, 0);
  send('确认测试');
  assert.equal((await settled(chat, conversationId)).status, 'queued');
  assert.equal(planner.mock.callCount(), 1);
  assert.equal(store.claim('fixture-mac'), null);
  const job = store.claim('fixture-mac', [hardwareHash], [], false, false, undefined,
    false, false, false, undefined, false, false, false, false, false, true)?.job;
  assert.ok(job?.recovery.discoverNavigation);
  assert.equal(job.appId, process.env.HARNESS_IOS_APP_ID || 'com.keyouxiang.huahuoai');
  assert.deepEqual(job.steps.map(s => s.action), ['assertVisible', 'assertVisible']);
  assert.match(job.steps[0].target.value, /历史记录/);
  assert.match(job.steps[1].target.value, /录音列表/);
});

test('a single read-only Markdown case uses the accompanying route instruction without another model round', async t => {
  const store = new HarnessStore(':memory:');
  t.after(() => store.close());
  const chat = new HarnessChat(':memory:', store, async () => assert.fail('Drafting must not dispatch'));
  const plan = async (text: string, note = '') => {
    const conversationId = randomUUID();
    const body = ['## REC-001 · 录音历史', note,
      '1. 检查「历史记录」可见。', '2. 检查「录音列表」可见。'].filter(Boolean).join('\n');
    chat.accept(chatRequestSchema.parse({ conversationId, messageId: randomUUID(), text,
      attachments: [{ name: '录音.md', mimeType: 'text/markdown', content: Buffer.from(body).toString('base64') }] }));
    const turn = await settled(chat, conversationId);
    assert.ok('document' in turn, turn.reply);
    return turn;
  };
  const granted = await plan('执行附件，路线由你现场决定');
  assert.equal(granted.canRunDocument, true);
  assert.match(granted.document, /现场选路/);
  assert.match(granted.document, /录音列表/);
  const attachmentOnly = await plan('', '备注：路线由你现场决定。');
  assert.doesNotMatch(attachmentOnly.document, /现场选路/);
  const currentPage = await plan('执行附件，路线由你现场决定', '备注：只检查当前页面。');
  assert.doesNotMatch(currentPage.document, /现场选路/);
  const incomplete = await plan('执行附件，路线由你现场决定，中途必须实际点击「试听」');
  assert.equal(incomplete.canRunDocument, false);
});
