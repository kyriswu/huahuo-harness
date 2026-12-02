import assert from 'node:assert/strict';
import type { LanguageModelV2, LanguageModelV2CallOptions } from '@ai-sdk/provider-v5';
import { Mastra } from '@mastra/core/mastra';
import { LibSQLStore } from '@mastra/libsql';
import { createCaseSupervisor, type SupervisorObservation } from '../src/cloud/case-supervisor.js';

export function fakeSupervisorModel(onCall:()=>void | Promise<void>): LanguageModelV2 {
  const call = async (options: LanguageModelV2CallOptions) => {
    const delegate = options.toolChoice?.type === 'tool' && options.toolChoice.toolName === 'agent-stepReviewer';
    if (!delegate) {
      assert.match(JSON.stringify(options.prompt), /target-still-missing/);
      assert.ok(options.tools?.some(tool => tool.name === 'recordChoice'));
      await onCall();
    }
    return {type:'tool-call' as const, toolName:delegate ? 'agent-stepReviewer' : 'recordChoice',toolCallId:'fixture-choice',
      input:delegate ? '{"prompt":"review"}' : '{"choice":"alternative"}'};
  };
  const usage = {inputTokens:1,outputTokens:1,totalTokens:2};
  return {specificationVersion:'v2', provider:'test',modelId:'case-supervisor-fixture',supportedUrls:{},
    async doGenerate(options) {
      return {content:[await call(options)],usage,warnings:[],finishReason:'tool-calls'};
    },
    async doStream(options) {
      const tool = await call(options);
      return {stream:new ReadableStream({start(c){
        c.enqueue({type:'stream-start',warnings:[]});
        c.enqueue(tool);
        c.enqueue({type:'finish',finishReason:'tool-calls',usage});
        c.close();
      }})};
    }};

}

export const supervisorFork: SupervisorObservation = {
  key: '1'.repeat(64), stepAction: 'assertVisible', kind: 'missing-target', round: 2,
  previousOutcome: 'target-still-missing', primary: 'wait', alternative: 'navigate',
};
export async function startSupervisorHost(path: string, onCall: () => void | Promise<void>) {
  const supervisor = createCaseSupervisor({ dbPath: path, model: fakeSupervisorModel(onCall) });
  const storage = new LibSQLStore({ id: 'supervisor-tests', url: 'file:' + path + '.mastra' });
  await storage.init();
  const mastra = new Mastra({ agents: { caseSupervisor: supervisor.agent }, storage, recovery: { durableAgents: 'auto' }, logger: false });
  return { supervisor, mastra, storage, async close() { await mastra.shutdown(); await storage.close(); supervisor.close(); } };
}
