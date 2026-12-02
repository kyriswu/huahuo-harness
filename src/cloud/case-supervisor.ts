import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import type { MastraModelConfig } from '@mastra/core/llm';
import { Agent } from '@mastra/core/agent';
import { createDurableAgent } from '@mastra/core/agent/durable';
import { RequestContext } from '@mastra/core/request-context';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

const branch = z.enum(['wait','navigate','dismiss','report','needs-review','guide']);
export const reviewScene = z.enum(['loading','changed','explicit-error','unclear']);
const stepAction = z.enum(['tap','typeText','assertVisible','assertText','wait','handoff']);
const observation = z.strictObject({
  key: z.string().regex(/^[0-9a-f]{64}$/),
  stepAction,
  kind: z.enum(['unexpected-alert','missing-target','human-wait']), round: z.number().int().min(2).max(20),
  previousOutcome: z.enum(['target-still-missing','alert-still-present','screen-changed','action-unavailable']),
  primary: branch, alternative: branch,
  scene: reviewScene.optional(),
  nearby: z.array(z.strictObject({position:z.number().int().min(-2).max(2), action:stepAction, checksSameTarget:z.boolean()})).max(5).optional(),
  previousChoice: z.enum(['primary', 'alternative', 'neither']).optional(),
  batchVerifiedChoice: z.enum(['primary', 'alternative', 'both', 'neither']).optional(),
});
const choiceSchema = z.enum(['primary','alternative']);
export type SupervisorObservation = z.infer<typeof observation>;
export type SupervisorChoice = z.infer<typeof choiceSchema>;
const permissionKey = 'huahuo-supervisor-invocation';
const permissionSchema = z.strictObject({key: observation.shape.key, nonce: z.uuid()});

