import type { Mission, Observation } from './state.js';
import type { Command, Receipt } from './transport.js';
import type { Branch } from './explore.js';
import { route } from './navigation.js';

// Keep only the evidence needed for a decision. User material, raw rows
// and hashes remain on the device. A missing field is not an empty field.
export function observe(state:Mission,page:Receipt,command?:Command) {
  const control = state.page?.items.find(c=>c.id===command?.id);
  const visible = page.items.filter(c=>c.label && c.label!=='已隐藏' && !(c.iconHint && c.disabled));
  const fields = page.items.filter(c=>c.kind==='input'||c.kind==='custom');
  const branch = state.current && state.branches[state.current];
  const evidenceLabels = new Set(branch ? [...(branch.observations ?? []), ...(branch.compare ?? []).map(c=>c.label)] : []);
  const observation:Observation = {
    before:command && state.page?.frame, route:route(page), direction:command?.direction,
    frame:page.frame,branch:state.current,op:command?.op ?? 'start',via:control?.label,rows:page.rows,
    content:visible.some(c=>c.paragraph && c.region==='content' && !c.tap && !c.disabled),
    visible:visible.filter(c=>c.region!=='field' && c.label.length<=40 &&
      evidenceLabels.has(c.label)).map(c=>c.label),
  };
  // Record only declared subjects, never an arbitrary value or an inferred
  // absence. A missing or duplicated subject cannot establish a property.
  if (branch && branch.compare?.length) {
    observation.controls = [...evidenceLabels].flatMap(label=>{
      const peers = visible.filter(c=>c.label===label && c.region!=='field' && !c.iconHint);
      if (peers.length!==1) return [];
      const {kind, selected, disabled} = peers[0];
      return [{label, kind, selected, disabled}];
    });
  }
  const icons=visible.filter(c=>c.iconHint && !c.disabled && observation.visible?.includes(c.label)).map(c=>c.label);
  if (icons.length) observation.icons=icons;
  if (fields.length && !page.protected && !page.items.some(c=>c.role==='dismiss' &&
      fields.some(f=>c.bounds[1]<f.bounds[3] && c.bounds[3]>f.bounds[1]))) {
    observation.fields = fields.filter(c=>!c.disabled && (c.label==='' || c.label.startsWith(state.tag+'-')))
      .map(c=>({kind:c.kind,hint:c.hint,value:c.label}));
  }
  (state.observations ??= []).push(observation);
}

export function observationsFor(state:Mission,key:string) {
  return (state.observations ?? []).filter(o=>o.branch===key);
}

export function roundTrip(state:Mission,key:string,branch:Branch) {
  const observations = observationsFor(state,key);
  const initial = state.baselineFrame;
  if (!initial) return;
  const moved = observations.find(o=>o.frame>initial && o.op==='scroll' && o.rows==='different');
  if (!moved) return;
  const restored = observations.find(o=>o.frame>moved.frame && o.rows==='unchanged' &&
    (branch.target ? o.op==='tap' && o.via===branch.target : o.op==='scroll'||o.op==='tap'));
  if (restored) return [initial,moved.frame,restored.frame];
}

// Require a unique, readable field and a second independent marker on
// the same draft. A different editor or an obscured field breaks the chain.
export function fieldCycle(state:Mission,key:string,branch:Branch) {
  const observations = observationsFor(state,key);
  for (const write of state.facts) {
    if (write.branch!==key || write.action!=='write' || !write.verified || !write.frame || !write.hint) continue;
    if (branch.target && write.hint!==branch.target) continue;
    const anchor = state.facts.find(f=>f.action==='write' && f.verified && f.branch===key &&
      f.object===write.object && f.value!==write.value && f.frame!<write.frame!);
    if (!anchor) continue;
    const read = (o:Observation) => {
      if (!o.fields || o.fields.filter(c=>c.value===anchor.value).length!==1) return;
      const fields=o.fields.filter(c=>c.kind===(write.field==='editor'?'custom':'input') && c.hint===write.hint);
      if (fields.length===1) return fields[0].value;
    };
    const start = observations.findIndex(o=>o.frame===write.frame && read(o)===write.value);
    if (start<0) continue;
    let changed:Observation|undefined;
    for (const o of observations.slice(start+1)) {
      const value=read(o);
      if (value===undefined) break;
      if (!changed && value==='' && o.op==='tap' && (!branch.steps || o.via===branch.steps[0])) changed=o;
      else if (changed && o.op==='tap' && o.via!==changed.via && (!branch.steps || o.via===branch.steps[1])) {
        return {frames:[write.frame,changed.frame,o.frame],value:write.value,actual:value};
      }
    }
  }
}
