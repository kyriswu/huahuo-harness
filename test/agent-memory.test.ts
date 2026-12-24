import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { LibSQLStore } from '@mastra/libsql';
import type { LanguageModelV2, LanguageModelV2StreamPart } from '@ai-sdk/provider-v5';
import { CaseAgentMemory } from '../src/cloud/agent-memory.js';

const usage = { inputTokens: 10, outputTokens: 8, totalTokens: 18 };
function observer(calls: string[], gate?: Promise<void>): LanguageModelV2 {
  const text = '<observations>\nDate: 2026-11-29\n- 🔴 (10:00) 等待本人在设备上操作。\n</observations>';
  return {
    provider: 'local-test-fixture', modelId: 'observer', specificationVersion: 'v2', supportedUrls: {},
    async doGenerate(options) {
      calls.push(JSON.stringify(options.prompt));
      await gate;
      return {content: [{type:'text',text}], usage, warnings:[], finishReason:'stop'};
    },
    async doStream(options) {
      calls.push(JSON.stringify(options.prompt));
      await gate;
      return {stream:new ReadableStream<LanguageModelV2StreamPart>({start(controller) {
        controller.enqueue({type:'stream-start',warnings:[]});
        controller.enqueue({type:'text-start',id:'obs'});
        controller.enqueue({type:'text-delta',id:'obs',delta:text});
        controller.enqueue({type:'text-end',id:'obs'});
        controller.enqueue({type:'finish',usage,finishReason:'stop'});
        controller.close();
      }})};
    },
  };
}

test('native working memory survives file reopen, isolates each run and de-duplicates receipts', async t => {
  const root = mkdtempSync(join(tmpdir(),'hh-mastra-case-'));
  const url = 'file:' + join(root,'fixture.sqlite');
  let store = new LibSQLStore({id:'case-test',url});
  t.after(async()=>{await store.close();rmSync(root,{recursive:true,force:true});});
  let memory = new CaseAgentMemory({storage:store});
  const a = {runId:'alice@example.test', stepId:'sensitive code: 123456',eventId:'e-private',kind:'human-requested' as const,occurredAt:100};
  await Promise.all([memory.record(a),memory.record(a)]);
  await memory.record({...a,eventId:'another',stepId:'reconnect',kind:'device-reconnected',occurredAt:200});
  const waiting = await memory.context(a.runId,[a.stepId,'reconnect']);
  assert.match(waiting.workingMemory,/最近待人工核对 · 步骤 1/);
  assert.match(waiting.workingMemory,/最近恢复观察 · 步骤 2/);
  assert.doesNotMatch(JSON.stringify(waiting),/123456|alice@example|e-private/);
  assert.deepEqual(await memory.context('other'),{workingMemory:'',observations:''});
  await assert.rejects(memory.record({...a,kind:'step-verified'}),/Conflicting/);
  const thread = (await memory.memory.listThreads({})).threads[0];
  const domain = await store.getStore('memory');
  const messages = await domain!.listMessages({threadId:thread.id});
  assert.equal(messages.messages.length,2);
  assert.doesNotMatch(JSON.stringify(messages.messages),/123456|alice@example|e-private/);
  await memory.settled();
  await store.close();
  store = new LibSQLStore({id:'case-test',url});
  memory = new CaseAgentMemory({storage:store});
  assert.deepEqual(await memory.context(a.runId,[a.stepId,'reconnect']),waiting);
  await memory.record({...a,eventId:'clear',kind:'human-cleared',occurredAt:250});
  assert.match((await memory.context(a.runId,[a.stepId])).workingMemory,/最近已解除的待办 · 步骤 1.*原步骤尚待核对/);
  await memory.record({...a,eventId:'proof',kind:'step-verified',occurredAt:300});
  const after = await memory.context(a.runId,[a.stepId,'reconnect']);
  assert.match(after.workingMemory,/最近已核实 · 步骤 1/);
  assert.match(after.workingMemory,/人工待办已有后续结果/);
  assert.doesNotMatch(after.workingMemory,/最近待人工核对/);
});

test('native observer uses the threshold and its background model never blocks a device receipt', async t => {
  const root = mkdtempSync(join(tmpdir(),'hh-om-'));
  const store = new LibSQLStore({id:'observer-test',url:'file:'+join(root,'memory.sqlite')});
  const calls:string[]=[];
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const memory = new CaseAgentMemory({storage:store,model:observer(calls,gate),observationThreshold:1});
  t.after(async()=>{release();await memory.settled();await store.close();rmSync(root,{recursive:true,force:true});});
  const fact={runId:'private-run',stepId:'private-step',eventId:'private-receipt',kind:'human-requested' as const};
  await memory.record(fact);
  for(let i=0;!calls.length&&i<150;i++) await delay(10);
  assert.equal(calls.length,1,'low threshold called the native Observer once');
  assert.match(calls[0],/等待本人在设备上操作/);
  assert.doesNotMatch(calls[0],/private-run|private-step|private-receipt/);
  assert.match((await memory.context(fact.runId)).workingMemory,/等待本人在设备上操作/);
  release();await memory.settled();
  const notes=await memory.context(fact.runId);
  assert.match(notes.observations,/等待本人在设备上操作/);
  assert.deepEqual(await memory.context('sibling-run'),{workingMemory:'',observations:''});
  const normalCalls: string[] = [];
  const normal = new CaseAgentMemory({storage:store,model:observer(normalCalls)});
  await normal.record({...fact,runId:'short-case'});
  await normal.settled();
  assert.equal(normalCalls.length,0,'short case at the production threshold needs no model calls');
  for(let n=1;n<=50;n++) {
    await normal.record({runId:'long-case',stepId:'step-'+n,eventId:'vision-'+n,kind:'visual-observed'});
    await normal.record({runId:'long-case',stepId:'step-'+n,eventId:'passed-'+n,kind:'step-verified'});
  }
  await normal.settled();
  const long=await normal.context('long-case');
  assert.match(long.observations,/等待本人在设备上操作/);
  assert.ok(normalCalls.length > 0,'long case calls the native Observer at the production threshold');
  await normal.settled();
});
