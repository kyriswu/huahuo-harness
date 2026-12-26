import type { Mission } from './state.js';
import type { Transition } from './navigation.js';

import { prove, assessReadback } from './verdict.js';
import { conclusion } from './report.js';
import { fieldCycle, observationsFor, roundTrip } from './observations.js';

export const requirements = ['input','opened','return','selection','reset','rows','saved','edited','image','replay','content','cycle','roundTrip','version'] as const;
export type Requirement = typeof requirements[number];

export type Branch = {
  needs?: Requirement[];
  target?: string;
  observations?: string[];
  steps?: string[];
  alias?:string;
  compare?: {action:string; label:string; property:'selected'|'disabled'; relation:'same'|'changed'}[];
  // A free-form question may be explored without a machine-checkable oracle.
  question?:string;
  name: string; risk: string; status: 'active' | 'blocked' | 'done' | 'queued';
  origin: string[]; attempts: number; reason?: string; evidence: number[];
};

export function selectBranch(state: Mission, name: string, risk: string, needs: Requirement[] = [], target?:string, observations:string[] = []) {
  const normalized = risk.toLowerCase().replace(/[\s\p{P}\p{S}]/gu,'');
  const existing = Object.entries(state.branches).find(([,b])=>b.name===name && b.needs?.length);
  const key = existing?.[0] ?? normalized;
  if (!key || key.length > 140) return false;
  const old = state.branches[key];
  if (old?.status === 'blocked' || old?.status === 'done') return false;
  if (old?.target && target && old.target!==target) return false;
  if (state.objective && (key!==state.objective || !old || needs.some(n=>!old.needs?.includes(n)))) return false;
  const previous = state.current && state.branches[state.current];
  if (previous && previous.status === 'active' && state.current !== key) {
    previous.status = complete(state, state.current!) ? 'done' : 'queued';
  }
  state.current = key;
  state.branches[key] ??= {name, risk, needs:[...new Set(needs)], status:'active', attempts:0, origin: state.page?.items
    .filter(c=>c.tap && c.label && c.label !== '已隐藏').map(c=>c.label).slice(0,12) ?? [], evidence:[]};
  state.branches[key].needs = [...new Set([...(state.branches[key].needs ?? []), ...needs])];
  state.branches[key].target ??= target;
  state.branches[key].observations = [...new Set([...(state.branches[key].observations ?? []), ...observations])];
  state.branches[key].status = 'active';
  state.progress = '正在核对 · ' + risk;
  return true;
}

function onTarget(branch:Branch,visit:Transition) {
  return !branch.target || visit.via===branch.target && visit.from!==visit.to || visit.targetSeen && visit.from!==visit.to ||
    visit.via===branch.alias && visit.from!==visit.to && visit.aliasSeen || visit.shortTarget;
}

function inScope(visits:Transition[],visit:Transition,frame:number) {
  return frame>=visit.frame && frame<(visit.restored ?? visit.through ?? Infinity) &&
    !visits.some(v=>v.frame>visit.frame && v.frame<=frame && v.from!==v.to && !v.exit && !v.selected);
}

