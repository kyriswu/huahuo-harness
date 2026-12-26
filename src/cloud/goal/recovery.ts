import type { Mission } from './state.js';
import type { Command, Receipt } from './transport.js';
import { viewKey, controlKey, exitControl, route, sameOrigin } from './navigation.js';
import { evidence } from './explore.js';

function signature(page: Receipt, command: Pick<Command,'op'|'id'|'value'|'direction'>) {
  const target = page.items.find(item=>item.id===command.id);
  const scope = target?.role === 'dismiss' ? 'exit:' : '';
  if (command.op==='type' && target) return JSON.stringify([command.op,controlKey(page,target),viewKey(page)]);
  return scope + JSON.stringify([command.op,target && controlKey(page,target),command.value,command.direction,viewKey(page)]);
}

export function alreadyTried(state: Mission, command: Pick<Command,'op'|'id'|'value'|'direction'>) {
  if (!state.page || ['wait','observe','capture','look'].includes(command.op)) return false;
  if (state.failedActions.includes(signature(state.page,command))) return true;
  const page = state.page;
  const target = page.items.find(c=>c.id===command.id);
  if (target && command.op==='type' && state.facts.some(f=>f.action==='write' && !f.verified && f.hint===target.hint &&
      f.field===(target.kind==='custom'?'editor':'input'))) return true;
  if (!target || command.op!=='tap' || exitControl(page)?.id===target.id) return false;
  const matching = (state.visits ?? []).filter(v=>v.control===controlKey(page,target) &&
    sameOrigin(v,page) && !v.exit && !v.selected && v.from!==v.to);
  if (matching.some(v=>v.through && v.branch===state.current)) return true;
  if (matching.length>=2 && matching.every(v=>v.branch===state.current) && !target.role) return true;
  const previous = (state.visits ?? []).filter(v=>sameOrigin(v,page) && v.control===controlKey(page,target) &&
    (v.before===viewKey(page) || v.object && page.items.some(c=>c.label===v.object)) && v.restored);
  if (!previous.length) {
    const repeated = (state.visits ?? []).filter(v=>v.control===controlKey(page,target) && sameOrigin(v,page) &&
      !v.exit && !v.selected);
    if (repeated.length>=2) return true;
    return false;
  }
  if (state.current && previous.length===1 && state.branches[state.current].needs?.includes('selection') && !evidence(state,state.current).has('selection')) return false;
  if (state.current && previous.length===1 && state.branches[state.current].needs?.includes('input') && !evidence(state,state.current).has('input')) return false;
  if (state.current && state.branches[state.current].needs?.includes('reset') && previous.length===1 &&
      evidence(state,state.current).has('selection') && !evidence(state,state.current).has('reset')) return false;
  // Allow a new risk to use a known entry, but do not let renaming it reset the loop.
  return previous.length >= 2 || previous.some(v=>v.branch===state.current);
}

export function afterAttempt(state: Mission, command: Command, result: Receipt) {
  if (result.recovered && !result.applied && result.error==='重连后现场已更新，原指令未执行') return;
  if (state.visits?.at(-1)?.frame===result.frame && state.visits.at(-1)?.selected) return;
  if (!state.page || result.event || ['wait','observe','capture','look'].includes(command.op)) return;
  const before = signature(state.page,command);
  const target = state.page.items.find(c=>c.id===command.id);
  const next = { ...command, id:target && result.items.find(c=>controlKey(result,c)===controlKey(state.page!,target))?.id };
  // A rotating banner or a timer cannot turn an unchanged control into
  // an untried path. Keep the failure scoped to the stable control layout.
  if (command.op==='scroll' && result.applied && result.rows==='unchanged' && route(state.page)===route(result)) {
    state.failedActions.push(before);
    state.progress='滚动后可见条目未变，请换入口';
    return;
  }
  if (command.op==='type' && result.applied && result.error) {
    // A write with no readback is uncertain, not evidence that all routes failed.
    state.failedActions.push(before);
    state.progress='等待输入读回';
    return;
  }
  const moved = route(state.page)!==route(result) && state.visits?.at(-1)?.frame===result.frame;
  if (result.error || before === signature(result,next) && !moved && (command.op!=='scroll' || route(state.page)===route(result))) {
    if (state.failedActions.includes(before)) return;
    state.failedActions.push(before);
    if (command.op!=='scroll' && !(target?.role==='dismiss' && state.page.items.some(c=>c.kind==='input' && c.label.startsWith(state.tag+'-'))))
      blockOrRetry(state,result.error || '页面没有变化');
  } else if (result.applied) {
    // A confirmed detour starts a new visit. Only release local, reversible
    // exits. A wait, ambiguous receipt or re-labelled scenario cannot do so.
    state.failedActions = state.failedActions.filter(action=>!action.startsWith('exit:'));
  }
}

