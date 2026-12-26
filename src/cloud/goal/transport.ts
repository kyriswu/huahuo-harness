import { z } from 'zod';
import { leaseSchema, connectionIdSchema, hardwareHashSchema } from '../../shared/protocol.js';
import type { Missions } from './state.js';
import { transition, route } from './navigation.js';
import { afterAttempt } from './recovery.js';
import { recordData, recordReopen } from './data.js';
import { recordShot } from './evidence.js';
import { observe } from './observations.js';

const control = z.strictObject({
  id: z.string().regex(/^\d+\.\d+$/), label: z.string().max(300), kind: z.string().max(64),
  role: z.enum(['compound','identity','dismiss','picker','camera','shutter','acceptPhoto','fixture','acceptFixture','dictate','record','recordMenu']).optional(),
  iconHint:z.boolean().optional(),
  shape:z.string().regex(/^[.#]{144}$/).optional(),
  region:z.enum(['header','content','field']).optional(), paragraph:z.boolean().optional(),
  hint: z.string().max(96).optional(),
  scroll: z.boolean().optional(), selected:z.boolean().optional(), tap: z.boolean().optional(), disabled: z.boolean().optional(), focus: z.boolean().optional(),
  bounds: z.tuple([z.int(), z.int(), z.int(), z.int()]),
});
const receipt = z.strictObject({
  seq: z.int().nonnegative(), frame: z.int().positive(), items: z.array(control).max(100),
  version: z.string().min(1).max(128), applied: z.boolean().optional(), error: z.string().max(160),
  recovered: z.boolean().optional(),
  fixtureVisible:z.boolean().optional(),
  rows: z.enum(['initial','unchanged','different']).optional(),
  protected: z.enum(['initial','unchanged','different']).optional(),
  event: z.enum(['permissionHandled','permissionDenied','dictationStopped','recordingStopped','recordingProbed','replayMarkers','replayPauseDifference','replayUnconfirmed','shutterReview','cameraReturned','fixtureSelected','pickerReturned','stopUnconfirmed']).optional(),
  elapsedMs: z.int().nonnegative().optional(),
  shot: z.string().max(5_500_000).optional(),
  assistance: z.enum(['unlock','login']).optional(),
}).partial({error:true});
export const exchangeSchema = leaseSchema.extend({ hardwareHash: hardwareHashSchema, connectionId: connectionIdSchema, receipt });
export type Receipt = z.infer<typeof receipt>;
export type Command = { seq: number; frame: number; op: string; id?: string; value?: string; direction?: 'up'|'down' };
export type Request = z.infer<typeof exchangeSchema>;

export function exchange(missions: Missions, input: Request) {
  const current = missions.load(input.runId);
  if (!current) return;
  const {state, revision} = current;
  const frame = input.receipt;
  if (state.status === 'finished' || state.status === 'stopping' || state.deadline <= Date.now()) return { stop: true };
  if (state.version && state.version !== frame.version) return;
  if (frame.assistance) {
    if (state.pending || frame.seq !== (state.page?.seq ?? 0)) return;
    if (state.status !== 'waiting' || state.assistance !== frame.assistance) missions.update(state.id, revision, data => {
      data.waitingSince ??= Date.now();
      data.assistance = frame.assistance;
      data.status = 'waiting';
      data.progress = frame.assistance === 'unlock' ? '请解锁测试手机，解锁后会自动继续。' : '请在手机完成测试账号登录，回到首页后自动继续。';
      data.history.push(data.progress);
    });
    return {};
  }
  if (state.status === 'waiting' && state.page && state.page.seq === frame.seq && frame.frame > state.page.frame) {
    missions.update(state.id, revision, data => {
      data.status = 'running';
      data.assistance = undefined;
      data.page = frame;
      data.progress = '已恢复，重新核对手机现场';
      data.history.push(data.progress);
    });
    return {};
  }
  if (state.page && state.page.seq === frame.seq) {
    if (frame.frame < state.page.frame) return;
    if (frame.frame === state.page.frame) return { action: state.pending };
    if (!frame.recovered || frame.applied || frame.shot || frame.event) return;
    missions.update(state.id, revision, data => {
      // A command racing with a restart was never acknowledged by this
      // worker. Invalidate the old frame and wake the waiting program.
      data.pending = undefined;
      data.pendingBranch = undefined;
      data.unsettled = undefined;
      if (frame.rows === 'initial') data.baselineFrame = undefined;
      data.reads += frame.frame - data.page!.frame;
      data.page = frame;
      data.stagnant=0;
      data.history.push('现场 ' + frame.frame + ' · 设备重连，重新核对现场');
      data.progress = '设备已恢复，继续原目标';
    });
    return {};
  }
  if (state.page ? !state.pending || frame.seq !== state.pending.seq || frame.frame <= state.page.frame : frame.seq !== 0) return;
  const next = missions.update(state.id, revision, data => {
    data.status = 'running';
    if (data.waitingSince) {
      data.waitingMs = (data.waitingMs ?? 0) + Date.now()-data.waitingSince;
      data.waitingSince = undefined;
    }
    data.assistance = undefined;
    data.version = frame.version;
    if (frame.rows==='initial' && !frame.recovered && !data.baselineFrame && !data.facts.some(f=>f.action==='write')) data.baselineFrame = frame.frame;
    if (frame.recovered && frame.rows==='initial') data.baselineFrame = undefined;
    data.reads += frame.frame - (data.page?.frame ?? 0);
    if (frame.shot) recordShot(data.id, frame.frame, frame.shot);
    const {shot, ...page} = frame;
    if (data.pending && data.pendingBranch) data.current = data.pendingBranch;
    if (!data.pending || !page.error && (page.applied || ['wait','observe','look'].includes(data.pending.op))) observe(data,page,data.pending);
    if (data.pending) {
      const prior = data.unsettled;
      data.unsettled=undefined;
      if (prior && prior.branch===data.current && prior.frame===data.page?.frame &&
          data.pending.op==='wait' && !page.error && !page.recovered && !page.event &&
          route(page)!==route(data.page)) {
        // Only the immediately following read can complete the transition.
        // Keep the actual tap count and a separate observation for the read.
        const previous=data.page;
        data.page=prior.before;
        data.visits=data.visits?.filter(v=>v.frame!==prior.frame);
        transition(data,prior.command,{...page,applied:true});
        data.page=previous;
      } else {
        transition(data,data.pending,page);
        if (data.pending.op==='tap' && page.applied && !page.error && !page.event && data.page &&
            !data.draft && !page.protected && !data.page.items.some(c=>c.kind==='input'||c.kind==='custom') &&
            data.current && data.branches[data.current].needs?.includes('opened') &&
            route(data.page)===route(page) && !data.visits?.at(-1)?.selected) {
          data.unsettled={before:data.page,command:data.pending,frame:page.frame,branch:data.current};
        }
      }
      data.deviceMs = (data.deviceMs ?? 0) + (page.elapsedMs ?? 0);
      if (page.event) {
        const event = {permissionHandled:'已执行本轮授权的系统选择，实际权限待核对',permissionDenied:'已选择拒绝，返回结果待核对',dictationStopped:'听写已启动并停止',recordingStopped:'已停止采集，暂停与音源未核实',recordingProbed:'录音已启动、暂停、继续并停止，已播放三段测试音，回放待核实',replayMarkers:'回放已检测到暂停前和继续后的测试音，未检测到暂停段',replayPauseDifference:'回放出现暂停段测试音，需复核',replayUnconfirmed:'已尝试播放，音频结果未核实',shutterReview:'快门后已进入照片确认页',cameraReturned:'已确认使用本次拍摄并离开相机',fixtureSelected:'已选中登记测试图',pickerReturned:'已确认选图并离开选择器',stopUnconfirmed:'未核实停止采集，请检查设备'}[page.event];
        data.history.push('现场 ' + page.frame + ' · ' + event);
        if (page.event==='replayMarkers') data.facts.push({object:data.tag,field:'audio',value:'AC',action:page.event,verified:true,frame:page.frame,branch:data.current});
        if (page.event === 'stopUnconfirmed') {
          data.reason = event;
          data.status = 'stopping';
        }
      }
      if (frame.recovered) data.history.push('现场 ' + frame.frame + ' · 已恢复同一任务，核对操作回执');
      if (!data.unsettled) afterAttempt(data,data.pending,page);
      if (prior && prior.branch===data.current && prior.frame===data.page?.frame && data.pending.op==='wait' &&
          !page.error && !page.recovered && !page.event && route(page)===route(data.page))
        afterAttempt(data,prior.command,{...page,applied:true});
      recordReopen(data,data.pending,page);
      recordData(data,data.pending,page);
      const {op, id} = data.pending;
      const target = state.page?.items.find(c => c.id === id);
      const note = frame.error || [op, target?.label].filter(Boolean).join(' ');
      data.history.push('现场 ' + frame.frame + ' · ' + note);
      if (frame.rows==='unchanged' && state.page?.rows!==frame.rows)
        data.history.push('现场 ' + frame.frame + ' · 可见列表条目及顺序与初始现场一致');
      data.progress = note;
      if (frame.applied) {
        data.actions++;
        data.firstActionMs ??= Date.now()-data.created-(frame.elapsedMs ?? 0);
      }
      data.pending = undefined;
      data.pendingBranch = undefined;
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
    state.pendingBranch = state.current;
    state.pending = { ...action, seq: page.seq + 1, frame: page.frame };
  });
  if (!next || next.state.status !== 'running') throw Error('任务已停止');
  while (!signal.aborted) {
    const state = missions.load(id)?.state;
    if (!state || state.status !== 'running') break;
    if (state.page && state.page.seq === page.seq + 1) return state.page;
    if (state.page && state.page.seq === page.seq && state.page.frame > page.frame && !state.pending)
      return {...state.page, error:'重连已刷新现场，旧指令未执行'};
    await new Promise(resolve => setTimeout(resolve, 75));
  }
  throw Error('设备操作中断');
}
