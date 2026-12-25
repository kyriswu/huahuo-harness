import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { Missions } from '../src/cloud/goal/state.js';
import { executionIntent, goalMessage } from '../src/cloud/goal/runtime.js';

test('a late planner response cannot reopen a stopped run or reset the deadline', () => {
  const db = new DatabaseSync(':memory:');
  let now = 1000;
  const input = { id: 'one', conversation: 'chat', goal: '你去测一下自由创作', device: 'phone', app: 'app', platform: 'android' as const };
  const first = new Missions(db, () => now);
  const original = first.create(input);
  const restarted = new Missions(db, () => now);
  assert.deepEqual(restarted.create(input), original);
  assert.equal(goalMessage(restarted, input.id, 'wrong'), undefined);
  const stopped = restarted.stop(input.id, 'chat')!;
  assert.equal(first.update(input.id, original.revision, state => { state.status = 'running'; }), undefined);
  now = original.state.deadline;
  const late = first.update(input.id, stopped.revision, state => { state.status = 'running'; state.deadline += 1000; })!;
  assert.equal(late.state.deadline, now);
  assert.equal(late.state.status, 'stopping');
  db.close();
});

test('only an execution request can start a test', () => {
  for (const text of ['你去测一下自由创作，看看有没有什么问题', '帮我测一下标题', '看看筛选面板', 'test search']) assert.ok(executionIntent(text));
  for (const text of ['测试方案', '怎么测试', '先不要测试', '帮我测一下但不要执行', '帮我写一个用例', '你能不能帮我测试', '仅预览']) assert.equal(executionIntent(text), false);
});
