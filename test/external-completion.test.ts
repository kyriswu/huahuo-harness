import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Agent } from '@mastra/core/agent';
import { HarnessChat, chatRequestSchema } from '../src/cloud/chat.js';
import { planChatMaterials } from '../src/cloud/chat-planner.js';
import { caseReportEvidence } from '../src/cloud/report.js';
import { HarnessStore } from '../src/cloud/store.js';
import { normalizeCases } from '../src/cloud/normalize.js';
import { batchCaseSchema, batchSchema, jobSchema, jobEventSchema, type JobEvent } from '../src/shared/protocol.js';

const appId = 'com.example.fixture';
const id = (value: string) => ({ using: 'id' as const, value });
const handoff = { id: 'human', action: 'handoff', prompt: '请核对测试用户', target: id('verified_user') };
const click = (n: number) => ({ id: 'step-' + n, action: 'tap', target: id('save_item' + n), after: id('saved' + n),
  externalCompletion: { mode: 'state-only', surface: id('screen_profile') } });
const literal = '等待人工「核对测试用户」直到出现「账号已核对」（id: verified_user）\n只验结果：在「资料页」（id: screen_profile），若已显示「头像已保存」（id: avatar_saved）就继续，原操作为点击「保存头像」（id: save_avatar）';
const device = 'a'.repeat(64);
const batch = { batchId: 'batch', title: '资料状态', platform: 'android', appId, deviceId: device };

test('external-completion signs independent, owned IDs only for up to three state-only steps after a manual checkpoint', () => {
  assert.ok(batchSchema.safeParse({ ...batch, cases: [{ caseId: 'case', steps: [handoff, click(1), click(2), click(3)] }] }).success);
  const cases = [
    [click(1)], [handoff, click(1), click(2), click(3), click(4)],
    [handoff, { ...click(1), after: id(appId + ':id/verified_user') }],
    [handoff, { ...click(1), after: id('screen_profile') }], [handoff, { ...click(1), after: undefined }],
    [handoff, click(1), { ...click(2), after: id(appId + ':id/saved1') }],
    [handoff, click(1), { ...click(2), target: id('saved1') }],
    [handoff, { ...click(1), after: id('com.other:id/observed') }],
    [handoff, { ...click(1), target: id('confirm_payment') }],
    [handoff, { ...click(1), externalCompletion: { mode: 'state-only', surface: { using: 'xpath', value: '//*' } } }],
    [handoff, { ...click(1), externalCompletion: undefined }, click(2)],
    [handoff, click(1), { ...click(2), externalCompletion: { mode: 'state-only', surface: id('different') } }],
  ];
  for (const steps of cases) {
    assert.ok(!batchSchema.safeParse({ ...batch, cases: [{caseId:'case',steps}] }).success, JSON.stringify(steps));
    assert.ok(!jobSchema.safeParse({ runId:'r',caseId:'case',caseVersion:'1',policyVersion:'1',recovery:{},platform:'android',appId, steps }).success);
  }
  assert.ok(!batchSchema.safeParse({ ...batch, platform:'ios', cases:[{caseId:'case',steps:[handoff,{...click(1),after:id(appId+':id/saved')}]}] }).success);
  assert.ok(!batchCaseSchema.safeParse({caseId:'case',title:'测试点击顺序',steps:[handoff,click(1)]}).success);
  assert.ok(!jobEventSchema.safeParse({sequence:1,kind:'warning',stepId:'s',message:'x',completionSource:'observed-state'}).success);
});

