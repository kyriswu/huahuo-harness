import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Agent } from '@mastra/core/agent';
import { HarnessChat, chatRequestSchema } from '../src/cloud/chat.js';
import { HarnessStore } from '../src/cloud/store.js';
import { startGoal } from '../src/cloud/goal/runtime.js';
import { exchange, exchangeSchema } from '../src/cloud/goal/transport.js';

test('one message runs through the goal lease, Code Mode, a changed window and the final report', async t => {
  const device = 'a'.repeat(64), nodeId = 'mac', connectionId = 'phone';
  const env = { HARNESS_GOAL_DEVICE:device, HARNESS_GOAL_PLATFORM:'ios', HARNESS_BIND_HOST:'127.0.0.1',
    HUAHUO_AUTH_URL:'', HARNESS_PLANNER_MODEL:'openai/offline', OPENAI_API_KEY:'offline' };
  const old = new Map(Object.keys(env).map(key=>[key,process.env[key]]));
  Object.assign(process.env,env);
  const store = new HarnessStore(':memory:');
  t.after(()=>{store.close();for(const [key,val] of old) {
    if(val===undefined) delete process.env[key];
    else process.env[key]=val;
  }});
  const chat = new HarnessChat(':memory:',store,async()=>assert.fail('unexpected case'));
  const message = chatRequestSchema.parse({conversationId:randomUUID(),messageId:randomUUID(),
    text:'你去测一下筛选，看看有没有什么问题',attachments:[]});
  const id=message.messageId;
  chat.accept(message);
  chat.accept(message);
  store.heartbeat(nodeId,[{id:device,hardwareHash:device,connectionId,platform:'ios',model:'iPhone',
    connection:'connected',readiness:'ready'}]);
  const offer=store.claim(nodeId,[device],[],false,false,undefined,false,false,false,{[device]:randomUUID()},
    false,false,false,false,false,false,device)!;
  const grant=store.acceptClaim(nodeId,id,device,connectionId,offer.leaseToken);
  assert.ok(grant && typeof grant==='object');
  const programs=[
    'await test("筛选","面板能否打开"); await tap("筛选");',
    'await tap("其他入口"); await check("面板","面板打开"); await done("全通过");',
  ];
  let outage=true;
  t.mock.method(Agent.prototype,'generate',async()=>{
    if (outage) {
      outage=false;
      throw new Error('HTTP 500: Responses API returned no output');
    }
    return {text:programs.shift()};
  });
  let seq=0, frame=1, label='筛选';
  const steps:string[]=[];
  const started=Date.now();
  while(Date.now()-started<8000) {
    const input = exchangeSchema.parse({nodeId,runId:id,leaseToken:grant.leaseToken,hardwareHash:device,connectionId,protocolVersion:1,
      receipt:{seq,frame,version:'1',items:[{id:frame+'.1',label,kind:'Button',tap:true,bounds:[1,2,3,4]}],
        ...(seq===1?{error:'现场变化'}:seq===2?{applied:true}:{})}});
    const result = exchange(store.goals,input);
    assert.ok(result);
    if ('stop' in result) break;
    startGoal(store.goals,id);
    if (result.action) {
      assert.equal(result.action.id,frame+'.1');
      steps.push(label);
      seq++;
      frame++;
      label=seq===1?'其他入口':'面板';
    }
    await delay(25);
  }
  assert.deepEqual(steps,['筛选','其他入口']);
  assert.equal(store.goals.load(id)?.state.status,'stopping');
  assert.ok(store.finishGoal(nodeId,id,grant.leaseToken,false));
  const result=chat.read(message.conversationId).messages[0];
  assert.equal(result.status,'completed');
  assert.match(result.reply,/面板打开/);
  assert.match(result.reply,/保留现场重试/);
  assert.doesNotMatch(result.reply,/全通过/);
});
