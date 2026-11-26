import assert from 'node:assert/strict';
import test from 'node:test';
import { Agent } from '@mastra/core/agent';
import { planChat } from '../src/cloud/chat-planner.js';

const android = { platform: 'android' as const, appId: 'com.hangzhouchuda.huahuoai', files: [] };

test('an exact conversation assertion becomes a bounded native text locator without calling a model', async (context) => {
  context.mock.method(Agent.prototype, 'generate', () => { throw new Error('No model call expected'); });
  const result = await planChat({ ...android, text: '打开花火，检查登录页是否显示「手机号」' });
  assert.equal(result.kind, 'run');
  assert.deepEqual(result.cases?.[0].steps, [{
    id: 'step-1', action: 'assertVisible', timeoutMs: 5_000,
    target: { using: '-android uiautomator', value: 'new UiSelector().text("手机号");new UiSelector().description("手机号")' },
  }]);

  const iosResult = await planChat({ ...android, platform: 'ios', text: '确认「A\'s "page"」可见' });
  assert.equal(iosResult.kind, 'run');
  assert.match(iosResult.cases?.[0].steps[0].target.value ?? '', /@label=concat\('A',"'",'s "page"'\)/);
});

test('numbered independent checks stay in separate cases', async (context) => {
  context.mock.method(Agent.prototype, 'generate', () => { throw new Error('No model call expected'); });
  const result = await planChat({ ...android, text: '1. 检查「不存在」可见\n2. 检查「手机号」可见' });
  assert.equal(result.kind, 'run');
  assert.deepEqual(result.cases?.map((entry) => [entry.caseId, entry.steps.length]), [['case-1', 1], ['case-2', 1]]);
});

test('explicit navigation requires a unique label, a postcondition, and no replay', async (context) => {
  context.mock.method(Agent.prototype, 'generate', () => { throw new Error('No model call expected'); });
  const result = await planChat({ ...android, text: '点击「帮助中心」，确认「常见问题」可见' });
  assert.equal(result.kind, 'run');
  const [tap, assertion] = result.cases?.[0].steps ?? [];
  assert.equal(tap?.action, 'tap');
  if (tap?.action !== 'tap') throw new Error('Missing tap');
  assert.equal(tap.repeatSafe, false);
  assert.match(tap.target.value, /count\(.+\)=1/);
  assert.deepEqual(tap.after, assertion?.target);

  const unsafe = await planChat({ ...android, text: '点击「发送」，确认「发送成功」可见' });
  assert.equal(unsafe.kind, 'needs-input');
  assert.equal(unsafe.cases, undefined);
});

test('the model receives image data and unsupported attachment cases are retained without executable steps', async (context) => {
  const originalModel = process.env.HARNESS_PLANNER_MODEL;
  process.env.HARNESS_PLANNER_MODEL = 'openai/offline-chat-test';
  context.after(() => {
    if (originalModel === undefined) delete process.env.HARNESS_PLANNER_MODEL;
    else process.env.HARNESS_PLANNER_MODEL = originalModel;
  });
  context.mock.method(Agent.prototype, 'generate', async (messages: unknown) => {
    assert.match(JSON.stringify(messages), /data:image\/png;base64,YQ==/);
    return { object: { kind: 'run', title: '附件用例', reply: '已整理', cases: [
      { title: '已知目标', sourceText: '检查「手机号」', steps: [{
        action: 'assertVisible', target: { using: 'text', value: '手机号' }, expectedText: null, after: null,
      }], issue: null },
      { title: '不明确的目标', sourceText: '检查附近标签', steps: [{
        action: 'assertVisible', target: { using: 'id', value: 'invented-selector' }, expectedText: null, after: null,
      }], issue: null },
    ] } };
  });
  const result = await planChat({ ...android, text: '执行附件用例', files: [
    { name: '用例.txt', status: 'read', text: '检查「手机号」\n检查附近标签' },
    { name: '登录页.png', status: 'read', image: { mimeType: 'image/png', data: 'YQ==' } },
  ] });
  assert.equal(result.kind, 'run');
  assert.equal(result.cases?.[0].steps.length, 1);
  assert.equal(result.cases?.[1].steps.length, 0);
  assert.match(result.cases?.[1].beforeRunIssue ?? '', /定位符/);
});
