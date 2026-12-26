import type { Mission } from './state.js';
import type { Command, Receipt } from './transport.js';

type Control = Receipt['items'][number];
export type Transition = { from: string; via: string; role?: Control['role']; to: string; frame: number; restored?: number;
  branch?: string; exit?: boolean; rows?: boolean; selected?: boolean; unselected?: string[];
  control?: string; before?: string; anchors?: string[]; child?: string; object?: string;
  countKey?: string; countBefore?: number; countAfter?: number;
  targetSeen?: boolean;
  aliasSeen?: boolean;
  shortTarget?: boolean;
  versionShown?: string;
  through?: number;
  protectedOrigin?: boolean;
  options?: string[];
  surface?:string;
};

// Route identity excludes content, widget coordinates and transient frame IDs.
// It guides exploration only. Assertions and actions always use the live frame.
export function route(page: Receipt) {
  return JSON.stringify(page.items.flatMap(c => {
    if (c.kind === 'input' || c.kind === 'custom') return [[c.kind,c.hint ?? '']];
    if (!c.label || c.label === '已隐藏') return [];
    // The same toolbar may host different content. Keep stable headings and
    // visible disabled actions, excluding private or changing text.
    if (!c.tap && !c.iconHint && c.region !== 'header' && c.kind!=='Button' && !c.role) return [];
    if (c.paragraph || c.label.startsWith('QA') || c.kind==='ScrollView') return [];
    return [[c.kind, c.role ?? '',c.label.replace(/QA[a-f0-9]{8}-[\w-]+/g,'#').replace(/\b\d{1,3}:\d{2}\b/g,'#')]];
  }).sort());
}

export function controlKey(page: Receipt, c: Control) {
  const peers = page.items.filter(n=>n.kind===c.kind && n.label===c.label && n.role===c.role);
  return JSON.stringify([c.kind,c.role,c.label,peers.length>1 ? peers.indexOf(c) : 0]);
}

export function viewKey(page: Receipt) {
  const controls = page.items.filter(c=>c.tap || c.scroll || c.kind==='input' || c.kind==='custom');
  return JSON.stringify([page.protected,controls.map(c=>[c.kind,c.role,c.hint,c.selected,c.focus,c.disabled,
    c.kind==='input'||c.kind==='custom' ? c.label : '',c.tap,c.scroll])]);
}

function anchors(page: Receipt) {
  return page.items.filter(c=>c.tap && c.label && c.kind!=='input' && c.kind!=='custom')
    .map(c=>controlKey(page,c));
}

function childKey(page: Receipt) {
  return JSON.stringify([exitControl(page)?.label,page.items.filter(c=>c.kind==='input'||c.kind==='custom').map(c=>c.kind)]);
}

export function sameOrigin(visit: Transition, page: Receipt) {
  if (visit.protectedOrigin && page.protected!=='unchanged') return false;
  if (visit.object && page.items.filter(c=>c.label===visit.object).length!==1) return false;
  if (visit.from===route(page)) return true;
  const current = anchors(page);
  const common = visit.anchors?.filter(a=>current.includes(a)) ?? [];
  if (visit.object && visit.control && common.includes(visit.control) && common.length>=2) return true;
  return !!visit.control && common.includes(visit.control) && common.length>=3 &&
    common.length>=Math.max(current.length,visit.anchors!.length)-1;
}