// Only the ordered, observed effects of this branch can satisfy its goal.
export function evidence(state: Mission, key: string) {
  const frames = new Map<Requirement, number[]>();
  const facts = state.facts.filter(f => f.verified && f.branch === key);
  const visits = (state.visits ?? []).filter(v => v.branch === key);
  const input = facts.find(f => f.action === 'write');
  if (input?.frame) frames.set('input',[input.frame]);
  const branch = state.branches[key];
  const matches = (visit:Transition) => onTarget(branch,visit);
  const opened = visits.find(v => v.from !== v.to && !v.exit && !v.selected && matches(v));
  if (opened) frames.set('opened',[opened.frame]);
  if (branch?.needs?.includes('cycle')) {
    const cycle=fieldCycle(state,key,branch);
    if (cycle && cycle.actual===cycle.value) frames.set('cycle',cycle.frames);
  }
  if (branch?.needs?.includes('roundTrip')) {
    const trip=roundTrip(state,key,branch);
    if (trip) frames.set('roundTrip',trip);
  }
  const scoped = visits.filter(v=>!v.exit && v.from!==v.to && matches(v));
  for (const visit of scoped) {
    const content=observationsFor(state,key).find(o=>o.content && inScope(visits,visit,o.frame));
    if (content) frames.set('content',[visit.frame,content.frame]);
    if (visit.versionShown && (visit.via===branch?.target || visit.aliasSeen)) frames.set('version',[visit.frame]);
  }
  for (const visit of visits) {
    if (!visit.restored || visit.exit || visit.from === visit.to) continue;
    if (branch?.target && !matches(visit) && !visits.some(v=>matches(v) && v.frame>visit.frame && v.frame<visit.restored!)) continue;
    if (branch?.needs?.includes('opened') && branch.target && !visits.some(v=>matches(v) && v.frame>=visit.frame && v.frame<visit.restored!)) continue;
    if (input?.frame && (input.frame <= visit.frame || input.frame >= visit.restored)) continue;
    if (state.branches[key]?.needs?.includes('selection') && !visits.some(v=>v.selected && v.frame>visit.frame && v.frame<visit.restored!)) continue;
    frames.set('return',[visit.frame,visit.restored]);
    if (visit.rows && state.baselineFrame && state.baselineFrame < visit.frame)
      frames.set('rows',[state.baselineFrame,visit.frame,visit.restored]);
  }
  for (const selection of visits) {
    if (!selection.selected) continue;
    frames.set('selection',[selection.frame]);
    const closed = visits.find(v => v.frame < selection.frame && v.restored && v.restored > selection.frame && v.to === selection.from);
    if (!closed) continue;
    const reopened = visits.find(v => v.frame > closed.restored! && v.to === selection.from && v.unselected?.includes(selection.via) &&
      (!selection.countKey || v.unselected.includes(selection.countKey)));
    if (reopened) frames.set('reset',[selection.frame, closed.restored!, reopened.frame]);
  }
  for (const f of facts) {
    if (!f.frame) continue;
    if (f.action === 'replayMarkers') frames.set('replay',[f.frame]);
    if (f.action === 'imageRead') frames.set('image',[f.frame]);
    if (f.action !== 'write') continue;
    const writes = state.facts.filter(w => w.action === 'write' && w.object === f.object);
    const latest = writes.filter((w,i) => !writes.slice(i+1).some(n => n.field === w.field));
    if (latest.some(w=>!w.verified)) continue;
    const proofs = latest.map(w => prove(state.facts,{...w,kind:'persistent'}));
    if (!proofs.length || proofs.some(p=>!p.length)) continue;
    const all = [...new Set(proofs.flat().map(p=>p.frame!))].sort((a,b)=>a-b);
    frames.set('saved',all);
    if (latest.length>=2 && latest.some(w => w.replaced && w.branch===key && prove(state.facts,{...w,kind:'persistent',requireChange:true}).length))
      frames.set('edited',all);
  }
  return frames;
}

function visibleFrame(state:Mission,key:string,expected:string) {
  const branch=state.branches[key];
  const visits=(state.visits ?? []).filter(v=>v.branch===key);
  const within=(frame:number)=>visits.some(v=>!v.exit && onTarget(branch,v) && inScope(visits,v,frame));
  return observationsFor(state,key).find(o=>within(o.frame) && o.visible?.includes(expected))?.frame ??
    state.checks.find(c=>c.branch===key && c.ok && !c.outOfContext && c.match!=='absent' && c.expected===expected && within(c.frame))?.frame;
}

function comparisons(state:Mission, key:string) {
  const observations = observationsFor(state,key);
  return (state.branches[key].compare ?? []).map(rule=>{
    for (const after of observations) {
      if (after.op !== 'tap' || after.via !== rule.action) continue;
      const before = observations.find(o=>o.frame===after.before);
      const a = before?.controls?.find(c=>c.label===rule.label);
      const b = after.controls?.find(c=>c.label===rule.label);
      if (!before || !a || !b || a.kind!==b.kind || before.route!==after.route) continue;
      const left = a[rule.property], right = b[rule.property];
      if (left===undefined || right===undefined) continue;
      return {rule, frames:[before.frame,after.frame], left, right, ok:(left===right)===(rule.relation==='same')};
    }
    return {rule, ok:false};
  });
}

