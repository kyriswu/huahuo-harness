import assert from 'node:assert/strict';
import { test } from 'node:test';
import { examples, replay } from './fixtures/goal/p0.js';

test('replay preserves observations and object identity at every restart boundary', () => {
  for (const record of Object.values(examples)) {
    const initial = replay(record);
    for (let i = 0; i <= record.length; i++) assert.deepEqual(replay(record, i), initial);
  }
  assert.equal(examples.entryOnly.some(e => e.action === 'write'), false);
  assert.equal(examples.bodyLabel[0].field, 'label');
  assert.equal(examples.textOnly.at(-1)?.field, 'body');
  assert.equal(examples.lost[2].verified, false);
  assert.equal(examples.wrongObject.at(-1)?.object, 'two');
  assert.equal(examples.disabled[0].action, 'disabled');
});
