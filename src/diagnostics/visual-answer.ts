import { z } from 'zod';
import type { InvestigationInput } from './investigation.ts';

const event = z.object({
  ref: z.number().int().positive(),
  location: z.string(),
  timestampMs: z.number().int().optional(),
  httpStatus: z.number().int().optional(),
  type: z.string().optional(),
  count: z.number().int().optional(),
  durationMs: z.number().int().optional(),
});
const evidence = z.object({ evidence: z.array(event) });

// Only a complete, unmerged set of events can establish absolute request positions.
// A reference identifies an original row even when the tool returned it out of order.
export function requestPositions(steps: InvestigationInput['steps']) {
  const positions = new Map<number, unknown>();
  for (const step of steps) {
    if (step.tool !== 'analyzeEvidence') continue;
    const [header, body] = step.result.split('\n', 2);
    const scope = header?.match(/^附件 (\d+) (\d+) 条事件。.*覆盖附件全部可读事件。$/);
    if (!scope || !body) continue;
    let rows: z.infer<typeof event>[];
    try {
      rows = evidence.parse(JSON.parse(body)).evidence;
    } catch {
      continue;
    }
    if (rows.length !== Number(scope[2]) || rows.some(row => (row.count ?? 1) !== 1 || row.ref > rows.length)) continue;
    if (new Set(rows.map(row => row.ref)).size !== rows.length) continue;
    const requests = rows.filter(row => row.httpStatus !== undefined);
    if (!requests.length || requests.some(row => row.timestampMs === undefined || !row.type)) continue;
    requests.sort((a, b) => a.timestampMs! - b.timestampMs! || a.ref - b.ref);
    const counts = new Map<string, number>();
    const ordered = requests.map(({ location, type, durationMs }, index) => {
      const typeNumber = (counts.get(type!) ?? 0) + 1;
      counts.set(type!, typeNumber);
      return { location, type, durationMs, requestNumber: index + 1, typeNumber };
    });
    positions.set(Number(scope[1]), {
      material: Number(scope[1]), totalRequests: ordered.length, counts: Object.fromEntries(counts), ordered,
    });
  }
  return [...positions.values()];
}