export function createCaseSupervisor({ model, routingModel = model, dbPath }: {model: MastraModelConfig; routingModel?: MastraModelConfig; dbPath: string}) {
  const db = new DatabaseSync(dbPath, { timeout: 5000 });
  db.exec(`CREATE TABLE IF NOT EXISTS harness_supervisor_receipts (
    key TEXT PRIMARY KEY, nonce TEXT NOT NULL, choice TEXT CHECK(choice IN ('primary','alternative')), created_at INTEGER NOT NULL
  )`);
  db.prepare('DELETE FROM harness_supervisor_receipts WHERE created_at < ?').run(Date.now() - 30 * 86400_000);
  const get = db.prepare('SELECT nonce, choice FROM harness_supervisor_receipts WHERE key=?');
  const record = db.prepare('UPDATE harness_supervisor_receipts SET choice=? WHERE key=? AND nonce=? AND choice IS NULL');
  const read = (key: string) => get.get(key) as {nonce: string, choice: SupervisorChoice | null} | undefined;
  function authorized(context: RequestContext | undefined) {
    const permit = permissionSchema.safeParse(context?.get(permissionKey));
    if (!permit.success || read(permit.data.key)?.nonce !== permit.data.nonce) throw new Error('Missing active case supervisor request');
    return permit.data;
  }
  const recordChoice = createTool({
    id: 'recordChoice', description: '记录本轮两个已核对选项中的一个。此工具只保存判断，不执行操作。',
    inputSchema: z.strictObject({choice: choiceSchema}), outputSchema: z.strictObject({choice: choiceSchema}),
    execute: async ({choice}, context) => {
      const {key, nonce} = authorized(context?.requestContext);
      record.run(choice, key, nonce);
      return {choice: read(key)!.choice!};
    },
  });
  const stepReviewer = new Agent({
    id: 'huahuo-step-reviewer', name: '花火步骤复核', model,
    description: 'Review two validated options for the current test step.',
    instructions: ({requestContext}) => {
      authorized(requestContext);
      const facts = observation.omit({key:true}).parse(requestContext.get('step-observation'));
      return '根据当前步骤和前后步骤的关系、最近的现场与之前尝试，在两项已校验的建议中选择。页面仍在加载时可等；有新的重试依据时可重新核对原步骤；操作结果未知时不要重复提交。只有现场明确需要人做事时才选人工操作；无法证明结果时可选复核。后续计划不能证明本步完成。同批经验只作参考。用 recordChoice 记录选择。现场：' + JSON.stringify(facts);
    },
    tools:{recordChoice}, defaultOptions:{maxSteps:1,toolChoice:'required',modelSettings:{maxRetries:0},providerOptions:{openai:{store:false}}},
  });
  const agent = createDurableAgent({ agent: new Agent({
    id: 'huahuo-case-supervisor', name: '花火用例恢复判断', model:routingModel, agents:{stepReviewer},
    // Older durable runs may resume a recordChoice call already in their snapshot.
    tools:{recordChoice},
    instructions: ({requestContext}) => {
      authorized(requestContext);
      return '将当前用例遇到的两种可行处理交给 stepReviewer 核对一次。现场信息由应用提供。';
    },
    defaultOptions:{delegation:{
      messageFilter:() => [], hookErrorStrategy:'throw',
      onDelegationStart:({primitiveId}) => ({proceed:primitiveId === stepReviewer.id,
        modifiedPrompt:'核对当前步骤并选择一个选项。', modifiedInstructions:'', modifiedMaxSteps:1}),
    }},
  }), maxSteps: 1, cache: false });

  const inFlight = new Map<string, Promise<SupervisorChoice>>();
  async function run(fork: SupervisorObservation, signal: AbortSignal): Promise<SupervisorChoice> {
    const prior = read(fork.key);
    if (prior?.choice) return prior.choice;
    const nonce = prior?.nonce ?? randomUUID();
    const runId = `case-supervisor-${fork.key}`;
    if (prior) {
      // Auto recovery may already own this run. Inspect its claim before
      // starting anything. A crash before Mastra accepted the run has no snapshot.
      const {recovered} = await agent.recoverActiveRuns({runId});
      signal.throwIfAborted();
      if (recovered.length) {
        for (;;) {
          const receipt = read(fork.key)?.choice;
          if (receipt) return receipt;
          if (recovered[0].status !== 'skipped') throw new Error('Recovered supervisor run did not record a decision');
          await delay(100, undefined, { signal });
        }
      }
    } else {
      db.prepare('INSERT INTO harness_supervisor_receipts(key,nonce,created_at) VALUES (?,?,?)').run(fork.key, nonce, Date.now());
    }
    const requestContext = new RequestContext();
    requestContext.set(permissionKey, {key:fork.key, nonce});
    // The key includes the exact two approved candidates; their labels,
    // screenshots, raw prompt and identifiers never enter workflow snapshots.
    const {key, ...facts} = fork;
    requestContext.set('step-observation', facts);
    signal.throwIfAborted();
    await agent.generate('复核当前步骤。', {runId, requestContext, maxSteps:1,
      toolChoice:{type:'tool',toolName:'agent-stepReviewer'}, abortSignal: signal,
      modelSettings: {maxRetries: 0, timeout: {totalMs: 10_000}}, providerOptions:{openai:{store:false}}});
    signal.throwIfAborted();
    const choice = read(key)?.choice;
    if (!choice) throw new Error('Supervisor did not record a choice');
    return choice;
  }
  return {agent, close: () => db.close(), async decide(input: SupervisorObservation, signal?: AbortSignal): Promise<SupervisorChoice> {
    const fork = observation.parse(input);
    const deadline = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(10_000)]);
    deadline.throwIfAborted();
    let result = inFlight.get(fork.key);
    if (!result) {
      result = run(fork, deadline).finally(() => inFlight.delete(fork.key));
      inFlight.set(fork.key, result);
    }
    return new Promise((resolve, reject) => {
      const abort = () => reject(deadline.reason);
      deadline.addEventListener('abort', abort, {once:true});
      result.then(resolve, reject).finally(() => deadline.removeEventListener('abort',abort));
      if (deadline.aborted) abort();
    });
  }};
}

type CaseSupervisor = ReturnType<typeof createCaseSupervisor>;
let registered: CaseSupervisor | undefined;
export function setCaseSupervisor(supervisor?: CaseSupervisor) { registered = supervisor; }
export async function consultCaseSupervisor(input: SupervisorObservation, signal?: AbortSignal): Promise<SupervisorChoice> {
  signal?.throwIfAborted();
  return registered ? registered.decide(input, signal) : 'primary';
}
