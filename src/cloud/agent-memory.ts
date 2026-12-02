import { createHash } from 'node:crypto';
import type { MastraModelConfig } from '@mastra/core/llm';
import type { MastraCompositeStore } from '@mastra/core/storage';
import { Memory } from '@mastra/memory';

const descriptions = {
  'step-verified': '原步骤的设备结果已核实',
  'human-requested': '等待本人在设备上操作',
  'human-observed': '收到现场描述，尚待设备核实',
  'human-recheck': '测试员请求重新检查现场',
  'human-cleared': '设备已核实弹窗消失，原步骤尚待核对',
  'device-reconnected': '设备已重新连接，尚待核对页面',
  'visual-observed': '已取得本轮视觉观察',
  'run-passed': '用例已通过',
  'run-failed': '用例已失败',
  'run-inconclusive': '用例已结束，结果未能核实',
  'run-blocked': '用例受阻',
  'run-needs-review': '用例结果需要复核',
} as const;
export type CaseMemoryFact = {
  runId: string;
  stepId: string;
  eventId: string;
  kind: keyof typeof descriptions;
  occurredAt?: number;
};
export type CaseNotes = { workingMemory: string; observations: string };
type CaseMemoryOptions = { storage: MastraCompositeStore; model?: MastraModelConfig; observationThreshold?: number };

function digest(...fields: string[]) {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}
function identity(runId: string) {
  const key = digest(runId);
  return { threadId: 'case-' + key, resourceId: 'run-' + key };
}
export function caseMemoryStepRef(stepId: string) {
  return '步骤#' + digest(stepId).slice(0, 12);
}

export class CaseAgentMemory {
  readonly memory: Memory;
  private readonly writing = new Map<string, Promise<void>>();
  private readonly observationQueue = new Set<string>();
  private observing?: Promise<void>;

  constructor(private readonly options: CaseMemoryOptions) {
    this.memory = new Memory({
      storage: options.storage,
      options: {
        semanticRecall: false,
        workingMemory: { enabled: true, scope: 'thread', template: '' },
        observationalMemory: options.model ? {
          scope: 'thread', model: options.model, retrieval: false,
          observation: { messageTokens: options.observationThreshold ?? 1200, bufferTokens: false, threadTitle: false },
        } : false,
      },
    });
  }

  // The caller supplies a stable, cloud-confirmed receipt or observation ID.
  record(fact: CaseMemoryFact): Promise<void> {
    if (!fact.runId || !fact.stepId || !fact.eventId || !Object.hasOwn(descriptions, fact.kind)) {
      return Promise.reject(new Error('Invalid case memory fact'));
    }
    const prior = this.writing.get(fact.runId) ?? Promise.resolve();
    const next = prior.catch(() => {}).then(() => this.recordOne(fact));
    this.writing.set(fact.runId, next);
    return next.finally(() => {
      if (this.writing.get(fact.runId) === next) this.writing.delete(fact.runId);
    });
  }

  private async recordOne(fact: CaseMemoryFact) {
    const scope = identity(fact.runId);
    const store = await this.options.storage.getStore('memory');
    if (!store) throw new Error('Case memory storage unavailable');
    const id = digest(fact.runId, fact.eventId);
    const step = caseMemoryStepRef(fact.stepId);
    const text = step + ' · ' + descriptions[fact.kind];
    const category = fact.kind === 'step-verified' ? 'proof' : fact.kind.startsWith('human-') ? 'human' : fact.kind.startsWith('run-') ? 'outcome' : 'recovery';
    if (!await this.memory.getThreadById(scope)) {
      await this.memory.createThread({ ...scope, title: '用例执行记录' });
    }
    const existing = await store.listMessagesById({ messageIds: [id] });
    if (existing.messages.length && !existing.messages[0].content.parts.some(p => p.type === 'text' && p.text === text)) {
      throw new Error('Conflicting case memory receipt');
    }
    if (!existing.messages.length) {
      await this.memory.saveMessages({ messages: [{ ...scope, id, role: 'assistant', type: 'text', createdAt: new Date(fact.occurredAt ?? Date.now()),
        content: { format: 2, metadata: { category, step, cleared: fact.kind === 'human-cleared' }, parts: [{ type: 'text', text }] } }] });
    }
    // Rebuild from recorded evidence, including a retry interrupted after saving the message.
    const latest = async (metadata?: Record<string, string>) => {
      const result = await store.listMessages({ ...scope, page: 0, perPage: 1, includeTotal: false,
        filter: metadata ? { metadata } : undefined, orderBy: { field: 'createdAt', direction: 'DESC' } });
      return result.messages[0];
    };
    const [proof, human, recovery, outcome, last] = await Promise.all([
      latest({ category: 'proof' }), latest({ category: 'human' }), latest({ category: 'recovery' }), latest({ category: 'outcome' }), latest(),
    ]);
    const humanStep = human?.content.metadata?.step;
    const sameStepProof = typeof humanStep === 'string' ? await latest({ category: 'proof', step: humanStep }) : undefined;
    const waiting = human && !(outcome && outcome.createdAt >= human.createdAt) && !(sameStepProof && sameStepProof.createdAt >= human.createdAt);
    const content = (m: typeof proof) => m?.content.parts.find(p => p.type === 'text')?.text;
    const summary = [
      proof && '最近已核实 · ' + content(proof),
      human && (waiting ? (human.content.metadata?.cleared ? '最近已解除的待办 · ' : '最近待人工核对 · ') + content(human) : '这次人工待办已有后续结果'),
      recovery && '最近恢复观察 · ' + content(recovery),
      last && '最近记录 · ' + content(last),
    ].filter(Boolean).join('\n');
    if (await this.memory.getWorkingMemory(scope) !== summary) {
      await this.memory.updateWorkingMemory({ ...scope, workingMemory: summary });
    }
    this.scheduleObservation(fact.runId);
  }

  private scheduleObservation(runId: string) {
    if (!this.options.model || this.observationQueue.size >= 64) return;
    this.observationQueue.add(runId);
    if (this.observing) return;
    this.observing = this.observeQueued().finally(() => {
      this.observing = undefined;
      const next = this.observationQueue.values().next().value;
      if (next !== undefined) this.scheduleObservation(next);
    });
  }

  private async observeQueued() {
    for (const runId of this.observationQueue) {
      this.observationQueue.delete(runId);
      try {
        const engine = await this.memory.omEngine;
        // Mastra checks pending tokens locally. No forced summarization or model call per receipt.
        await engine?.observe({ ...identity(runId), abortSignal: AbortSignal.timeout(15_000) });
      } catch {
        // Original facts and the working summary are already durable. Next visit retries pending history.
      }
    }
  }

  async settled() {
    await Promise.allSettled([...this.writing.values()]);
    while (this.observing) await this.observing;
    await this.memory.settled();
  }

  async context(runId: string, stepIds: readonly string[] = []): Promise<CaseNotes> {
    const scope = identity(runId);
    const store = await this.options.storage.getStore('memory');
    const working = await this.memory.getWorkingMemory(scope);
    if (!working) return { workingMemory: '', observations: '' };
    const observed = await store?.getObservationalMemory(scope.threadId, scope.resourceId);
    this.scheduleObservation(runId);
    const knownSteps = new Map(stepIds.map((stepId, i) => [caseMemoryStepRef(stepId), '步骤 ' + (i + 1)]));
    const display = (text: string) => text.replace(/步骤#[a-f0-9]{12}/g, ref => knownSteps.get(ref) ?? ref);
    return { workingMemory: display(working || ''), observations: display((observed?.activeObservations || '').slice(0, 2000)) };
  }
}
