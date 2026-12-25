import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { projectOptions, taskInput } from '../src/dev/contracts.js';
import { DevStore, TaskError } from '../src/dev/store.js';

const input = taskInput.parse({
  title: '录音卡同步', summary: '重启后暂停状态丢失', repositories: ['app', 'server'],
  acceptance: ['手动暂停后不自动恢复'],
});

test('pins projects, preserves the task across reopen and scopes access by owner', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dev-store-'));
  const path = join(dir, 'tasks.sqlite');
  const first = new DevStore(path);
  const { task: created } = first.create('alice', input, 'turn');
  first.close();
  const store = new DevStore(path);
  t.after(() => { store.close(); rmSync(dir, { recursive: true }); });
  assert.equal(projectOptions.length, 10);
  assert.equal(created.context.projects.length, 2);
  assert.match(created.context.projects[0].revision, /^[a-f0-9]{40}$/);
  assert.deepEqual(store.create('alice', input, 'turn'), { task: created, inserted: false });
  assert.equal(store.list('bob').length, 0);
  assert.throws(() => store.get('bob', created.id), { status: 404 });
  assert.throws(() => store.transition('alice', created.id, 'completed'), { status: 409 });
  store.transition('alice', created.id, 'cancelled');
  assert.throws(() => store.transition('alice', created.id, 'running'), TaskError);
  assert.deepEqual(store.get('alice', created.id).events.map(e => e.status), ['created', 'cancelled']);
});

test('rejects unknown repositories, repeated aliases and injected commands', () => {
  for (const bad of [{ repositories: ['other'] }, { repositories: ['app', 'app'] }, { command: 'shell' }]) {
    assert.equal(taskInput.safeParse({ ...input, ...bad }).success, false);
  }
});
