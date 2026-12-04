import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { Agent } from '@mastra/core/agent';
import { modelSafeText } from '../src/cloud/model-context.js';
import { createCaseSupervisor, setCaseSupervisor, visualNavigationInstructions } from '../src/cloud/case-supervisor.js';
import { assessDeviceScreen, assessHandoffScreen, constrainVisualDecision } from '../src/cloud/vision.js';
import { visualRequestSchema, handoffVisionRequestSchema, jobStepSchema } from '../src/shared/protocol.js';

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

test('ambiguous repeated observations can wait or request review without clicking or declaring success', async t => {
  const previous = {...process.env};
  Object.assign(process.env,{HARNESS_VISION_RECOVERY:'1',HARNESS_VISION_MODEL:'openai/fixture',OPENAI_API_KEY:'fixture'});
  const supervisor = createCaseSupervisor({model:'openai/fixture',dbPath:':memory:'});
  setCaseSupervisor(supervisor);
  t.after(() => {
    setCaseSupervisor(); supervisor.close();
    for (const key of ['HARNESS_VISION_RECOVERY','HARNESS_VISION_MODEL','OPENAI_API_KEY']) {
      if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
    }
  });
  const review = t.mock.method(supervisor,'decide', async () => 'alternative' as const);
  const visual = { decision:'wait', reason:'详情仍在加载', label:null,scene:'loading',alternative:{decision:'review',label:null} };
  let answer: object = visual;
  t.mock.method(Agent.prototype,'generate',async () => ({object:answer}));
  const step = jobStepSchema.parse({id:'details',action:'assertVisible',target:{using:'id',value:'deviceDetails'}});
  const req = visualRequestSchema.parse({protocolVersion:1,nodeId:'node',runId:'test',stepId:'details',leaseToken:'392da001-1d1b-4bae-8667-206f0c8b9409',
    kind:'missing-target',round:2,previousOutcome:'target-still-missing',screenshot:'iVBORw0KGgo='});
  const runtime = {signal:AbortSignal.timeout(1000),readNotes:async()=>({workingMemory:'',observations:''}),observationDigest:'a'.repeat(64)};
  assert.equal((await assessDeviceScreen(req,step,undefined,[],undefined,runtime)).disposition,'needs-review');
  const recorded = review.mock.calls[0].arguments[0];
  assert.ok(recorded);
  assert.equal(recorded.scene,'loading'); assert.equal(recorded.alternative,'needs-review');
  answer = {...visual,alternative:{decision:'navigate',label:'确认提交'}};
  assert.equal((await assessDeviceScreen(req,step,undefined,[],undefined,runtime)).decision,'wait');
  assert.equal(review.mock.callCount(),1);
  const handoff = jobStepSchema.parse({id:'manual',action:'handoff',target:step.target,prompt:'请查看设备指示灯。'});
  assert.ok(handoff.action === 'handoff');
  const frame = handoffVisionRequestSchema.parse({protocolVersion:1,nodeId:'node',runId:'test',leaseToken:req.leaseToken,
    stepId:'manual',deviceId:'a'.repeat(64),requestId:req.leaseToken,capturedAt:Date.now(),screenScope:'target-app-safe',screenshot:req.screenshot});
  answer = {decision:'guide',cue:'check-device',pageIndex:null,waitingPlausible:true,scene:'loading'};
  assert.equal((await assessHandoffScreen(frame,handoff,undefined,[],runtime)).decision,'guide');
  assert.equal((await assessHandoffScreen(frame,handoff,undefined,[],{...runtime,earlierSuggestions:[{cue:'check-device'}]})).decision,'wait');
  assert.equal(review.mock.calls[1].arguments[0]?.kind,'human-wait');
});

