import type { Mission } from './state.js';
import type { Receipt, Command } from './transport.js';
import type { Fact } from './verdict.js';

function readField(page: Receipt, fact: Pick<Fact,'field'|'value'>) {
  const matches = page.items.filter(c => c.label === fact.value);
  if (matches.length !== 1) return false;
  const control = matches[0];
  if (control.kind === 'input' || control.kind === 'custom') return control.kind === (fact.field === 'editor' ? 'custom' : 'input');
  // A read-only detail page may expose the title and body as separate nodes.
  return (control.kind === 'StaticText' || !control.tap && control.kind === 'Button'
      || control.kind === 'Other' && page.items.some(c => c.tap && ['返回','Back'].includes(c.label)))
    && !page.items.some(c => c.kind === 'input' || c.kind === 'custom');
}

export function recordData(state: Mission, command: Command, result: Receipt) {
  const before = state.page;
  if (!before) return;
  if (command.op==='wait' && !result.error) {
    for (const f of state.facts) {
      if (f.action==='write' && !f.verified && f.object===state.draft && f.frame===before.frame && readField(result,f)) {
        f.verified=true;
        f.frame=result.frame;
      }
    }
  }
  if (!result.applied) return;
  const target = before.items.find(c => c.id === command.id);
  const value = command.value;
  if ((command.op === 'type' || command.op==='replace') && value && value.startsWith(state.tag + '-') && target) {
    const field = target.kind === 'custom' ? 'editor' : 'input';
    const verified = readField(result, {field, value});
    const object = command.op==='replace' ? state.reopened?.object : state.draft ?? value;
    if (!object) return;
    if (command.op==='replace') {
      const old = state.facts.find(f=>f.object===object && f.field===field && f.action==='read' && f.value===target.label && f.verified);
      if (!old || !readField(before,old)) return;
      state.reopened=undefined;
    }
    state.draft = object;
    state.facts.push({object, branch:state.current, field, hint:target.hint, value, action:'write', verified, frame:result.frame,
      replaced:command.op==='replace'});
  }
  if (command.op === 'tap' && target && ['保存','Save'].includes(target.label) && state.draft) {
    const object = state.draft;
    const all = state.facts.filter(f => f.object === object && f.action === 'write');
    const writes = all.filter((f,i)=>!all.slice(i+1).some(n=>n.field===f.field));
    const identified = writes.length > 0 && writes.every(f => f.verified && readField(before, f));
    state.facts.push({object, field:'', value:'', action:'save', verified:identified, frame:result.frame});
    if (identified && before.fixtureVisible) state.facts.push({object,field:'image',value:state.tag,action:'imageSaved',verified:true,frame:result.frame});
    state.draft = undefined;
  }
}

export function recordReopen(state: Mission, command: Command, outcome: Receipt) {
  const before = state.page;
  if (!before || outcome.error) return;
  const target = before.items.find(c => c.id === command.id);
  const all = state.facts.filter(f => f.action === 'write');
  const writes = all.filter((f,i)=>f.verified && !all.slice(i+1).some(n=>n.object===f.object && n.field===f.field));
  if (command.op === 'back' || command.op === 'type' || target?.label === '返回' || target?.label === 'Back') {
    state.reopened = undefined;
    return;
  }
  if (state.reopened && outcome.frame > state.reopened.frame) {
    const { object } = state.reopened;
    if (outcome.items.some(c => c.tap && c.kind !== 'StaticText' && writes.some(f => c.label.includes(f.value)))
      && !outcome.items.some(c => c.tap && ['返回','Back'].includes(c.label))) {
      state.reopened = undefined;
      return;
    }
    for (const f of writes.filter(f => f.object === object)) {
      if (readField(outcome, f) && !state.facts.some(n=>n.object===object && n.field===f.field && n.frame===outcome.frame && n.action==='read'))
        state.facts.push({...f, action:'read', frame:outcome.frame});
    }
    recordDifferences(state,object,outcome);
    recordImage(state,object,outcome);
    return;
  }
  if (!outcome.applied || command.op !== 'tap' || !target?.tap) return;
  const matches = writes.filter(f => target.label.split(/\s+/).includes(f.value));
  const objects = new Set(matches.map(f => f.object));
  if (objects.size !== 1) return;
  const object = matches[0].object;
  if (!state.facts.some(f => f.object === object && f.action === 'save' && f.verified)) return;
  if (before.items.filter(c => matches.some(f => c.label.includes(f.value))).length !== 1) return;
  if (outcome.items.some(c => c.tap && c.label === target.label)) return;
  if (!outcome.items.some(c => matches.some(f => c.label === f.value)) && !outcome.items.some(c => c.tap && ['返回','Back'].includes(c.label))) return;
  state.reopened = {object, frame:outcome.frame};
  state.facts.push({object, action:'reopen', field:'', value:'', verified:true, frame:outcome.frame});
  for (const f of writes.filter(f => f.object === object)) {
    if (readField(outcome, f)) state.facts.push({...f, action:'read', frame:outcome.frame});
  }
  recordDifferences(state,object,outcome);
  recordImage(state,object,outcome);
}

function recordImage(state:Mission,object:string,page:Receipt) {
  if (!page.fixtureVisible || !state.reopened) return;
  const saved = state.facts.slice().reverse().find(f=>f.object===object && f.action==='imageSaved' && f.verified);
  if (!saved || saved.frame!>=state.reopened.frame) return;
  if (!state.facts.some(f=>f.object===object && f.action==='read' && f.frame!>=state.reopened!.frame && f.verified)) return;
  state.facts.push({...saved,branch:state.current,action:'imageRead',frame:page.frame});
}

function recordDifferences(state: Mission, object: string, page: Receipt) {
  const writes=state.facts.filter(f=>f.object===object && f.action==='write' && f.verified);
  if (writes.length<2 || !page.items.some(c=>c.kind==='custom'||c.kind==='input')) return;
  const fields=writes.filter((f,i)=>!writes.slice(i+1).some(w=>w.field===f.field));
  for (const field of fields) {
    const matches=page.items.filter(c=>c.kind===(field.field==='editor'?'custom':'input') && c.hint===field.hint);
    if (matches.length!==1 || matches[0].label!=='' || matches[0].disabled || !field.hint) continue;
    if (!fields.some(other=>other.field!==field.field && readField(page,other))) continue;
    state.facts.push({...field,action:'read',value:'',verified:true,frame:page.frame});
  }
}
