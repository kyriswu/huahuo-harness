export type Fact = {
  object: string;
  action: string;
  field: string;
  value: string;
  verified?: boolean;
  frame?: number;
};
export type Expectation = {
  object: string;
  field: string;
  value: string;
  kind: 'state' | 'change' | 'persistent';
  requireChange?: boolean;
};
export type Verdict = '已验证' | '确认缺陷' | '疑似缺陷' | '未核实' | '环境受阻' | '未覆盖';

// A state observation can never stand in for a missing action. Each proof is
// scoped to a single run and object, in the order recorded by the driver.
export function prove(facts: Fact[], target: Expectation) {
  const same = facts.filter(f => f.verified && f.object === target.object);
  const matches = (f: Fact) => f.field === target.field && f.value === target.value;
  const last = same.map(f => f.action === 'read' && f.field === target.field).lastIndexOf(true);
  if (last < 0 || !matches(same[last])) return [];
  if (target.kind === 'state') return [same[last]];
  const write = same.map((f, i) => i < last && ['write', 'format'].includes(f.action) && matches(f)).lastIndexOf(true);
  if (write < 0) return [];
  const before = same.slice(0, write).reverse().find(f => f.action === 'read' && f.field === target.field);
  if (target.requireChange && (!before || matches(before))) return [];
  const proof = [...(before ? [before] : []), same[write]];
  if (target.kind === 'persistent') {
    const save = same.findIndex((f, i) => i > write && f.action === 'save');
    const open = same.findIndex((f, i) => i > save && f.action === 'reopen');
    if (save < 0 || open < 0 || open >= last) return [];
    proof.push(same[save], same[open]);
  }
  return [...proof, same[last]];
}

export function verdict(input: {
  proof: Fact[]; attempted: boolean; blocked?: boolean; difference?: boolean;
  expectedSource?: string; independentFailures?: number; observationVerified?: boolean;
}): Verdict {
  if (input.proof.length && !input.difference) return '已验证';
  if (input.difference && input.observationVerified && input.expectedSource && (input.independentFailures ?? 0) >= 2) return '确认缺陷';
  if (input.difference && input.observationVerified) return '疑似缺陷';
  if (input.blocked) return '环境受阻';
  return input.attempted ? '未核实' : '未覆盖';
}
