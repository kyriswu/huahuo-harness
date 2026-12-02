import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Agent } from '@mastra/core/agent';
import { HarnessChat, chatRequestSchema } from '../src/cloud/chat.js';
import { chatUtilityRequest } from '../src/cloud/chat-utility.js';
import { HarnessStore } from '../src/cloud/store.js';

test('explicit reading requests are separate from planning and deciding how a case should recover', () => {
  assert.equal(chatUtilityRequest('请只提取这张截图里的文字。'), 'ocr');
  assert.equal(chatUtilityRequest('把截图里的字抄出来'), 'ocr');
  assert.equal(chatUtilityRequest('只描述界面元素'), 'describe');
  assert.equal(chatUtilityRequest('只做简单分类：日志条目'), 'classify');
  assert.equal(chatUtilityRequest('请总结下面的运行日志：WDA 退出了'), 'summarize');
  assert.equal(chatUtilityRequest('只提取截图文字，然后判断这条用例是否通过'), undefined);
  assert.equal(chatUtilityRequest('只做日志摘要：WDA 退出了。再告诉我下一步怎么恢复'), undefined);
  assert.equal(chatUtilityRequest('只做 OCR：请选择下一步行动'), undefined);
  assert.equal(chatUtilityRequest('只做 OCR：我该继续还是退出？'), undefined);
  assert.equal(chatUtilityRequest('看截图并决定怎么恢复到原步骤'), undefined);
  assert.equal(chatUtilityRequest('截图里有没有「隐私政策」？'), 'inspect');
  assert.equal(chatUtilityRequest('请核对这段文字是否包含「隐私政策」：协议见《隐私政策》。'), 'inspect');
  assert.equal(chatUtilityRequest('这张图上有蓝色按钮吗？'), 'inspect');
  assert.equal(chatUtilityRequest('图片上按钮是什么颜色？'), 'inspect');
  assert.equal(chatUtilityRequest('有没有「隐私政策」？', true), 'inspect');
  assert.equal(chatUtilityRequest('有没有「隐私政策」？'), undefined);
  assert.equal(chatUtilityRequest('打开花火，检查登录页是否显示「手机号」', true), undefined);
  assert.equal(chatUtilityRequest('截图里有没有「隐私政策」，能判断这条用例通过吗？'), undefined);
  assert.equal(chatUtilityRequest('只做日志摘要：WARN 生成用例超时'), 'summarize');
  assert.equal(chatUtilityRequest('只做日志摘要：生成用例失败，已重试 3 次。'), 'summarize');
  assert.equal(chatUtilityRequest('只做日志摘要：再帮我写三条测试用例'), undefined);
  assert.equal(chatUtilityRequest('只做 OCR：帮我设计测试用例'), undefined);
  assert.equal(chatUtilityRequest('OCR：再整理成测试用例'), undefined);
  assert.equal(chatUtilityRequest('先做 OCR，再生成登录页用例'), undefined);
});

test('the chat entry point answers visible facts with mini and sends a mixed drafting request to Terra', async t => {
  const harness = new HarnessStore(':memory:');
  t.after(() => harness.close());
  const chat = new HarnessChat(':memory:', harness, async () => assert.fail('unexpected batch dispatch'));
  const previous = { planner: process.env.HARNESS_PLANNER_MODEL, utility: process.env.HARNESS_UTILITY_MODEL };
  process.env.HARNESS_PLANNER_MODEL = 'openai/gpt-6.1-terra';
  process.env.HARNESS_UTILITY_MODEL = 'openai/gpt-5.4-mini';
  t.after(() => {
    if (previous.planner === undefined) delete process.env.HARNESS_PLANNER_MODEL;
    else process.env.HARNESS_PLANNER_MODEL = previous.planner;
    if (previous.utility === undefined) delete process.env.HARNESS_UTILITY_MODEL;
    else process.env.HARNESS_UTILITY_MODEL = previous.utility;
  });
  const models: string[] = [];
  t.mock.method(Agent.prototype, 'generate', async function (this: Agent, messages: unknown) {
    models.push((await this.getModel()).modelId);
    const payload = JSON.stringify(messages);
    assert.match(payload, /data:image\/png;base64,/);
    if (this.id === 'huahuo-chat-material-reader') {
      assert.match(payload, /截图里有没有「隐私政策」/);
      return { text: '能看到「隐私政策」。' };
    }
    assert.equal(this.id, 'huahuo-chat-materials');
    assert.match(payload, /帮我设计隐私协议测试用例/);
    return { object: { kind: 'run', title: '隐私协议', reply: '已生成草稿', cases: [
      { title: '核对协议入口', sourceId: null, sourceText: '', issue: '需要核实控件定位。', steps: [],
        notes: { coverage: ['main'], priority: 'P1', readiness: 'needs-info', source: 'fixture.png',
          preconditions: [], data: [], steps: [] } },
    ] } };
  });
  async function send(text: string, withImage: boolean) {
    const conversationId = randomUUID();
    chat.accept(chatRequestSchema.parse({ conversationId, messageId: randomUUID(), text,
      attachments: withImage ? [{ name: 'fixture.png', mimeType: 'image/png',
        content: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+kAAUAAAAASUVORK5CYII=' }] : [] }));
    for (let i = 0; i < 100 && chat.read(conversationId).messages[0].status === 'planning'; i++) await delay(10);
    return chat.read(conversationId).messages[0];
  }
  assert.equal((await send('截图里有没有「隐私政策」？', false)).status, 'needs-input');
  const answer = await send('截图里有没有「隐私政策」？', true);
  assert.equal(answer.status, 'completed');
  assert.equal(answer.reply, '能看到「隐私政策」。');
  assert.equal('document' in answer, false);
  const draft = await send('只做 OCR：帮我设计隐私协议测试用例', true);
  assert.equal(draft.status, 'completed');
  assert.ok('document' in draft && draft.document);
  assert.deepEqual(models, ['gpt-5.4-mini', 'gpt-6.1-terra']);
  assert.equal(harness.listBatches().length, 0);
});

test('an OCR request returns a single material answer without creating a case, even with a screenshot', async t => {
  const harness = new HarnessStore(':memory:');
  t.after(() => harness.close());
  const chat = new HarnessChat(':memory:', harness, async () => assert.fail('unexpected batch dispatch'));
  const previous = process.env.HARNESS_PLANNER_MODEL;
  process.env.HARNESS_PLANNER_MODEL = 'openai/offline-fixture';
  t.after(() => {
    if (previous === undefined) delete process.env.HARNESS_PLANNER_MODEL;
    else process.env.HARNESS_PLANNER_MODEL = previous;
  });
  const invoke = t.mock.method(Agent.prototype, 'generate', async function (this: Agent, messages: unknown) {
    assert.equal(this.id, 'huahuo-chat-material-reader');
    assert.match(JSON.stringify(messages), /data:image\/png;base64,/);
    return { text: '验证码登录\n手机号' };
  });
  const request = chatRequestSchema.parse({ conversationId: randomUUID(), messageId: randomUUID(), text: '只做 OCR',
    attachments: [{ name: 'fixture.png', mimeType: 'image/png',
      content: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+kAAUAAAAASUVORK5CYII=' }] });
  chat.accept(request);
  for (let i = 0; i < 100 && chat.read(request.conversationId).messages[0].status === 'planning'; i++) await delay(10);
  const result = chat.read(request.conversationId).messages[0];
  assert.equal(result.status, 'completed');
  assert.equal(result.reply, '验证码登录\n手机号');
  assert.equal('document' in result, false);
  assert.equal(invoke.mock.callCount(), 1);
  assert.equal(harness.listBatches().length, 0);
});
