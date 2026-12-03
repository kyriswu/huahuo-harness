import assert from 'node:assert/strict';
import test from 'node:test';
import { Agent } from '@mastra/core/agent';
import { adminHtml } from '../src/cloud/admin.js';
import { authoringExample, branchExample } from '../src/cloud/branch-authoring.js';
import { planChat, planChatMaterials } from '../src/cloud/chat-planner.js';
import { locatorDisplayText, readChatCaseDocument, renderChatCaseDocument } from '../src/cloud/chat-case-document.js';
import { normalizeCases } from '../src/cloud/normalize.js';
import { flowSteps } from '../src/cloud/run-flow-model.js';
import { renderBatchReport } from '../src/cloud/report.js';
import { HarnessStore } from '../src/cloud/store.js';
import { batchSchema, type JobEvent } from '../src/shared/protocol.js';

const appId = 'com.example.branch';
const device = 'a'.repeat(64);

test('the planner preserves a natural-language choice and rejects a flattened or invented branch', async t => {
  const model = process.env.HARNESS_PLANNER_MODEL;
  process.env.HARNESS_PLANNER_MODEL = 'openai/offline-chat-test';
  t.after(() => {
    if (model === undefined) delete process.env.HARNESS_PLANNER_MODEL;
    else process.env.HARNESS_PLANNER_MODEL = model;
  });
  const text = '如果页面显示「尚未绑定」，检查「添加设备」，否则在「设备已连接」时检查「查看设备」，最后都检查「设备管理」。';
  const fork = { first: '尚未绑定', second: '设备已连接', at: 0, split: 1, join: 2 };
  let branches: typeof fork[] = [fork];
  const steps = ['添加设备', '查看设备', '设备管理'].map(value => ({
    action: 'assertVisible', target: { using: 'text', value }, after: null, expectedText: null
  }));
  t.mock.method(Agent.prototype, 'generate', async () => ({ object: {
    kind: 'run', title: '测试绑定状态', reply: '检查两种状态。',
    cases: [{ title: '绑定状态', sourceText: '检查「查看设备」', sourceId: null, issue: null, steps, branches,
      notes: { coverage: ['main'], priority: 'P1', readiness: null, source: null, preconditions: [], data: [], steps: [] } }]
  } }));
  const input = { text, files: [], platform: 'android' as const, appId };
  const generated = (await planChat(input)).cases?.[0];
  assert.equal(generated?.steps[0].action, 'branch');
  assert.equal(generated.businessContext?.passCondition, '「设备管理」可见');
  for (const invalid of [[], [{ ...fork, first: '陌生页面' }], [{ ...fork, join: 3 }]]) {
    branches = invalid;
    const plan = await planChatMaterials(input, true, 'focused');
    assert.equal(plan.kind, 'needs-input');
    assert.ok(!plan.cases?.some(c => c.steps.length));
  }
});

test('the clipboard example can be pasted or uploaded with a linear case, signed and imported without inference', async t => {
  const model = t.mock.method(Agent.prototype,'generate',() => { throw Error('No model expected'); });
  const clipboard = adminHtml.split('id="chat-authoring-prompt"')[1].split('</textarea>')[0];
  assert(clipboard.includes(branchExample));
  const link = /download="分支用例示例.md" href="data:text\/markdown;charset=utf-8,([^"]+)"/.exec(adminHtml);
  assert.ok(link);
  const text = decodeURIComponent(link[1]);
  assert.equal(text, authoringExample);
  for (const platform of ['android','ios'] as const) {
    const input = { text, files:[], platform, appId };
    const pasted = await planChatMaterials(input, true, 'focused');
    const upload = await planChatMaterials({...input,text:'执行附件中的用例',files:[{status:'read',name:'用例.md',text}]},false,'focused');
    assert.deepEqual(upload.cases?.map(c=>c.steps),pasted.cases?.map(c=>c.steps));
    assert.deepEqual(pasted.cases?.map(c=>c.caseId),['HH-APP-001','HH-APP-002']);
    const unnumbered = text.replace('HH-APP-002 · ', '');
    const mixed = await planChatMaterials({...input,text:unnumbered}, false, 'focused');
    assert.deepEqual(mixed.cases?.map(c => c.title), ['打开搜索页', '按绑定状态检查设备管理']);
    assert.deepEqual(mixed.cases?.map(c => c.steps), pasted.cases?.map(c => c.steps));
    const fork = pasted.cases![1].steps[0];
    assert(fork.action==='branch');
    assert.deepEqual([locatorDisplayText(fork.target), locatorDisplayText(fork.alternative),fork.firstSteps,fork.secondSteps],['尚未绑定','设备已连接',1,1]);
    const markdown = renderChatCaseDocument({title:'首页', platform,appId,cases:pasted.cases!},'key');
    assert.match(markdown,/汇合后 · 检查是否可见/);
    assert.deepEqual(readChatCaseDocument(markdown,'key')?.cases[1].steps,pasted.cases![1].steps);
    assert.deepEqual((await normalizeCases({sourceText:text,platform,appId}))[1].steps,pasted.cases![1].steps);
    const formatted = branchExample.replaceAll('如果可见', '### 如果可见')
      .replace('汇合后：', '**汇合后**').replace('\n###', '\n来源：产品设计稿及设备管理页实现\n###');
    assert.deepEqual((await planChatMaterials({...input, text:formatted}, true, 'focused')).cases?.[0].steps, pasted.cases![1].steps);
    for (const malformed of [branchExample.replace('如果可见「设备已连接」：','否则：'), branchExample.replace('设备已连接','尚未绑定'),
      branchExample.slice(0,branchExample.indexOf('汇合后')), branchExample.replace('检查「添加设备」可见。','点击「添加设备」。')]) {
      const entry = (await planChatMaterials({...input,text:malformed},false,'focused')).cases?.[0];
      assert.ok(entry?.beforeRunIssue);
      assert.deepEqual(entry.steps,[]);
    }
  }
  assert.equal(model.mock.callCount(),0);
});

