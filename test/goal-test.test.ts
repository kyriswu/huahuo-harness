import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Agent } from '@mastra/core/agent';
import { HarnessChat, chatRequestSchema } from '../src/cloud/chat.js';
import { isGoal } from '../src/cloud/goal-test.js';
import { HarnessStore } from '../src/cloud/store.js';
import { AppBackgrounded, GoalAndroid, mergeControlLabels, type Control } from '../src/runner/goal-android.js';

test('a local goal starts once without a draft and cannot claim a pass from a model answer alone', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'harness-goal-'));
  const env = {
    NODE_ENV: 'test', HARNESS_BIND_HOST: '127.0.0.1', HARNESS_GOAL_ANDROID: 'test-device', HARNESS_GOAL_EVIDENCE: directory,
    HARNESS_PLANNER_MODEL: 'openai/offline-test', OPENAI_API_KEY: 'offline', HUAHUO_AUTH_URL: '',
  };
  const previous = Object.entries(env).map(([key]) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  const store = new HarnessStore(':memory:');
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const text = '帮我测一下自由创作改标题会不会丢';
  assert.equal(isGoal(text), true);
  assert.equal(isGoal('你去测一下自由创作，看看有没有什么问题'), true);
  assert.equal(isGoal('看看筛选面板关掉后列表有没有变化'), true);
  assert.equal(isGoal('帮我复现重复提交'), true);
  assert.equal(isGoal('请只整理测试方案'), false);
  assert.equal(isGoal(text + '，不要执行'), false);
  assert.equal(isGoal('帮我写一个自由创作改标题的用例'), false);
  process.env.HARNESS_BIND_HOST = '0.0.0.0';
  assert.equal(isGoal(text), false);
  process.env.HARNESS_BIND_HOST = '127.0.0.1';

  const start = t.mock.method(GoalAndroid.prototype, 'start', async () => '1.0.0 (25)');
  t.mock.method(GoalAndroid.prototype, 'read', async () => [
    { label: '新建', kind: 'Button', field: false, focused: false, clickable: true, focusable: true, scrollable: false, disabled: false, bounds: [0, 0, 20, 20], x: 10, y: 10 },
  ]);
  const tap = t.mock.method(GoalAndroid.prototype, 'tap', async () => {});
  t.mock.method(Agent.prototype, 'generate', async () => ({
    text: 'return await external_phone({op:"finish",summary:"通过"});',
  }));
  const chat = new HarnessChat(':memory:', store, async () => assert.fail('Unexpected batch'));
  const input = chatRequestSchema.parse({ conversationId: randomUUID(), messageId: randomUUID(), text, attachments: [] });
  chat.accept(input);
  chat.accept(input);
  for (let i = 0; i < 100 && chat.read(input.conversationId).messages[0].status === 'planning'; i++) await delay(20);
  const message = chat.read(input.conversationId).messages[0];
  assert.equal(message.status, 'completed');
  assert.match(message.reply, /未核实/);
  assert.equal('document' in message, false);
  assert.equal(start.mock.callCount(), 1);
  assert.equal(tap.mock.callCount(), 0);
  assert.equal(store.listBatches().length, 0);

  // A changing banner must not invalidate an unrelated button. A stale
  // reference must not cause another tap after the page has changed.
  let reads = 0;
  const control = { kind: 'Button', field: false, focused: false, clickable: true, focusable: true,
    scrollable: false, disabled: false, bounds: [0, 0, 20, 20], x: 10, y: 10 };
  t.mock.restoreAll();
  t.mock.method(GoalAndroid.prototype, 'start', async () => '1.0.0 (25)');
  t.mock.method(GoalAndroid.prototype, 'read', async () => [
    { ...control, label: ++reads >= 3 ? '待处理' : '状态' },
    { ...control, label: '轮播' + reads, bounds: [30, 0, 60, 20], x: 45 },
  ]);
  const click = t.mock.method(GoalAndroid.prototype, 'tap', async () => {});
  t.mock.method(GoalAndroid.prototype, 'screenshot', async () => {});
  t.mock.method(Agent.prototype, 'generate', async () => ({
    text: 'await external_phone({op:"tap",id:"1.1"}); await external_phone({op:"tap",id:"1.1"});' +
      'await external_phone({op:"check",match:"present",expected:"已完成",reason:"核对状态"});' +
      'return await external_phone({op:"finish",summary:"仍在等待"});',
  }));
  const other = { ...input, messageId: randomUUID(), text: '帮我看看状态有没有变成已完成' };
  chat.accept(other);
  for (let i = 0; i < 100 && chat.read(input.conversationId).messages.at(-1)?.status === 'planning'; i++) await delay(20);
  const result = chat.read(input.conversationId).messages.at(-1)!;
  assert.equal(click.mock.callCount(), 1);
  assert.match(result.reply, /页面编号已过期/);
  assert.match(result.reply, /差异.*预期 已完成.*实际 当前画面未见/);
  assert.equal(store.listBatches().length, 0);

  // The model's program resolves the next button after the first tap.
  let stage = 0;
  t.mock.restoreAll();
  t.mock.method(GoalAndroid.prototype, 'start', async () => '1.0.0 (25)');
  const reading = t.mock.method(GoalAndroid.prototype, 'read', async () => [
    { ...control, label: ['入口', '下一页', '已完成'][stage] },
  ]);
  t.mock.method(GoalAndroid.prototype, 'tap', async () => { stage++; });
  t.mock.method(GoalAndroid.prototype, 'screenshot', async () => {});
  t.mock.method(Agent.prototype, 'generate', async () => ({
    text: 'await test("进入页面","检查入口"); await go("入口","下一页");' +
      'await check("已完成","核对终点"); await done("到达终点");',
  }));
  const third = { ...input, messageId: randomUUID(), text: '你去测一下流程能否完成' };
  chat.accept(third);
  for (let i = 0; i < 100 && chat.read(input.conversationId).messages.at(-1)?.status === 'planning'; i++) await delay(20);
  const finished = chat.read(input.conversationId).messages.at(-1)!;
  assert.equal(stage, 2);
  assert.equal(reading.mock.callCount(), 3);
  assert.match(finished.reply, /进入页面 · 现场 .*符合/);
  assert.match(finished.reply, /模型 1 轮 · 真机操作 2 次/);

  // Lose the foreground before the next action, then resume the same
  // message. Never replay a confirmed operation or reuse an old control ID.
  t.mock.restoreAll();
  let interrupted = true;
  let calls = 0;
  t.mock.method(GoalAndroid.prototype, 'start', async () => '1.0.0 (25)');
  t.mock.method(GoalAndroid.prototype, 'read', async () => {
    if (interrupted && ++calls > 1) throw new AppBackgrounded();
    return [{ ...control, label: calls > 2 ? '已恢复' : '继续' }];
  });
  t.mock.method(GoalAndroid.prototype, 'foreground', async () => { throw new Error('无法返回前台'); });
  t.mock.method(GoalAndroid.prototype, 'screenshot', async () => {});
  const resumedTap = t.mock.method(GoalAndroid.prototype, 'tap', async () => { calls++; });
  const programs = [
    'await test("恢复","保留原现场"); await check("继续","操作前"); await wait(); await tap("继续");',
    'await tap("继续"); await check("已恢复","恢复后"); await done("已恢复");',
  ];
  t.mock.method(Agent.prototype, 'generate', async () => ({ text: programs.shift() }));
  const fourth = { ...input, messageId: randomUUID(), text: '检查中断后恢复' };
  chat.accept(fourth);
  for (let i = 0; i < 100 && chat.read(input.conversationId).messages.at(-1)?.status === 'planning'; i++) await delay(20);
  assert.match(chat.read(input.conversationId).messages.at(-1)!.reply, /中断/);
  assert.equal(resumedTap.mock.callCount(), 0);
  interrupted = false;
  chat.resumeGoal(input.conversationId, fourth.messageId);
  for (let i = 0; i < 100 && chat.read(input.conversationId).messages.at(-1)?.status === 'planning'; i++) await delay(20);
  const resumed = chat.read(input.conversationId).messages.at(-1)!;
  assert.equal(resumedTap.mock.callCount(), 1);
  assert.match(resumed.reply, /已核对 2 项/);
  assert.match(resumed.reply, /模型 2 轮 · 真机操作 1 次/);
  assert.match(resumed.reply, /操作前/);
  assert.match(resumed.reply, /恢复后/);
  assert.throws(() => chat.resumeGoal(input.conversationId, fourth.messageId));
});

test('a shared tooltip labels only one unambiguous button at the same bounds', () => {
  const button: Control = { kind: 'Button', label: '', field: false, focused: false, clickable: true, focusable: true,
    scrollable: false, disabled: false, bounds: [10, 20, 50, 60], x: 30, y: 40 };
  const tooltip = { ...button, kind: 'View', clickable: false, label: '操作' };
  assert.deepEqual(mergeControlLabels([tooltip, button]), [{ ...button, label: '操作' }]);
  assert.deepEqual(mergeControlLabels([tooltip, button, button]), [tooltip, button, button]);
  const other = { ...tooltip, bounds: [10, 20, 51, 60] };
  assert.deepEqual(mergeControlLabels([other, button]), [other, button]);
});
