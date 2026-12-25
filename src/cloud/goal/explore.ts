import type { Mission } from './state.js';

import { prove } from './verdict.js';
import { conclusion } from './report.js';

export type Branch = {
  name: string; risk: string; status: 'active' | 'blocked' | 'done' | 'queued';
  origin: string[]; attempts: number; reason?: string; evidence: number[];
};

export function selectBranch(state: Mission, name: string, risk: string) {
  const key = risk.toLowerCase().replace(/[\s\p{P}\p{S}]/gu,'');
  if (!key || key.length > 140) return false;
  const old = state.branches[key];
  if (old?.status === 'blocked' || old?.status === 'done') return false;
  const previous = state.current && state.branches[state.current];
  if (previous && previous.status === 'active' && state.current !== key) {
    previous.status = previous.evidence.length ? 'done' : 'queued';
  }
  state.current = key;
  state.branches[key] ??= {name, risk, status:'active', attempts:0, origin: state.page?.items
    .filter(c=>c.tap && c.label && c.label !== '已隐藏').map(c=>c.label).slice(0,12) ?? [], evidence:[]};
  state.branches[key].status = 'active';
  state.progress = '正在核对 · ' + risk;
  return true;
}

export function results(state: Mission) {
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const fact of state.facts) {
    if (fact.action !== 'write' || seen.has(fact.value)) continue;
    seen.add(fact.value);
    const proof = prove(state.facts,{object:fact.object,field:fact.field,value:fact.value,kind:'persistent'});
    lines.push(conclusion('写入并重新打开后读回 ' + fact.value,proof,true));
  }
  for (const branch of Object.values(state.branches)) {
    if (branch.status === 'blocked') lines.push('环境受阻 · ' + branch.risk + ' · ' + branch.reason);
    else if (branch.status === 'queued' || !branch.evidence.length) lines.push('未覆盖 · ' + branch.risk);
    else lines.push('现场核对 · ' + branch.risk + ' · ' + branch.evidence.map(f=>'现场 '+f).join('、'));
  }
  if (!lines.length) lines.push('未核实 · 缺少目标证据');
  return lines;
}