test('only a capable Runner may claim a branch; unused handoff and tap never count as execution', async () => {
  const [c]=await normalizeCases({platform:'android',appId,sourceText:branchExample});
  c.steps[1]={id:c.steps[1].id,action:'handoff',target:c.steps[1].target,prompt:'按下硬件配对键',waitMs:10000,timeoutMs:5000,verifyAction:true};
  const store=new HarnessStore(':memory:');
  try {
    store.heartbeat('mac',[{id:device,hardwareHash:device,connectionId:'fixture',platform:'android',model:'test',connection:'connected',readiness:'ready'}]);
    store.enqueueBatch(batchSchema.parse({batchId:'branches',title:'设备状态',platform:'android',appId,deviceId:device,cases:[c]}));
    assert.equal(store.claim('mac',[device],[],false,true),null);
    const claimBranch = () => store.claim('mac',[device],[],false,true,undefined,false,false,false,undefined,false,false,true,true,true);
    const claim=claimBranch();
    assert.ok(claim);
    const {job,leaseToken}=claim;
    const events:JobEvent[]=[];
    const make=(i:number, data:Partial<JobEvent>={}):JobEvent=>({sequence:i+1,kind:'step',stepId:job.steps[i].id,message:'检查页面',...data});
    const append=(event:JobEvent)=>store.appendEvent('mac',job.runId,leaseToken,event);
    assert.equal(append(make(0)),false);
    const decision=make(0,{branchPath:'second'}); assert(append(decision)); assert(append(decision)); events.push(decision);
    assert.equal(append(make(0,{branchPath:'first'})),false);
    assert.equal(append(make(1)),false);
    assert.equal(store.handoff('mac',job.runId,leaseToken,job.steps[1].id,'open'),null);
    const progress=flowSteps({job,status:'running',events},locatorDisplayText);
    assert.equal(progress.currentId,job.steps[2].id);assert.equal(progress.nodes[1].label,'本次未走');
    assert.equal(append(make(1,{completionSource:'branch-not-taken'})),true);
    assert.equal(append(make(2,{completionSource:'branch-not-taken'})),false);
    assert(append(make(2)));
    assert.equal(store.complete('mac',job.runId,leaseToken,{verdict:'passed',message:'完成'}),false);
    assert(append(make(3)));
    assert(store.complete('mac',job.runId,leaseToken,{verdict:'passed',message:'完成'}));
    const report=store.getBatch('branches',{includeRecoveryEvents:true})!;
    assert.equal(report.cases[0].run?.result?.verdict,'passed');
    const markdown=renderBatchReport(report);assert.match(markdown,/本次未走/);assert.match(markdown,/选路依据.*设备已连接/);
    const observeState = {...c, steps:c.steps.map(s => s.action === 'handoff' ? {...s, verifyAction:undefined} : s)};
    store.enqueueBatch(batchSchema.parse({batchId:'with-human',title:'本次需要人工',platform:'android',appId,deviceId:device,cases:[observeState]}));
    const next = claimBranch();
    assert.ok(next);
    const run = next.job.runId, token = next.leaseToken;
    const firstPath = make(0,{branchPath:'first'});
    assert.ok(store.appendEvent('mac',run,token,firstPath));
    const request = store.handoff('mac',run,token,job.steps[1].id,'open')?.handoff;
    assert.ok(request);
    const waiting = flowSteps({job:next.job,status:'running',events:[firstPath],handoffs:[request]});
    assert.equal(waiting.currentId, job.steps[1].id);
    assert.equal(waiting.summary, request.prompt);
    assert.equal(store.handoff('mac',run,token,job.steps[1].id,'observe')?.handoff.state,'completed');
    assert.equal(store.appendEvent('mac',run,token,make(1,{completionSource:'observed-transition'})),false);
    const done = make(1);
    const unused = make(2,{completionSource:'branch-not-taken'});
    assert.ok(store.appendEvent('mac',run,token,done));
    assert.ok(store.appendEvent('mac',run,token,unused));
    assert.equal(flowSteps({job:next.job,status:'running',events:[firstPath,done,unused]}).currentId, job.steps[3].id);
    assert.ok(store.appendEvent('mac',run,token,make(3)));
    assert.ok(store.complete('mac',run,token,{verdict:'passed',message:'公共检查已完成'}));
  } finally {store.close();}
});