test('one conflicting observation gets one independent review before any recovery action', async t => {
  const env = {HARNESS_VISION_RECOVERY:'1', HARNESS_VISION_MODEL:'openai/fixture', OPENAI_API_KEY:'fixture'};
  for (const [key,value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const supervisor = createCaseSupervisor({model:'openai/fixture', dbPath:':memory:'});
  setCaseSupervisor(supervisor);
  t.after(() => { setCaseSupervisor(); supervisor.close(); });
  const req = visualRequestSchema.parse({protocolVersion:1,nodeId:'mac',runId:'case',stepId:'read-model',
    leaseToken:'392da001-1d1b-4bae-8667-206f0c8b9409',kind:'missing-target',round:1,
    screenshot:'iVBORw0KGgo=', navigationLabels:['设备列表']});
  const step = jobStepSchema.parse({id:req.stepId, action:'assertVisible', target:{using:'id',value:'hardware-info'}});
  const runtime = {signal:AbortSignal.timeout(4000),extendedReview:true,readNotes:async()=>({workingMemory:'',observations:''}),observationDigest:'a'.repeat(64)};
  const business = {goal:'读取指定硬件 03 的型号',passCondition:'显示 03 的型号',rules:[]};
  let primary:object = {decision:'report',reason:'没有型号',label:null,goalMismatch:true};
  let review:object = {decision:'navigate',label:'设备列表',reason:'详情是另一台设备，回到列表核对。'};
  const calls:string[] = [];
  let wall = 0;
  t.mock.method(performance, 'now', () => wall);
  t.mock.method(Agent.prototype,'generate',async function(this:Agent, messages:{content:{text?:string;image?:string}[]}[],options:{activeTools?:string[]}) {
    calls.push(this.id);
    if (this.id !== 'huahuo-step-reviewer') {
      if (this.id === 'huahuo-visual-recovery') wall += 11_500;
      return {object:primary};
    }
    assert.deepEqual(options.activeTools, []);
    assert.ok(messages[0].content.some(part => part.image === 'data:image/png;base64,' + req.screenshot));
    assert.ok(messages[0].content.some(part => part.text?.includes(business.goal)));
    return {object:review};
  });
  const assess = () => assessDeviceScreen(req,step,undefined,['设备列表'],business,runtime);
  const reviewed = await assess();
  assert.equal(reviewed.targetText,'设备列表');
  assert.match(reviewed.reason,/复核 Agent 已核对/);
  assert.deepEqual(calls,['huahuo-visual-recovery','huahuo-step-reviewer']);
  calls.length = 0;
  const legacy = await assessDeviceScreen(req,step,undefined,['设备列表'],business,{ ...runtime, extendedReview: false });
  assert.equal(legacy.disposition,'needs-review');
  assert.deepEqual(calls,['huahuo-visual-recovery']);
  review = {decision:'navigate',label:'提交',reason:'没有看到原对象。'};
  assert.equal((await assess()).disposition,'needs-review');
  review = {decision:'keep',label:null,reason:'当前在列表，未进入原来要验证的详情。'};
  const mismatch = await assess();
  assert.equal(mismatch.disposition,'assertion-review');
  assert.match(mismatch.reason,/当前在列表.*复核 Agent 已核对/);
  const before = calls.length;
  primary = {decision:'wait',reason:'页面还在加载',label:null,goalMismatch:false};
  const stillLoading = await assess();
  assert.equal(stillLoading.decision,'wait');
  assert.doesNotMatch(stillLoading.reason,/复核 Agent 已核对/);
  primary = {decision:'navigate',label:'提交',reason:'重试',goalMismatch:true};
  assert.equal((await assess()).decision,'report');
  assert.deepEqual(calls.slice(before),['huahuo-visual-recovery','huahuo-visual-recovery']);

  const manual = jobStepSchema.parse({id:'manual',action:'handoff',prompt:'请核对设备标识',completionDescription:business.passCondition,target:step.target});
  assert.ok(manual.action === 'handoff');
  const frame = handoffVisionRequestSchema.parse({protocolVersion:1, nodeId:'mac',runId:'case',stepId:'manual',
    leaseToken:req.leaseToken,deviceId:'a'.repeat(64),requestId:req.leaseToken,capturedAt:Date.now(),screenScope:'target-app-safe',
    screenshot:req.screenshot});
  primary = {decision:'wait',cue:null,pageIndex:null,goalMismatch:true};
  review = {decision:'navigate',label:'设备列表',reason:'目标编号不符。'};
  const correction = await assessHandoffScreen(frame,manual,business,['设备列表'],runtime);
  assert.ok(correction.decision === 'navigate' && correction.targetText === '设备列表');
  review = {decision:'navigate',label:'提交',reason:'不能继续核实。'};
  assert.equal((await assessHandoffScreen(frame,manual,business,['设备列表'],runtime)).decision,'guide');
  const count = calls.length;
  primary = {decision:'wait',cue:null,pageIndex:null,goalMismatch:false};
  assert.equal((await assessHandoffScreen(frame,manual,business,['设备列表'],runtime)).decision,'wait');
  assert.equal((await assessHandoffScreen(frame,{...manual,prompt:'请在手机输入验证码'},business,[],runtime)).decision,'wait');
  assert.deepEqual(calls.slice(count),['huahuo-handoff-vision']);
});

test('both visual readers can propose a screenshot tab absent from the named routes, bound to this frame', async t => {
  const env = {HARNESS_VISION_RECOVERY:'1', HARNESS_VISION_MODEL:'openai/fixture', OPENAI_API_KEY:'fixture'};
  for (const [key,value] of Object.entries(env)) {
    const previous = process.env[key]; process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const supervisor = createCaseSupervisor({model:'openai/fixture', dbPath:':memory:'});
  setCaseSupervisor(supervisor);
  t.after(() => { setCaseSupervisor(); supervisor.close(); });
  const caption = '本周展览';
  const key = 'tab:' + createHash('sha256').update(['museum','next',caption].join('\0')).digest('hex').slice(0,24);
  const req = visualRequestSchema.parse({protocolVersion:1,nodeId:'test-node',runId:'museum',stepId:'next',
    leaseToken:'392da001-1d1b-4bae-8667-206f0c8b9409',kind:'missing-target',round:1,
    screenshot:'iVBORw0KGgo=',navigationLabels:['返回',key]});
  const step = jobStepSchema.parse({id:req.stepId,action:'assertVisible',target:{using:'id',value:'exhibit-list'}});
  const runtime = {signal:AbortSignal.timeout(4000),allowLiveTabs:true,extendedReview:true,
    readNotes:async()=>({workingMemory:'',observations:''}),observationDigest:'a'.repeat(64)};
  let primaryProposesTab = false, reviewCaption = caption;
  const readers:string[] = [];
  t.mock.method(Agent.prototype,'generate',async function(this: Agent, messages:{content:{text?:string;image?:string}[]}[],
    options:{instructions?:string}) {
    readers.push(this.id);
    const text = messages[0].content[0].text!;
    const {navigationSources} = JSON.parse(text);
    assert.deepEqual(navigationSources, {namedEntrances:['返回'], observedTabCount:1});
    assert.ok(!text.includes(key) && !text.includes(caption));
    assert.ok(messages[0].content.some(part => part.image === 'data:image/png;base64,' + req.screenshot));
    const instructions = options.instructions ?? await this.getInstructions();
    assert.ok(typeof instructions === 'string' && instructions.includes(visualNavigationInstructions));
    if (this.id === 'huahuo-step-reviewer') {
      const {proposed} = JSON.parse(messages[0].content[1].text!);
      if (primaryProposesTab) assert.equal(proposed.targetText,caption);
      return { object:{decision:'navigate',label:reviewCaption,reason:'当前截图有目标页签，可以切换后核对列表。'} };
    }
    return { object:{decision:primaryProposesTab ? 'navigate' : 'report', label:primaryProposesTab ? caption : null,
      reason:'截图仍在上一个场景。',goalMismatch:true} };
  });
  const assess = () => assessDeviceScreen(req,step,undefined,[],undefined,runtime);
  assert.equal((await assess()).targetText,key);
  primaryProposesTab = true;
  assert.equal((await assess()).targetText,key);
  reviewCaption = '其他展览';
  assert.equal((await assess()).disposition,'needs-review');
  assert.deepEqual(readers,Array.from({length:3},()=>['huahuo-visual-recovery','huahuo-step-reviewer']).flat());
});
