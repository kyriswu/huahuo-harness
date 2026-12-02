import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Agent } from '@mastra/core/agent';
import { modelSafeText } from '../src/cloud/model-context.js';
import { assessDeviceScreen, constrainVisualDecision } from '../src/cloud/vision.js';
import { visualRequestSchema, jobStepSchema } from '../src/shared/protocol.js';

test('visual reports distinguish a concrete pairing cue from evidence for later review', async (t) => {
  for (const [key, value] of Object.entries({ HARNESS_VISION_RECOVERY: '1', HARNESS_VISION_MODEL: 'openai/offline-test', OPENAI_API_KEY: 'fixture' })) {
    const previous = process.env[key]; process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const request = visualRequestSchema.parse({ protocolVersion: 1, nodeId: 'fixture', runId: 'case', leaseToken: '392da001-1d1b-4bae-a731-afccd3137132',
    stepId: 'connected', kind: 'missing-target', screenshot: 'iVBORw0KGgo=', round: 1 });
  const step = jobStepSchema.parse({ action: 'assertText', id: 'connected', target: { using: 'id', value: 'status' }, expectedText: '03 号硬件已连接' });
  let decision = 'handoff';
  let label: string | null = 'pairing-button';
  let reason = '请测试员按一下硬件配对键。';
  t.mock.method(Agent.prototype, 'generate', async () => ({ object: { decision, reason, label } }));
  assert.deepEqual(await assessDeviceScreen(request, step), { decision: 'report', reason, disposition: 'pairing-button' });
  for (const unrelated of [
    { action: 'tap', id: 'pair-submit', target: { using: 'id', value: 'submit' } },
    { action: 'assertVisible', id: 'invoice', target: { using: 'id', value: 'receipt' } },
  ]) {
    assert.equal((await assessDeviceScreen(request, jobStepSchema.parse(unrelated))).disposition, 'needs-review');
  }
  const modelPage = jobStepSchema.parse({ action: 'assertVisible', id: 'model', target: { using: 'id', value: 'model-info' } });
  const rule = (text: string) => ({ goal: '核对型号', passCondition: '显示指定型号', rules: [{ source: '用例适用的说明书', text }] });
  assert.equal((await assessDeviceScreen(request, modelPage, undefined, undefined, rule('检查型号前，短按一次配对键。'))).disposition, 'pairing-button');
  assert.equal((await assessDeviceScreen(request, modelPage, undefined, undefined, rule('禁止按下配对键。'))).disposition, 'needs-review');
  const prohibited = { ...rule('本轮禁止按配对键。'), goal: '核对已配对设备型号' };
  assert.equal((await assessDeviceScreen(request, modelPage, undefined, undefined, prohibited)).disposition, 'needs-review');
  label = 'factory-reset';
  assert.equal((await assessDeviceScreen(request, step)).disposition, 'needs-review');
  decision = 'review'; label = null; reason = '证据不足，当前页面没有可核对的设备型号。';
  assert.deepEqual(await assessDeviceScreen(request, step), { decision: 'report', reason, disposition: 'needs-review' });
  decision = 'report';
  assert.equal((await assessDeviceScreen(request, step)).disposition, 'needs-review');
  reason = '当前没有可执行的现场动作。';
  assert.equal((await assessDeviceScreen(request, step)).disposition, 'needs-review');
  reason = '请测试员按一下硬件配对键';
  assert.deepEqual(await assessDeviceScreen(request, step), { decision: 'report', reason, disposition: 'pairing-button' });
  assert.equal((await assessDeviceScreen(request, modelPage, undefined, undefined, prohibited)).disposition, 'needs-review');
  for (const other of ['请测试员不要按一下硬件配对键。', '页面引用了“请测试员按一下硬件配对键”。', '请测试员按一下硬件配对键，再恢复出厂设置。']) {
    reason = other;
    assert.notEqual((await assessDeviceScreen(request, step)).disposition, 'pairing-button');
  }
  reason = '目标控件在已读取的页面中缺失。';
  assert.deepEqual(await assessDeviceScreen(request, step), { decision: 'report', reason });
});

test('vision receives the approved goal, sourced rule, pass condition and current observation without leaking test credentials', async (t) => {
  const env = { HARNESS_VISION_RECOVERY:'1', HARNESS_VISION_MODEL:'openai/offline-test', OPENAI_API_KEY:'offline-fixture' };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key]; process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const request = visualRequestSchema.parse({ protocolVersion:1, nodeId:'fixture', runId:'case-a', leaseToken:'392da001-1d1b-4bae-a731-afccd3137132',
    stepId:'voice', kind:'missing-target', screenshot:'iVBORw0KGgo=', round:1 });
  const step = jobStepSchema.parse({ action:'assertVisible',id:'voice',target:{using:'id', value:'delivery'} });
  const intercepted = t.mock.method(Agent.prototype,'generate', async (messages: unknown) => {
    const input = JSON.stringify(messages);
    for (const expected of ['有效会员发送语音', '收到语音回执', '会员规范 03', '有效会员可用语音', 'data:image/png;base64,', 'delivery']) assert.ok(input.includes(expected), expected);
    assert.doesNotMatch(input, /13912345678|fixture-password/);
    return { object:{decision:'report',reason:'需核对账号权益',label:null} };
  });
  const result = await assessDeviceScreen(request,step,undefined,undefined,{
    goal:'有效会员发送语音，账号：13912345678', passCondition:'收到语音回执',
    rules:[{source:'会员规范 03', text:'有效会员可用语音，密码：fixture-password'}],
  });
  assert.equal(result.decision,'report');
  assert.equal(intercepted.mock.callCount(),1);
  const modal = { ...request, kind:'unexpected-alert' as const, alertText:'请开通会员', buttons:['关闭'] };
  assert.deepEqual(constrainVisualDecision(modal, {decision:'dismiss',buttonLabel:'关闭',reason:'关掉试试'}).decision, 'report');
  assert.ok(!modelSafeText('password is test-user-secret').includes('test-user-secret'));
  assert.equal(modelSafeText('短按 03 号硬件的配对键'), '短按 03 号硬件的配对键');
});

