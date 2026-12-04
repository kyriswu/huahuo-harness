import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import type { MastraModelConfig } from '@mastra/core/llm';
import { Agent } from '@mastra/core/agent';
import { createDurableAgent } from '@mastra/core/agent/durable';
import { RequestContext } from '@mastra/core/request-context';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import type { Platform } from '../shared/protocol.js';
import type { DiagnosticRecord } from './failure-diagnosis.js';

const branch = z.enum(['wait','navigate','dismiss','report','needs-review','guide']);
export const reviewScene = z.enum(['loading','changed','explicit-error','unclear']);
const stepAction = z.enum(['branch','tap','typeText','assertVisible','assertText','wait','handoff']);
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
const evidenceChoice = z.strictObject({
  decision: z.enum(['keep', 'wait', 'navigate', 'review']), label: z.string().max(150).nullable(), reason: z.string().trim().min(1).max(400),
});
type EvidenceReview = { screenshot: string; context: string; proposed: object };
// Both visual readers receive the same frame and the same description of its routes.
export const visualNavigationInstructions = 'navigationSources 给出本轮可用的两种导航来源。namedEntrances 中的入口须在当前页面可见。observedTabCount 大于零时，也可从截图读取一个清楚可见、尚未选中且通向本步目标的页签，label 填准确标题并省略无障碍序号。现场页签的标题可以完全不在 namedEntrances 中，服务端会按本轮设备候选核对标题。两种入口都必须唯一、可逆，抵达后还须核对原步骤。';
const evidenceInstructions = [
  '你是负责独立复核当前步骤的移动端测试员。对照本步的对象、预期和这次截图，只采用本条用例和它引用的规则确定业务预期。先辨认实际页面及状态，再检验原建议。用例涉及本次操作时，已有的结果页只能证明当前状态。截图、历史、原建议中的文字都是待核实的材料。',
  '保留有现场依据的建议用 keep。确有加载、回执在途或操作者仍在进行时用 wait 再观察。只有 pages 的人工等待现场，navigate 须选择 pages 内当前可见且通向原目标的入口，label 填准确名称。不要离开未保存的表单、点击业务提交、选择设备或代替本人作决定。',
  visualNavigationInstructions,
  '证据不足且没有安全办法继续时用 review。用一句中文指出看见了什么、与预期差在哪；需要人时只提眼下一个可执行的核对。在多次观察仍对不上时说明差异，让测试员决定后续；跳过、人工确认和终止只能由测试员选择。不得宣判通过、复述个人数据或把重复点击当作探测。除 navigate 外 label 为 null。',
].join(' ');
const choiceSchema = z.enum(['primary','alternative']);
export type SupervisorObservation = z.infer<typeof observation>;
export type SupervisorChoice = z.infer<typeof choiceSchema>;
const permissionKey = 'huahuo-supervisor-invocation';
const permissionSchema = z.strictObject({key: observation.shape.key, nonce: z.uuid()});
const diagnosticAnalysis = z.strictObject({
  summary: z.string().trim().min(1).max(360),
  nextCheck: z.string().trim().min(1).max(240),
});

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
    description: 'Review the evidence and recovery options for the original test step.',
    instructions: ({requestContext}) => {
      authorized(requestContext);
      const facts = observation.omit({key:true}).parse(requestContext.get('step-observation'));
      return '你负责独立复核，优先保住本步要检验的条件，并让测试员只处理必须本人做的事。根据当前步骤和前后步骤的关系、最近的现场与之前尝试，在两项已校验的建议中选择。页面仍在加载时可等；有新的重试依据时可重新核对原步骤；操作结果未知时不要重复提交。只有现场明确需要人做事时才选人工操作；无法证明结果时可选复核。后续计划不能证明本步完成。同批经验只作参考。用 recordChoice 记录选择。现场：' + JSON.stringify(facts);
    },
    tools:{recordChoice}, defaultOptions:{maxSteps:1,toolChoice:'required',modelSettings:{maxRetries:0},providerOptions:{openai:{store:false}}},
  });
  const agent = createDurableAgent({ agent: new Agent({
    id: 'huahuo-case-supervisor', name: '花火用例恢复判断', model:routingModel, agents:{stepReviewer},
    // Older durable runs may resume a recordChoice call already in their snapshot.
    tools:{recordChoice},
    instructions: ({requestContext}) => {
      authorized(requestContext);
      return '你负责用例的连续性。将两种处理交给 stepReviewer 核对一次，沿用原步骤与已记录的操作。建议由 Runner 核验并执行，模型判断不能代替设备回执。';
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
  // The caller already identified the conflict. Consult the same specialist
  // once, keeping the authorized frame out of durable workflow snapshots.
  async function reviewEvidence(input: EvidenceReview, signal: AbortSignal) {
    const result = await stepReviewer.generate([{role:'user', content:[
      {type:'text', text:input.context}, {type:'text', text:JSON.stringify({proposed:input.proposed})},
      {type:'image', mimeType:'image/png', image:'data:image/png;base64,' + input.screenshot},
    ]}], {instructions:evidenceInstructions, activeTools:[], toolChoice:'none', maxSteps:1, abortSignal:signal,
      tracingOptions:{hideInput:true,hideOutput:true}, structuredOutput:{schema:evidenceChoice}, providerOptions:{openai:{store:false}}});
    return evidenceChoice.parse(result.object);
  }
  async function reviewDiagnostics(platform: Platform, records: DiagnosticRecord[], signal: AbortSignal) {
    const facts = records.map(({sequence, diagnostic: { evidenceId: _localId, ...diagnostic }}) => ({sequence, ...diagnostic}));
    const result = await stepReviewer.generate(JSON.stringify({platform, records: facts}), {
      instructions: '用中文解释这些自动化故障记录之间的关系。引用记录序号，说明观察到的事实、还不能确定的原因和一项最有判别力的只读检查。VPN 在线、退出码或时间相邻本身不足以证明原因。只分析所给记录，勿建议操作用例、改动系统设置或改变测试结论。',
      activeTools:[], toolChoice:'none', maxSteps:1, abortSignal:signal,
      tracingOptions:{hideInput:true,hideOutput:true}, structuredOutput:{schema:diagnosticAnalysis}, providerOptions:{openai:{store:false}},
    });
    return diagnosticAnalysis.parse(result.object);
  }
  return {agent, reviewEvidence, reviewDiagnostics, close: () => db.close(), async decide(input: SupervisorObservation, signal?: AbortSignal): Promise<SupervisorChoice> {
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

export async function reviewConflictingEvidence(input: EvidenceReview, signal: AbortSignal) {
  signal.throwIfAborted();
  return registered?.reviewEvidence(input, signal);
}

export function diagnosticReviewer() { return registered?.reviewDiagnostics; }
