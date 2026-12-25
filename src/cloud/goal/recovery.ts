import type { Mission } from './state.js';
import type { Command, Receipt } from './transport.js';

function signature(page: Receipt, command: Pick<Command,'op'|'id'|'value'>) {
  const target = page.items.find(item=>item.id===command.id);
  return JSON.stringify([command.op,target?.kind,target?.label,target?.bounds,command.value,
    page.items.filter(c=>c.tap || c.kind==='input'|| c.kind==='custom')
      .map(c=>[c.kind,c.label,c.bounds,c.tap,c.focus])]);
}

export function alreadyTried(state: Mission, command: Pick<Command,'op'|'id'|'value'>) {
  if (!state.page || ['wait','observe','capture'].includes(command.op)) return false;
  return state.failedActions.includes(signature(state.page,command));
}

export function afterAttempt(state: Mission, command: Command, result: Receipt) {
  if (!state.page || ['wait','observe','capture'].includes(command.op)) return;
  const before = signature(state.page,command);
  const next = { ...command, id:command.id?.replace(/^\d+\./,result.frame+'.') };
  if (result.error || before === signature(result,next)) {
    if (!state.failedActions.includes(before)) state.failedActions.push(before);
    blockOrRetry(state,result.error || '页面没有变化');
  }
}

export function blockOrRetry(state: Mission, reason: string) {
  const active = state.current && state.branches[state.current];
  if (!active || active.status === 'blocked') return;
  if (++active.attempts < 2) {
    state.progress = '正在寻找其他路径 · ' + reason;
    return;
  }
  active.status='blocked';
  active.reason=reason;
  state.current=undefined;
  state.progress='已保留受阻场景，继续探索';
}
