import { verdict, type Fact } from './verdict.js';

export type Finding = {
  id?: string; branch?: string; scenario: string; frame: number; reason: string; expected: string; actual: string; ok: boolean; match: string; outOfContext?: boolean;
};
export function describeCheck(c: Finding) {
  const expected = (c.match === 'absent' ? '应无 ' : '预期 ') + c.expected;
  return [c.scenario, '现场 ' + String(c.frame).padStart(3, '0'), c.outOfContext ? '未核实 · 尚在子页面' : c.ok ? '符合' : '差异',
    c.reason, expected, '实际 ' + c.actual].filter(Boolean).join(' · ');
}

export function conclusion(name: string, proof: Fact[], attempted: boolean, blocked = false) {
  const result = verdict({ proof, attempted, blocked });
  const frames = [...new Set(proof.map(f => f.frame).filter(Boolean))];
  return [result, name, ...frames.map(frame => '现场 ' + String(frame).padStart(3, '0'))].join(' · ');
}
