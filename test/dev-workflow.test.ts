import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { LibSQLStore } from '@mastra/libsql';
import { taskInput } from '../src/dev/contracts.js';
import { DevStore } from '../src/dev/store.js';
import { createDevTasks } from '../src/dev/workflow.js';

const input = taskInput.parse({
  title: '录音卡同步', summary: '重启后暂停状态丢失', repositories: ['app', 'server'],
  acceptance: ['手动暂停后不自动恢复'],
});

test('a suspended task survives restart and only one approval executes it', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dev-workflow-'));
  const open = () => {
    const store = new DevStore(join(dir, 'tasks.sqlite'));
    const storage = new LibSQLStore({ id: 'test', url: pathToFileURL(join(dir, 'workflow.sqlite')).href });
    return { service: createDevTasks(store, storage), close: async () => { store.close(); await storage.close(); } };
  };
  let app = open();
  t.after(async () => { await app.close(); rmSync(dir, { recursive: true }); });
  const task = await app.service.create('alice', input, 'turn');
  assert.equal(task.status, 'awaiting-approval');
  assert.match(task.plan!.join(' '), /recorder-sync-test/);
  assert.equal(task.report, undefined);
  await app.close();
  app = open();
  await assert.rejects(app.service.approve('bob', task.id), { status: 404 });
  const results = await Promise.allSettled([app.service.approve('alice', task.id), app.service.approve('alice', task.id)]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const done = app.service.store.get('alice', task.id);
  assert.equal(done.status, 'completed');
  assert.match(done.report!, /模拟 Runner/);
  assert.deepEqual(done.events.map(event => event.status), ['created', 'awaiting-approval', 'running', 'completed']);
  const next = await app.service.create('alice', input);
  await app.service.cancel('alice', next.id);
  await assert.rejects(app.service.approve('alice', next.id), { status: 409 });
  assert.equal(app.service.store.get('alice', next.id).report, undefined);
});
