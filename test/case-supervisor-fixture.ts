import { Mastra } from '@mastra/core/mastra';
import { LibSQLStore } from '@mastra/libsql';
import { createCaseSupervisor, type SupervisorObservation } from '../src/cloud/case-supervisor.js';
import type { MastraLanguageModel } from '@mastra/core/agent';

export function fakeSupervisorModel(onCall:()=>void | Promise<void>): MastraLanguageModel {
  const stream = async () => {
    await onCall();
    return {stream:new ReadableStream({start(c){
      c.enqueue({type:'stream-start',warnings:[]});
      c.enqueue({type:'tool-call',toolName:'recordChoice',toolCallId:'fixture-choice',input:'{"choice":"alternative"}'});
      c.enqueue({type:'finish',finishReason:'tool-calls',usage:{inputTokens:1,outputTokens:1,totalTokens:2}});
      c.close();
    }})};
  };
  return {specificationVersion:'v2', provider:'test',modelId:'case-supervisor-fixture',supportedUrls:{},
    doStream:stream,doGenerate:stream};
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