export function transition(state: Mission, command: Command, page: Receipt) {
  const before = state.page;
  if (!before || !page.applied || page.error || command.op !== 'tap') return;
  const target = before.items.find(c => c.id === command.id);
  if (!target) return;
  const from = route(before), to = route(page);
  if (from === '[]' || to === '[]') return;
  const visits = state.visits ??= [];
  const outward = visits.slice().reverse().find(v => !v.restored && !v.exit && !v.selected && sameOrigin(v,page) &&
    (v.to===from || (v.child===childKey(before) && !!exitControl(before) && v.to!==v.from)));
  // A back button can open a confirmation sheet instead of leaving.
  // Use the newly available local dismissal to identify the new surface.
  const opensPanel = !outward && !before.items.some(c=>c.role==='dismiss') &&
    page.items.some(c=>c.role==='dismiss' && c.tap) && from!==to;
  const reversed = outward && outward.branch===state.current && outward.to===from &&
    outward.from===to && !target.selected && !before.items.some(c=>c.kind==='custom'||c.kind==='input') &&
    before.items.filter(c=>c.tap && c.label===target.label).length===1 &&
    !page.items.some(c=>c.label===target.label) && page.items.some(c=>c.tap && c.label===outward.via);
  const exit = !opensPanel && (target.role === 'dismiss' || exitControl(before)?.id === target.id || !!reversed);
  const next: Transition = { from, to, via:target.label, role:target.role, frame:page.frame,
    branch:state.current, exit, control:controlKey(before,target), before:viewKey(before),
    anchors:anchors(before), child:childKey(page),
    options:page.items.filter(c=>c.tap && !c.disabled && c.label && !c.label.startsWith(state.tag)).map(c=>c.label),
    surface:page.items.find(c=>c.region==='header' && !c.tap && c.label!=='已隐藏' && c.label)?.label,
    protectedOrigin:before.protected==='initial' || before.protected==='unchanged' };
  const focus = state.current && state.branches[state.current].target;
  if (focus && page.items.some(c=>c.kind!=='input' && c.kind!=='custom' &&
      (c.label===focus && !c.tap && !before.items.some(n=>n.label===focus && !n.tap) ||
       c.kind==='StaticText' && c.label.includes(focus) && c.label.length<=focus.length+6 &&
       page.items.some(n=>n.role==='dismiss' && n.bounds[1]<c.bounds[3] && n.bounds[3]>c.bounds[1])))) next.targetSeen=true;
  const branch=state.current && state.branches[state.current];
  if (focus && target.label.length>=2 && (focus.startsWith(target.label) || target.label.startsWith(focus)) && target.label!==focus &&
      before.items.filter(c=>c.tap && c.label.length>=2 && (focus.startsWith(c.label) || c.label.startsWith(focus))).length===1 &&
      branch && branch.observations?.length && branch.observations.every(value=>page.items.some(c=>c.label===value && !c.disabled)))
    next.shortTarget=true;
  if (branch && branch.alias===target.label && page.items.some(c=>c.region==='header' && c.label===target.label &&
      !c.disabled && (!c.tap || c.kind==='Other'))) next.aliasSeen=true;
  if (focus && (target.label===focus && from!==to && page.items.some(c=>c.label===focus) || next.aliasSeen)) {
    const version = page.items.find(c=>c.kind==='StaticText' && /^v?\d+\.\d+\.\d+([-.][\w.]+)?$/i.test(c.label));
    if (version) next.versionShown=version.label;
  }
  const marker = before.items.find(c=>c.label.startsWith(state.tag+'-') && !c.label.includes(' '));
  if (state.reopened && marker && state.facts.some(f=>f.object===state.reopened?.object && f.value===marker.label && f.verified)) next.object=marker.label;
  const same = page.items.filter(c=>c.kind===target.kind && c.label===target.label);
  if (!target.selected && same.length===1 && same[0].selected) next.selected = true;
  // Some controls expose selection only as a counter on the enclosing panel.
  if (!exit && same.length===1 && childKey(before)===childKey(page)) {
    for (const counter of page.items) {
      const match = counter.label.match(/^(.{1,32})[（(](\d{1,3})[)）]$/);
      if (!match || !counter.tap || !exitControl(page) || Number(match[2])!==1) continue;
      const previous = before.items.filter(c=>c.kind===counter.kind && c.label===match[1] && c.tap);
      if (previous.length===1) {
        next.selected=true;
        next.countKey=match[1];
        next.countBefore=0;
        next.countAfter=1;
      }
    }
  }
  if (from !== to) next.unselected = page.items.filter(c=>c.tap && c.selected === false &&
    page.items.filter(n=>n.label===c.label).length===1).map(c=>c.label);
  // Native sheets and full-screen routes can pop several layers at once.
  // Close only a connected chain of visits, preserving the actual exit frame.
  if (from !== to && exit && !outward) {
    const path = visits.filter(v=>!v.exit && !v.selected && !v.restored && !v.through && v.from!==v.to);
    const start = path.map(v=>sameOrigin(v,page)).lastIndexOf(true);
    const chain = path.slice(start);
    const last = chain.at(-1);
    const sameChild = last?.to===from || (last?.child===childKey(before) && target.role==='dismiss' &&
      before.items.some(c=>c.kind==='input' && c.label.startsWith(state.tag+'-')));
    if (start>=0 && chain.length>1 && sameChild &&
        chain.every((v,i)=>i===0 || chain[i-1].to===v.from)) {
      chain[0].restored=page.frame;
      chain[0].rows=page.rows==='unchanged';
      for (const step of chain.slice(1)) step.through=page.frame;
      state.history.push('现场 '+page.frame+' · 跨层返回 · '+chain.map(v=>v.via).join(' → '));
    }
  }
  if (from !== to && outward && exit) {
    outward.restored = page.frame;
    outward.rows = page.rows === 'unchanged';
    state.history.push('现场 ' + page.frame + ' · 返回原页面布局 · ' + outward.via + '（现场 ' + outward.frame + '）');
  }
  visits.push(next);
}