export function missingObservations(state:Mission,key:string) {
  const branch = state.branches[key];
  const visits = (state.visits ?? []).filter(v=>v.branch===key && !v.exit && onTarget(branch,v));
  const missing: string[] = [];

  if (branch.question) missing.push(branch.question);
  for (const {rule,ok} of comparisons(state,key)) {
    if (!ok) missing.push(rule.label + ' · ' + rule.property + ' ' + rule.relation);
  }
  if (!branch.target && branch.needs?.length && branch.needs.every(n=>['opened','return','rows'].includes(n)))
    missing.push('目标界面标识');
  if (branch.target && !visits.length && !branch.needs?.some(n=>n==='cycle'||n==='roundTrip')) missing.push('目标入口 '+branch.target);
  if (branch.target && branch.needs?.includes('opened') && !visits.some(v=>v.from!==v.to && (v.via===branch.target || v.targetSeen || v.aliasSeen || v.shortTarget)))
    missing.push('实际打开 '+branch.target);
  for (const expected of branch.observations ?? []) {
    if (!visibleFrame(state,key,expected)) missing.push(expected);
  }
  return missing;
}

export function complete(state: Mission, key: string) {
  const branch = state.branches[key];
  if (!branch || !(branch.needs?.length || branch.compare?.length) || missingObservations(state,key).length) return false;
  if (branch.needs?.includes('input') && branch.needs.includes('return') && !state.visits?.some(v=>v.branch===key && v.restored && !v.exit &&
    state.facts.some(f=>f.branch===key && f.action==='write' && f.verified && f.frame!>v.frame && f.frame!<v.restored!))) return false;
  const verified = evidence(state,key);
  if (branch.needs?.includes('content') && branch.needs.includes('return') &&
      !state.visits?.some(v=>v.branch===key && v.frame===verified.get('content')?.[0] && v.restored===verified.get('return')?.[1])) return false;
  return (branch.needs ?? []).every(need => verified.has(need));
}

// Once a scoped observation is complete, close only the surface that produced
// it. The exit still needs a fresh receipt and a matching origin to pass.
export function pendingReturn(state:Mission) {
  const key=state.objective;
  if (!key || key!==state.current || !state.page || state.page.error || state.pending) return false;
  const branch=state.branches[key];
  if (!branch.needs?.includes('return') || branch.needs.includes('reset') || missingObservations(state,key).length) return false;
  const visit=state.visits?.at(-1);
  if (!visit || visit.branch!==key || visit.restored || visit.exit || !onTarget(branch,visit) || visit.to===visit.from) return false;
  const verified=evidence(state,key);
  return !verified.has('return') && branch.needs.every(n=>n==='return' || verified.has(n));
}

export function readyToFinish(state: Mission) {
  const branches = Object.keys(state.branches);
  return (state.objective || state.deadline - state.created < 300_000) && branches.length > 0 &&
    !state.pending && (!state.draft || state.current && state.branches[state.current].needs?.includes('cycle') || !state.page?.items.some(c=>c.kind==='input'||c.kind==='custom')) && !state.page?.error &&
    branches.every(key => complete(state,key));
}

