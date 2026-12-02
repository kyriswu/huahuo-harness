import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { jobSchema } from '../src/shared/protocol.js';
import { HarnessStore } from '../src/cloud/store.js';
import { delegateFieldQuestion, fieldGuidance, observationBrief, observationInput, type FieldContext } from '../src/cloud/handoff-guidance.js';
import type { LanguageModelV2, LanguageModelV2CallOptions, LanguageModelV2StreamPart } from '@ai-sdk/provider-v5';

const business = { goal: '首次绑定 03 号硬件', passCondition: '看到已分配的 03 号设备信息', rules: [
  { source: '03 号型号说明', text: '该型号常亮表示已连接；配对期间闪烁。' },
] };
const step = { id: 'pair', action: 'handoff', prompt: '请观察 03 号硬件的指示灯。', completionDescription: '手机显示 03 号设备信息',
  target: { using: 'accessibility id', value: 'fixture-03' }, waitMs: 3000, timeoutMs: 1000 } as const;
const context: FieldContext = { request: { requestId: randomUUID(), runId: 'run', caseId: 'ble', stepId: step.id, deviceId: 'c'.repeat(64),
  prompt: step.prompt, state: 'waiting', expiresAt: 4000 }, business, step, prompt: step.prompt, events: [], observations: [], active: true };

test('the feedback coach uses the current case, sourced rule, allowed evidence, and previous turns', async () => {
  const selected = await fieldGuidance({ ...context,
    events: [{ kind: 'warning', stepId: 'pair', sequence: 1, message: 'do-not-send-raw-event' }],
    observations: [{ turnId: randomUUID(), note: '手机扫描页已打开', guidance: '观察灯的状态。', createdAt: 10 }],
  }, '灯一直亮', async input => {
    assert.equal(input.goal, business.goal);
    assert.equal(input.passCondition, business.passCondition);
    assert.equal(input.approvedPrompt, step.prompt);
    assert.equal(input.latestEvent, '已记录一条运行告警');
    assert.equal(input.note, '灯一直亮');
    assert.equal(input.recent[0].note, '手机扫描页已打开');
    assert.deepEqual(input.rules, business.rules);
    assert.doesNotMatch(JSON.stringify(input), /do-not-send-raw-event|fixture-03/);
    return { question: 'indicator', ruleIndex: 0 };
  });
  assert.ok(selected.includes(business.rules[0].text));
  assert.match(selected, /手机扫描页/);
  const ambiguous = await fieldGuidance(context, '现在有两台同名设备', async () => { throw Error('unexpected model call'); });
  assert.match(ambiguous, /唯一标识/);
  assert.doesNotMatch(ambiguous, /该型号常亮|选第一/);
  const missing = await fieldGuidance({ ...context, business: undefined }, '灯一直亮');
  assert.match(missing, /资料不足/);
  const ordinary: FieldContext = { ...context, business: undefined, step: { id: 'original', action: 'assertText',
    target: step.target, expectedText: 'private original assertion', timeoutMs: 1000 }, prompt: '请本人核对面容提示。' };
  assert.match((await fieldGuidance(ordinary, '手机提示人脸识别')), /本人在测试手机/);
  assert.equal(observationBrief(ordinary).completion, '原步骤指定的控件显示预期文字。');
  for (const note of ['4111 1111 1111 1111', '密码：secret', '验证码 324455', '540121']) {
    assert.equal(observationInput.safeParse({ turnId: randomUUID(), note }).success, false);
  }
  assert.equal(observationInput.safeParse({ turnId: randomUUID(), note: '03 号灯亮，手机显示验证码页面' }).success, true);
});