test('pasteable Markdown, attachment rows and exact labels resolve without model inference, unsupported intent stays pending', async t => {
  const model = t.mock.method(Agent.prototype, 'generate', () => { throw new Error('Structured intent must not use inference'); });
  const screenMap = '「账号已核对」= id: verified_user\n「资料页」= id: screen_profile\n「头像已保存」= id: avatar_saved\n「保存头像」= id: save_avatar';
  const named = literal.replace(/（id: [\w]+）/g, '');
  const input = { files:[], platform:'android' as const, appId, text:named, screenMap };
  const plan = await planChatMaterials(input, true, 'focused');
  const fromFile = await planChatMaterials({...input,text:'生成文档'},true,'focused',[{id:'a',title:'资料核对',text:named,sourceName:'资料用例.xlsx'}]);
  const [imported] = await normalizeCases({appId,platform:'android',sourceText:'# 资料\n'+literal});
  for (const entry of [plan.cases?.[0], fromFile.cases?.[0], imported]) {
    const step=entry?.steps[1];
    assert.ok(step?.action==='tap'); assert.equal(step.externalCompletion?.surface.value,'screen_profile');
    assert.equal(step.after?.value,'avatar_saved');
  }
  for (const text of [named.replace('头像已保存','未知结果'), literal+'\n测试目标：必须由测试员亲自点击保存头像', literal+'\n然后发布这条记录']) {
    const blocked = await planChatMaterials({...input,text},true,'focused');
    assert.ok(!blocked.cases?.some(c=>c.steps.length));
  }
  assert.equal(model.mock.callCount(),0);
});

test('confirmed chat document gates old Runner claims and reports observed state separately from an executed tap', async () => {
  const store = new HarnessStore(':memory:');
  try {
    store.heartbeat('mac',[{id:device,hardwareHash:device,connectionId:'fixture',platform:'android',model:'Test',connection:'connected',readiness:'ready'}]);
    const chat = new HarnessChat(':memory:',store,async batch=>{ store.enqueueBatch(batch); });
    const conversationId=randomUUID(), messageId=randomUUID();
    const settled = async () => {
      for(let i=0;i<100;i++){const m=chat.read(conversationId)?.messages.at(-1);if(m&&m.status!=='planning')return m; await delay(10);}
      throw Error('draft processing timed out');
    };
    chat.accept(chatRequestSchema.parse({conversationId,messageId,text:literal,attachments:[]}));
    const draft=await settled();
    assert.ok('canRunDocument' in draft && draft.canRunDocument && draft.document?.includes('只验结果，无法确认时暂停'));
    assert.equal(store.listBatches().length,0);
    chat.accept(chatRequestSchema.parse({conversationId,messageId:randomUUID(),text:'',attachments:[],runDocumentFrom:messageId}));
    assert.equal((await settled()).status,'queued');
    assert.equal(store.claim('mac',[device],[],false,true),null);
    const claimed=store.claim('mac',[device],[],false,true,undefined,false,false,true);
    assert.ok(claimed);
    const {job,leaseToken}=claimed;
    const first=job.steps[0].id, second=job.steps[1].id;
    const fromState:JobEvent={kind:'step',sequence:2,stepId:second,message:'手机已具备结果',completionSource:'observed-state'};
    assert.equal(store.appendEvent('mac',job.runId,leaseToken,fromState),false);
    assert.ok(store.handoff('mac',job.runId,leaseToken,first,'observe'));
    assert.equal(store.appendEvent('mac',job.runId,leaseToken,{kind:'step',sequence:1,stepId:first,message:'人工操作完成'}),true);
    assert.equal(store.appendEvent('mac',job.runId,leaseToken,fromState),true);
    assert.equal(store.appendEvent('mac',job.runId,leaseToken,fromState),true);
    const entry=store.getBatch(store.listBatches()[0].batchId,{includeRecoveryEvents:true})!.cases[0];
    const actual=caseReportEvidence(entry).receipts[2];
    assert.ok(actual.some(item=>item.value.includes('只读核实')));
    const afterTap=caseReportEvidence({...entry,recoveryEvents:[{...fromState,completionSource:undefined}]}).receipts[2];
    assert.ok(afterTap.some(item=>item.value.includes('原定点击')));
  } finally {store.close();}
});