export function results(state: Mission) {
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const fact of state.facts) {
    if (fact.action !== 'write' || seen.has(fact.value)) continue;
    seen.add(fact.value);
    if (!state.facts.some(f=>f.object===fact.object && f.action==='save')) {
      lines.push((fact.verified?'现场核对':'未核实')+' · 输入 '+[fact.hint,fact.value].filter(Boolean).join(' ')+' · 现场 '+fact.frame);
      continue;
    }
    const {proof,read} = assessReadback(state.facts,{object:fact.object,field:fact.field,value:fact.value,kind:'persistent',requireChange:fact.replaced});
    if (read) {
      lines.push(['疑似缺陷',fact.hint || fact.field,'预期 '+fact.value,'实际 '+(read.value || '空值'),'现场 '+fact.frame,'现场 '+read.frame].join(' · '));
      continue;
    }
    lines.push(conclusion('写入并重新打开后读回 ' + [fact.hint, fact.value].filter(Boolean).join(' '),proof,true));
  }
  for (const [key,branch] of Object.entries(state.branches)) {
    const verified = evidence(state,key);
    if (branch.needs?.length || branch.compare?.length || branch.question) {
      const needs = branch.needs ?? [];
      const missing = needs.filter(n => !verified.has(n));
      const refs = [...new Set(needs.flatMap(n => verified.get(n) ?? []))].sort((a,b)=>a-b);
      const absent = missingObservations(state,key);
      const cycle=needs.includes('cycle') && fieldCycle(state,key,branch);
      const compared = comparisons(state,key);
      const mismatch=cycle && cycle.value!==cycle.actual || compared.some(item=>item.frames && !item.ok);
      const status = mismatch ? '疑似缺陷' : complete(state,key) ? '已核实' : '未核实';
      const meaning = {input:'输入已读回',opened:'已进入新界面',return:'已返回原布局',selection:'选项状态已变化',reset:'重开后选择已复位',
        rows:'可见列表和顺序一致',saved:'保存重开后读回',edited:'修改后保存回读',image:'插图保存后读回',replay:'回放含 A/C 且无 B',
        content:'目标页可见段落',cycle:'同一字段写入、清空后恢复',roundTrip:'列表变化后恢复初始可见条目及顺序',version:'目标页可见版本号'};
      const verifiedNames = needs.filter(n=>verified.has(n)).map(n=>meaning[n]);
      for (const item of compared) {
        if (!item.frames) continue;
        const {rule, frames, left, right} = item;
        refs.push(...frames);
        const property = rule.property==='selected' ? '选中状态' : '禁用状态';
        verifiedNames.push(rule.label+' '+property+' '+left+' → '+right+'，预期'+(rule.relation==='same'?'不变':'变化'));
      }
      const shown = state.visits?.find(v=>v.branch===key && v.versionShown && v.via===branch.target);
      if (shown) verifiedNames.push('界面版本 '+shown.versionShown+'（现场 '+shown.frame+'）');
      const gaps = [...missing.map(n=>meaning[n]), ...absent];
      if (cycle && cycle.value!==cycle.actual) {
        verifiedNames.push('预期 '+cycle.value+'，实际 '+(cycle.actual || '空值'));
        refs.push(...cycle.frames);
      }
      if (missing.includes('roundTrip') && state.baselineFrame && !observationsFor(state,key).some(o=>o.op==='scroll' && o.rows==='different'))
        gaps.push('滚动中途列表变化证据');
      for (const expected of branch.observations ?? []) {
        const frame=visibleFrame(state,key,expected);
        if (frame) {
          const icon=observationsFor(state,key).some(o=>o.frame===frame && o.icons?.includes(expected));
          verifiedNames.push((icon?'图标提示 ':'可见 ')+expected+'（现场 '+frame+'）');
          if (!refs.includes(frame)) refs.push(frame);
        }
      }
      lines.push([status,branch.name,...verifiedNames, ...refs.map(f=>'现场 '+f),gaps.length ? '缺少 '+gaps.join('、') : '',branch.reason].filter(Boolean).join(' · '));
      continue;
    }
    if (branch.status === 'blocked') lines.push('环境受阻 · ' + branch.risk + ' · ' + branch.reason);
    else if (!branch.evidence.length) lines.push((branch.attempts || state.checks.some(c=>c.branch===key) ? '未核实' : '未覆盖')+' · '+branch.risk);
    else lines.push('现场核对 · ' + branch.risk + ' · ' + branch.evidence.map(f=>'现场 '+f).join('、'));
  }
  if (!lines.length) lines.push('未核实 · 缺少目标证据');
  return lines;
}