test('Mastra delegates the isolated checkpoint and accepts only the child’s typed question', async () => {
  const invoked: string[] = [];
  const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
  function answer(options: LanguageModelV2CallOptions, expectedTool: string) {
    const name = options.tools?.find(tool => tool.type === 'function')?.name;
    assert.ok(name);
    assert.equal(name, expectedTool);
    invoked.push(name);
    const prompt = JSON.stringify(options.prompt);
    let args: object;
    if (name === 'agent-fieldCoach') {
      assert.doesNotMatch(prompt, /灯一直亮|03 号硬件/);
      args = { prompt: 'untrusted replacement prompt to discard' };
    } else {
      assert.equal(name, 'choose');
      assert.match(prompt, /灯一直亮/);
      assert.ok(prompt.includes(context.request.requestId));
      assert.doesNotMatch(prompt, /untrusted replacement prompt to discard/);
      args = { question: 'indicator', ruleIndex: 0 };
    }
    return { type: 'tool-call' as const, toolCallId: randomUUID(), toolName: name, input: JSON.stringify(args) };
  }
  const model = (expectedTool: string): LanguageModelV2 => ({
    provider: 'fixture', modelId: expectedTool, specificationVersion: 'v2', supportedUrls: {},
    async doGenerate(options) { return { content: [answer(options, expectedTool)], warnings: [], usage, finishReason: 'tool-calls' }; },
    async doStream(options) {
      const call = answer(options, expectedTool);
      return { stream: new ReadableStream<LanguageModelV2StreamPart>({ start(controller) {
        controller.enqueue({ type: 'stream-start', warnings: [] });
        controller.enqueue(call);
        controller.enqueue({ type: 'finish', usage, finishReason: 'tool-calls' });
        controller.close();
      } }) };
    },
  });
  const result = await fieldGuidance(context, '灯一直亮', input =>
    delegateFieldQuestion(input, model('choose'), model('agent-fieldCoach')));
  assert.deepEqual(invoked, ['agent-fieldCoach', 'choose']);
  assert.ok(result.includes(business.rules[0].text));
});

test('field notes survive restart, stay within one handoff, and cannot outlive phone proof or the deadline', t => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-field-observation-'));
  const path = join(dir, 'fixture.sqlite');
  let now = 1000;
  const open = () => new HarnessStore(path, { now: () => now });
  let store = open();
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const hash = 'c'.repeat(64);
  store.heartbeat('mac', [{ id: hash, hardwareHash: hash, connectionId: 'usb', platform: 'android',
    model: 'Test phone', connection: 'connected', readiness: 'ready' }]);
  const job = jobSchema.parse({ runId: 'run', caseId: 'ble', platform: 'android', deviceId: hash,
    appId: 'example.app', caseVersion: '1', policyVersion: '1', recovery: {}, businessContext: business, steps: [step, { ...step, id: 'reconnect' }] });
  store.enqueue(job);
  const claim = store.claim('mac', [hash], [], false, true)!;
  const exchange = (stepId: string, mode: 'open' | 'observe') => store.handoff('mac', job.runId, claim.leaseToken, stepId, mode)!.handoff;
  const handoff = exchange('pair', 'open');
  const id = handoff.requestId, one = randomUUID(), two = randomUUID();
  assert.deepEqual(store.handoffObservationContext(id)?.business, business);
  const first = store.saveHandoffObservation(id, 0, one, '灯常亮', '查看手机扫描结果。')!;
  assert.equal(first.active, true);
  assert.equal(store.saveHandoffObservation(id, 0, one, '灯常亮', '不同的重试输出')!.observations[0].guidance, '查看手机扫描结果。');
  assert.throws(() => store.saveHandoffObservation(id, 0, one, '篡改旧回复', '不应保存'), /内容已变化/);
  assert.throws(() => store.saveHandoffObservation(id, 0, two, '新情况', '过时的决定'), /已有新的/);
  store.close(); store = open();
  const waiting = store.handoffObservationContext(id)!;
  assert.deepEqual(waiting.observations.map(item => ({ ...item })), first.observations);
  assert.equal(exchange('pair', 'open').expiresAt, handoff.expiresAt);
  assert.equal(store.replyToHandoff(id, { decision: 'recheck' }, 'feishu')?.state, 'waiting');
  assert.equal(store.saveHandoffObservation(id, 1, two, '现在有两台同名设备', '核对唯一标识')?.observations.length, 2);
  assert.equal(store.complete('mac', job.runId, claim.leaseToken, { verdict: 'passed', message: 'premature' }), false);
  exchange('pair', 'observe');
  assert.throws(() => store.saveHandoffObservation(id, 2, randomUUID(), '过期现场', '不应保存'), /停止接收/);
  assert.equal(store.saveHandoffObservation(id, 0, one, '灯常亮', '重试')?.active, false);
  const next = exchange('reconnect', 'open').requestId;
  assert.deepEqual(store.handoffObservationContext(next)?.observations, []);
  now += step.waitMs;
  assert.throws(() => store.saveHandoffObservation(next, 0, randomUUID(), '晚了', '不应保存'), /停止接收/);
});
