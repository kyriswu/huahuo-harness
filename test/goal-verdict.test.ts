import assert from 'node:assert/strict';
import { test } from 'node:test';
import { examples, replay } from './fixtures/goal/p0.js';
import { prove, verdict } from '../src/cloud/goal/verdict.js';

test('a persistence claim needs the change, save and reopen for the same object', () => {
  const target = { object: 'one', field: 'title', value: 'B', kind: 'persistent', requireChange: true } as const;
  assert.equal(prove(replay(examples.changed), target).length, 5);
  for (const sample of [examples.entryOnly, examples.wrongField, examples.wrongObject, examples.lost]) {
    assert.deepEqual(prove(sample, target), []);
  }
  for (const missing of examples.changed) {
    assert.deepEqual(prove(examples.changed.filter(f => f !== missing), target), []);
  }
  assert.deepEqual(prove(examples.bodyLabel, { ...target, field: 'body', value: '正文', kind: 'state' }), []);
  const style = { ...target, requireChange: false, field: 'style', value: 'bold' };
  assert.equal(prove(examples.styled, style).length, 4);
  assert.deepEqual(prove(examples.textOnly, style), []);
});

test('a single discrepancy is not a confirmed defect', () => {
  const caseInfo = { attempted: true, proof: [], difference: true, expectedSource: 'goal', observationVerified: true };
  assert.equal(verdict(caseInfo), '疑似缺陷');
  assert.equal(verdict({ ...caseInfo, independentFailures: 2 }), '确认缺陷');
  assert.equal(verdict({ ...caseInfo, observationVerified: false }), '未核实');
});
