import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Agent } from '@mastra/core/agent';
import { modelSafeText } from '../src/cloud/model-context.js';
import { assessDeviceScreen, constrainVisualDecision } from '../src/cloud/vision.js';
import { visualRequestSchema, jobStepSchema } from '../src/shared/protocol.js';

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