export function blockOrRetry(state: Mission, reason: string) {
  const active = state.current && state.branches[state.current];
  if (!active || active.status === 'blocked') return;
  // An explicit objective owns all attempts. A route can fail without
  // invalidating the question or detaching subsequent observations.
  if (++active.attempts < 2 || state.current === state.objective) {
    state.progress = '正在寻找其他路径 · ' + reason;
    return;
  }
  active.status='blocked';
  active.reason=reason;
  state.current=undefined;
  state.progress='已保留受阻场景，继续探索';
}

export function progress(state: Mission) {
  const checks = new Set(state.checks.filter(c=>c.ok && !c.outOfContext).map(c=>JSON.stringify([c.branch,c.match,c.expected])));
  const facts = new Set(state.facts.filter(f=>f.verified).map(f=>JSON.stringify([f.object,f.field,f.action,f.value])));
  const routes = new Set((state.visits ?? []).filter(v=>!v.exit && (v.from!==v.to || v.selected)).map(v=>JSON.stringify([v.from,v.control,v.to,v.selected])));
  const verified = Object.keys(state.branches).reduce((n,key)=>n+evidence(state,key).size,0);
  const observations = new Set(state.observations?.flatMap(o => o.visible?.map(label=>JSON.stringify([o.branch,label])) ?? []));
  return checks.size+facts.size+routes.size+verified+observations.size;
}

/** Use only current, unique controls. A visited page is a hint to re-enter,
 * never a source of executable IDs or an assertion about the present. */
export function nextAction(state: Mission, stagnant: number): Omit<Command,'seq'|'frame'> | undefined {
  const page = state.page;
  const branch = state.current && state.branches[state.current];
  if (!page || !branch || state.pending || state.draft || page.protected === 'different') return;
  const tap = (id:string) => ({op:'tap',id});
  const live = page.items.filter(c=>c.tap && !c.disabled && c.label && !c.iconHint);
  const target = branch.alias || branch.target;
  const needsEntry = target && branch.needs?.includes('opened') && !evidence(state,state.current!).has('opened');
  if (needsEntry) {
    const matches = live.filter(c=>c.label===target);
    if (matches.length===1 && !alreadyTried(state,tap(matches[0].id)) && matches[0].role !== 'compound') return tap(matches[0].id);
  }
  if (!stagnant && !page.error) return;
  // Recheck uncertain reads once. A write with uncertain outcome is never replayed.
  const latest = state.observations?.at(-1);
  if (page.error && !page.applied && (page.recovered || !live.length) && page.frame!==latest?.frame && !state.facts.some(f=>!f.verified && f.action==='write')) {
    return {op:'observe'};
  }
  const exit = exitControl(page);
  const visit = state.visits?.slice().reverse().find(v=>v.branch===state.current && v.to===route(page) &&
    !v.exit && !v.selected && !v.through && !v.restored && v.from!==v.to);
  const safeExit = exit && !alreadyTried(state,tap(exit.id)) && !page.items.some(c=>c.kind==='input'||c.kind==='custom');
  if (safeExit && !visit && exit.role==='dismiss' && !page.items.some(c=>c.kind==='input'||c.kind==='custom')) return tap(exit.id);
  if (!needsEntry || page.protected || page.items.some(c=>c.kind==='custom'||c.kind==='input')) return;
  // A known route is relevant only if it revealed the requested control.
  // Re-resolve the entrance, and never use a previous target's frame ID.
  const candidates = (state.visits ?? []).filter(v=>v.branch!==state.current && v.options?.includes(target) &&
    !v.exit && !v.selected && v.from===route(page));
  const entrances = live.filter(c=>c.role===undefined && candidates.some(v=>v.control===controlKey(page,c)));
  if (entrances.length===1 && !alreadyTried(state,tap(entrances[0].id))) return tap(entrances[0].id);
  const scroll = page.items.filter(c=>c.scroll && !c.disabled);
  if (scroll.length===1 && !page.items.some(c=>c.role==='dismiss')) {
    for (const direction of ['up','down'] as const) {
      const move={op:'scroll',id:scroll[0].id,direction};
      if (alreadyTried(state,move) || state.observations?.some(o=>o.branch===state.current && o.op==='scroll' &&
        o.route===route(page) && o.direction===direction && o.rows!=='different')) continue;
      const attempts = state.observations?.filter(o=>o.branch===state.current && o.op==='scroll' && o.direction===direction) ?? [];
      if (attempts.length>=2) continue;
      return move;
    }
  }
  if (safeExit && visit && !visit.options?.some(label=>label===target)) return tap(exit.id);
}