// Prefer a single scoped dismissal over leaving the whole page. Never guess
// between competing dismissals or use "cancel order", "close account", etc.
export function exitControl(page: Receipt): Control | undefined {
  const controls = page.items.filter(c => c.tap && !c.disabled);
  const groups = [
    controls.filter(c=>c.role==='dismiss' && c.kind==='Button'),
    controls.filter(c=>c.role==='dismiss' && (c.bounds[0]!==0 || c.bounds[1]!==0)),
    controls.filter(c=>c.role==='dismiss'),
    controls.filter(c=>/^(?:关闭|取消|返回工具栏|收起键盘|Close|Cancel|Dismiss|Hide keyboard)$/i.test(c.label)),
    controls.filter(c=>/^(?:返回|Back)$/i.test(c.label)),
  ];
  const matches = groups.find(items=>items.length);
  if (controls.filter(c=>c.role==='dismiss' && c.kind!=='Button').length>0 &&
      controls.filter(c=>c.role==='dismiss' && c.kind==='Button').length===1 &&
      controls.some(c=>c.role==='dismiss' && c.kind!=='Button' && (c.bounds[0]!==0 || c.bounds[1]!==0))) return;
  if (matches?.length !== 1 || controls.some(c=>c.label===matches[0].label && c.id!==matches[0].id)) return;
  return matches[0];
}

export function guidance(state: Mission) {
  const page = state.page!;
  const current = route(page);
  const visits = (state.visits ?? []).filter(v=>v.from === current || v.restored && sameOrigin(v,page));
  const visited = visits.map(v=>v.via);
  const available = page.items.filter(c=>c.tap && !visits.some(v=>v.control === controlKey(page,c)));
  const explored = new Map<string, {via:string; surface?:string; options:string[]; returned:boolean}>();
  for (const v of state.visits ?? []) {
    if (v.exit || v.selected || v.from===v.to) continue;
    const options = v.options?.filter(label=>!state.visits?.some(n=>n.from===v.to && n.via===label)) ?? [];
    explored.set(v.to,{via:v.via,surface:v.surface,options:options.slice(0,12),returned:!!(v.restored||v.through)});
  }
  return { visited:[...new Set(visited)], fresh:available.map(c=>c.label).slice(0,24),
    explored:[...explored.values()].slice(-16),
    capabilities:available.filter(c=>c.role).map(c=>[c.label,c.role]),
    matching:available.filter(c=>c.label.length>=2 && state.goal.includes(c.label)).map(c=>c.label),
    back:exitControl(page)?.label };
}

export function plannerPage(page: Receipt) {
  // Relative layout is a hint. The model never receives a coordinate action.
  const width = Math.max(1,...page.items.map(c=>c.bounds[2]));
  const height = Math.max(1,...page.items.map(c=>c.bounds[3]));
  const zone = (start:number,end:number,size:number)=>Math.min(4,Math.floor(5*(start+end)/(2*size)));
  return {frame:page.frame, rows:page.rows, protected:page.protected, event:page.event,
    items:page.items.map(({bounds:[x,y,r,b],...item})=>({
      ...item,position:[zone(x,r,width),zone(y,b,height)], overlay:x===0 && y===0 && r===width && b===height || undefined
    }))};
}

// Let the planner see newly discovered actions before a previously generated
// script dismisses the surface. Never force the action or repeat the pause.
export function unplannedChoices(state: Mission, startFrame: number, leaving: boolean) {
  const page = state.page!;
  if (!leaving || page.frame === startFrame || state.objective || state.deadline-state.created < 300_000 ||
      state.deadline-Date.now()<35_000) return [];
  const visited = state.visits ?? [];
  return page.items.filter(c=>c.tap && c.role && c.role!=='dismiss' &&
    !visited.some(v=>v.role===c.role && v.via===c.label)).map(c=>c.label);
}

// A check phrased as "after returning" is premature while the observed
// overlay is still open. Keep its raw result but exclude it from proof.
export function prematureReturnCheck(state: Mission, reason: string) {
  const page = state.page;
  if (!page || !/返回后|回到|退出后|关闭后|恢复原|after (?:return|clos|dismiss)/i.test(reason)) return false;
  const last = state.visits?.at(-1);
  return !!last && last.role !== 'dismiss' && last.from !== last.to &&
    last.to === route(page) && exitControl(page)?.role === 'dismiss';
}

export function recoverableExit(state: Mission, stagnant: number) {
  const page = state.page;
  if (!page || state.deadline - Date.now() <= 8_000) return;
  const exit = exitControl(page);
  if (exit?.role !== 'dismiss') return;
  if (stagnant>=1 && state.facts.some(f=>f.action==='write' && !f.verified && f.object===state.draft) && !page.protected) return exit;
  if (state.current && state.branches[state.current].needs?.includes('reset') && state.visits?.at(-1)?.selected) return exit;
  if (state.current && state.branches[state.current].needs?.includes('return') &&
      state.branches[state.current].needs?.includes('selection') && state.visits?.at(-1)?.selected) return exit;
  if (page.items.filter(c => c.tap).length !== 1) return;
  if ((state.rounds === 0 && page.protected) || stagnant >= 1 ||
      page.items.some(c => c.role === 'shutter' || c.role === 'acceptPhoto')) return exit;
}