test('a late visual answer cannot start a new durable branch after the shared observation deadline', async (t) => {
  const previous = [process.env.HARNESS_VISION_RECOVERY, process.env.HARNESS_VISION_MODEL, process.env.OPENAI_API_KEY];
  Object.assign(process.env, {HARNESS_VISION_RECOVERY:'1',HARNESS_VISION_MODEL:'openai/offline-test',OPENAI_API_KEY:'offline-fixture'});
  t.after(() => ['HARNESS_VISION_RECOVERY','HARNESS_VISION_MODEL','OPENAI_API_KEY'].forEach((key,i) => {
    if (previous[i] === undefined) delete process.env[key]; else process.env[key] = previous[i];
  }));
  const deadline = new AbortController();
  const step = jobStepSchema.parse({ action:'assertVisible', id:'target',target:{using:'id',value:'page'} });
  const request = visualRequestSchema.parse({ protocolVersion:1, nodeId:'fixture', runId:'case-b', leaseToken:'392da001-1d1b-4bae-8667-206f0c8b9409',
    stepId:'target', kind:'missing-target', round:2, previousOutcome:'target-still-missing',navigationLabels:['返回'],screenshot:'iVBORw0KGgo=' });
  const generate = t.mock.method(Agent.prototype,'generate', async (messages: { content:{text:string}[] }[], options: {abortSignal:AbortSignal}) => {
    const input = JSON.parse(messages[0].content[0].text);
    assert.equal(input.caseNotes.observations,'上一步的设备观察');
    assert.equal(options.abortSignal,deadline.signal);
    deadline.abort();
    return {object:{decision:'wait',reason:'稍候',label:null,alternative:{decision:'navigate',label:'返回'}}};
  });
  await assert.rejects(assessDeviceScreen(request,step,undefined,undefined,undefined,{
    signal: deadline.signal, observationDigest:'a'.repeat(64), readNotes: async () => ({workingMemory:'步骤 1',observations:'上一步的设备观察'}),
  }), { name:'Error', message:'截图辅助调用未完成。' });
  assert.equal(generate.mock.callCount(),1);
});
