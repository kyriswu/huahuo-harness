import { z } from 'zod';
import { leaseSchema, connectionIdSchema, hardwareHashSchema } from '../../shared/protocol.js';
import type { Missions } from './state.js';
import { afterAttempt } from './recovery.js';
import { observed } from './explore.js';
import { recordData } from './data.js';
import { recordShot } from '../goal-test.js';

const control = z.strictObject({
  id: z.string().regex(/^\d+\.\d+$/), label: z.string().max(300), kind: z.string().max(64),
  tap: z.boolean().optional(), disabled: z.boolean().optional(), focus: z.boolean().optional(),
  bounds: z.tuple([z.int(), z.int(), z.int(), z.int()]),
});
const receipt = z.strictObject({
  seq: z.int().nonnegative(), frame: z.int().positive(), items: z.array(control).max(100),
  version: z.string().min(1).max(128), applied: z.boolean().optional(), error: z.string().max(160),
  shot: z.string().max(5_500_000).optional(),
}).partial({error:true});
export const exchangeSchema = leaseSchema.extend({ hardwareHash: hardwareHashSchema, connectionId: connectionIdSchema, receipt });
export type Receipt = z.infer<typeof receipt>;
export type Command = { seq: number; frame: number; op: string; id?: string; value?: string };
export type Request = z.infer<typeof exchangeSchema>;

export function exchange(missions: Missions, input: Request) {
  const current = missions.load(input.runId);
  if (!current) return;
  const {state, revision} = current;
  const frame = input.receipt;
  if (state.status === 'finished' || state.status === 'stopping' || state.deadline <= Date.now()) return { stop: true };
  if (state.version && state.version !== frame.version) return;
  if (state.page && state.page.seq === frame.seq) return { action: state.pending };
  if (state.page ? !state.pending || frame.seq !== state.pending.seq || frame.frame <= state.page.frame : frame.seq !== 0) return;
  const next = missions.update(state.id, revision, data => {
    data.status = 'running';
    data.version = frame.version;
    data.reads += frame.frame - (data.page?.frame ?? 0);
    if (frame.shot) recordShot(data.id, frame.frame, frame.shot);
    const {shot, ...page} = frame;
    if (data.pending) {
      afterAttempt(data,data.pending,page);
      observed(data,data.pending,page);
      recordData(data,data.pending,page);
      const {op, id} = data.pending;
      const target = state.page?.items.find(c => c.id === id);
      const note = frame.error || [op, target?.label].filter(Boolean).join(' ');
      data.history.push('现场 ' + frame.frame + ' · ' + note);
      data.progress = note;
      if (frame.applied) data.actions++;
      data.pending = undefined;
    }
    data.page = page;
  });
  if (next) return { action: next.state.pending };
}

export async function dispatch(missions: Missions, id: string, action: Omit<Command,'seq'|'frame'>, signal: AbortSignal) {
  const current = missions.load(id);
  if (!current?.state.page || current.state.pending || current.state.status !== 'running') throw Error('当前操作已失效');
  const page = current.state.page;
  const next = missions.update(id, current.revision, state => {
    state.pending = { ...action, seq: page.seq + 1, frame: page.frame };
  });
  if (!next || next.state.status !== 'running') throw Error('任务已停止');
  while (!signal.aborted) {
    const state = missions.load(id)?.state;
    if (!state || state.status !== 'running') break;
    if (state.page && state.page.seq === page.seq + 1) return state.page;
    await new Promise(resolve => setTimeout(resolve, 75));
  }
  throw Error('设备操作中断');
}
