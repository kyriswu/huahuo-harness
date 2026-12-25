import type { Mission } from './state.js';
import type { Receipt, Command } from './transport.js';

export function recordData(state: Mission, command: Command, result: Receipt) {
  const before = state.page;
  if (!before || !result.applied) return;
  const target = before.items.find(c => c.id === command.id);
  const value = command.value;
  if (command.op === 'type' && value && value.startsWith(state.tag + '-') && target) {
    const field = target.kind === 'custom' ? 'editor' : 'input';
    const verified = result.items.some(c => c.label === value);
    const object = state.draft ?? value;
    state.draft = object;
    state.facts.push({object, field, value, action:'write', verified, frame:result.frame});
  }
  if (command.op === 'tap' && target && ['保存','Save'].includes(target.label) && state.draft) {
    const object = state.draft;
    const writes = state.facts.filter(f => f.object === object && f.action === 'write' && f.verified);
    const identified = writes.some(f => before.items.some(c => c.label === f.value));
    state.facts.push({object, field:'', value:'', action:'save', verified:identified, frame:result.frame});
    state.draft = undefined;
  }
}

export function recordReopen(state: Mission, command: Command, outcome: Receipt) {
  const before = state.page;
  if (!before || !outcome.applied || command.op !== 'tap') return;
  const target = before.items.find(c => c.id === command.id);
  if (!target?.tap) return;
  const writes = state.facts.filter(f => f.action === 'write' && f.verified);
  const matches = writes.filter(f => target.label.includes(f.value));
  const objects = new Set(matches.map(f => f.object));
  if (objects.size !== 1) return;
  const object = matches[0].object;
  if (!state.facts.some(f => f.object === object && f.action === 'save' && f.verified)) return;
  if (before.items.filter(c => matches.some(f => c.label.includes(f.value))).length !== 1) return;
  if (!outcome.items.some(c => matches.some(f => c.label === f.value))) return;
  if (outcome.items.some(c => c.tap && c.label === target.label)) return;
  state.facts.push({object, action:'reopen', field:'', value:'', verified:true, frame:outcome.frame});
  for (const f of writes.filter(f => f.object === object)) {
    if (outcome.items.some(c => c.label === f.value)) state.facts.push({...f, action:'read', frame:outcome.frame});
  }
}
