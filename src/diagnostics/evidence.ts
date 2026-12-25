import { createCodeMode, createTool } from '@mastra/core/tools';
import { QuickJsCodeModeTransport } from '@mastra/quickjs';
import { z } from 'zod';

export const analysisArgs = z.strictObject({
  material: z.number().int().min(1).max(12),
  dataset: z.enum(['events', 'tasks']),
  code: z.string().trim().min(1).max(1000).describe(
    'JS 函数体，rows 已定义。必须 return {metrics:{数字指标名:有限数字},refs:[原始行ref]}。' +
    '例如 const a=rows.filter(r=>r.level==="error"); return {metrics:{n:a.length},refs:a.slice(0,5).map(r=>r.ref)}。',
  ),
});

const row = z.strictObject({
  ref: z.number().int().positive(),
  location: z.string().max(64),
  time: z.string().max(96).optional(),
  count: z.number().int().positive().optional(),
  trace: z.number().int().positive().optional(),
  timestampMs: z.number().int().optional(),
  lastTimestampMs: z.number().int().optional(),
  source: z.string().optional(),
  type: z.string().optional(),
  message: z.string().optional(),
  level: z.string().optional(),
  result: z.string().optional(),
  errorCode: z.string().optional(),
  httpStatus: z.number().int().optional(),
  durationMs: z.number().int().optional(),
  retryCount: z.number().int().optional(),
});

export const evidenceInput = z.strictObject({
  code: analysisArgs.shape.code,
  rows: z.array(row).min(1).max(1000),
}).refine(({ rows }) => rows.every((item, index) => item.ref === index + 1));

const output = z.strictObject({
  metrics: z.record(z.string().regex(/^[\p{L}\d_-]{1,48}$/u), z.union([z.number(), z.string().max(64)]))
    .refine(value => Object.keys(value).length <= 24),
  refs: z.array(z.number().int().positive()).min(1).max(12),
});

export async function analyzeEvidence({ rows, code }: z.infer<typeof evidenceInput>, signal: AbortSignal) {
  signal.throwIfAborted();
  const readEvidence = createTool({
    id: 'readEvidence',
    description: 'Read the authorized rows once.',
    inputSchema: z.strictObject({}),
    execute: async () => rows,
  });
  const { tool } = createCodeMode({
    id: 'evidence_compute', tools: { readEvidence },
    maxCalls: 1, maxConcurrentCalls: 1, maxResultBytes: 384 * 1024,
    timeout: 2000, maxLogBytes: 0, maxLogLines: 0,
  }, new QuickJsCodeModeTransport({ memoryLimitMb: 32, maxInterruptTicks: 10000 }));

  const retry = () => {
    const examples = [...new Set([...rows.slice(0, 3), ...rows.slice(-5)])];
    const sample = JSON.stringify(examples.map(({ time, ...event }) => event));
    return '计算未完成。请按字段取值，避免拼接文本匹配。以下是首尾样本，不代表全部记录。' + sample.slice(0, 2200);
  };
  try {
    const run = await tool.execute!({ code: 'const rows = await external_readEvidence({});\n' + code }, { abortSignal: signal });
    if (run.success) {
      const checked = output.safeParse(run.result);
      if (!checked.success) return retry();
      const { metrics, refs } = checked.data;
      const evidence = [...new Set(refs)].map(ref => rows[ref - 1]);
      // The only text allowed in a metric is an error code from a cited row.
      const validLabels = Object.values(metrics).every(value =>
        typeof value === 'number' || evidence.some(item => item?.errorCode === value));
      if (evidence.every(Boolean) && validLabels) {
        // A short, single-trace history can expose a retry omitted by the program.
        const trace = evidence[0]?.trace;
        if (trace && evidence.every(item => item?.trace === trace)) {
          const related = rows.filter(item => item.trace === trace);
          if (related.length > evidence.length && related.length <= 12) {
            const expanded = JSON.stringify({ metrics, evidence: related });
            if (expanded.length <= 3900) return expanded;
          }
        }
        const result = JSON.stringify({ metrics, evidence });
        if (result.length <= 3900) return result;
      }
    }
  } catch {
    // Never send untrusted code, sandbox errors or partial results to the model.
  } finally {
    signal.throwIfAborted();
  }
  return retry();
}
