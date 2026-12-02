import { maxHandoffWaitMs, type BatchCase } from '../shared/protocol.js';

type Limit = { step?: number; ms: number };

// Runtime limits are set by a complete operator-authored clause. Quoted page
// labels are one token, so commas or example instructions inside them stay data.
export function readHumanWait(text: string) {
  const limits: Limit[] = [];
  let error: string | undefined;
  if (!text.includes('人工')) return { clean: text, limits, error };
  const clean = text.replace(/(?:「[^」]*」|『[^』]*』|“[^”]*”|"[^"]*"|'[^']*'|`[^`]*`|[^，,；;。\n])+/gu, clause => {
    const line = clause.trim();
    const prefix = /^(?:(?:(?:这条|本条|本)用例|第\s*(\d+)\s*步)(?:的)?\s*)?人工(?:配合|确认|协助|操作)?\s*(?:最[长多]\s*等(?:待)?|等待上限)\s*[:：]?\s*/u.exec(line);
    if (!prefix) return clause;
    const duration = /^(\d+(?:\.\d+)?)\s*(小时|分钟)$/u.exec(line.slice(prefix[0].length));
    const ms = duration ? Number(duration[1]) * (duration[2] === '小时' ? 3_600_000 : 60_000) : 0;
    const step = prefix[1] === undefined ? undefined : Number(prefix[1]);
    if (!Number.isSafeInteger(ms) || ms < 250 || ms > maxHandoffWaitMs || (step !== undefined && (!Number.isSafeInteger(step) || step < 1 || step > 50))) {
      error = '请用分钟或小时填写人工最长等待，最长 2 小时；单步时限请注明人工步骤序号。';
    }
    limits.push({ step, ms });
    return '';
  });
  return { clean: limits.length ? clean.replace(/^[\s，,；;。]+|[\s，,；;。]+$/gu, '') : text, limits, error };
}

export function applyHumanWait(entry: BatchCase, limits: Limit[]): BatchCase {
  if (!limits.length) return entry;
  if (new Set(limits.map(limit => limit.step)).size !== limits.length) {
    throw new Error('同一条用例或同一步写了多个人工等待时限，请保留一个。');
  }
  const caseMs = limits.find(limit => limit.step === undefined)?.ms;
  if (limits.some(({step}) => step !== undefined && entry.steps[step - 1]?.action !== 'handoff')) {
    throw new Error('指定的步骤没有人工操作，请核对人工步骤序号。');
  }
  return { ...entry, ...(caseMs !== undefined ? { humanWaitMs: caseMs } : {}),
    steps: entry.steps.map((step, i) => step.action === 'handoff'
      ? { ...step, waitMs: limits.find(limit => limit.step === i + 1)?.ms ?? caseMs ?? step.waitMs } : step) };
}
