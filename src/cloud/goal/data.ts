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
    state.facts.push({object:state.tag,field,value,action:'write',verified,frame:result.frame});
  }
  if (command.op === 'tap' && target?.label === '保存') {
    state.facts.push({object:state.tag,field:'',value:'',action:'save',verified:true,frame:result.frame});
  }
}
