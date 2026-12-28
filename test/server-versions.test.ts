import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { adminHtml } from '../src/cloud/admin.js';
import { Versions, scope } from '../src/cloud/promotions/versions.js';
import { contextFor } from '../src/dev/contracts.js';

const draft = {
  title: '一期',
  ref: 'spring-team',
  kind: 'release' as const,
  tasks: [
    { key: 'A', acceptance: '页面可以加载', needs: [], pr: 1 },
    { key: 'B', acceptance: '接口返回结果', needs: ['A'], pr: 2 },
  ],
};
const main = '1'.repeat(40),
  head = '2'.repeat(40);
const team = { tenant: 'first', name: 'Dev' };
test('version records remain tenant-scoped and editable after legacy test runs', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const store = new Versions(db);
    const created = store.create(team, draft, main);
    assert.equal(store.publicList('other').length, 0);
    assert.throws(() => store.current('other', created), /找不到/);
    assert.throws(() => store.create(team, draft, main), /活动版本/);
    const legacy = store.transition(store.current(team.tenant, created), { state: 'testing', head, testPR: 541 }, team.name, '历史测试');
    const updated = store.reset(team, legacy, { ...draft, title: '新版本' });
    assert.equal(updated.title, '新版本');
    assert.throws(() => store.current(team.tenant, legacy));
    assert.equal(new Versions(db).history(team.tenant).length, 3);
  } finally { db.close(); }
});
test('cyclic, duplicate or missing task prerequisites and reserved source refs are rejected', () => {
  for (const ref of [
    'test',
    'main',
    'send-test/x',
    'promotion/server-1',
    'feature/foo.lock',
    'refs/heads/spring',
    '../demo',
  ])
    assert.equal(scope.safeParse({ ...draft, ref }).success, false);
  for (const t of [{ needs: ['B'] }, { needs: ['missing'] }, { key: 'B' }, { pr: 2 }])
    assert.equal(scope.safeParse({ ...draft, tasks: [{ ...draft.tasks[0], ...t }, draft.tasks[1]] }).success, false);
});
test('trusted assignment selects the actual version branch for an AI task', () => {
  const input = {
    title: '修页面',
    summary: '修改',
    repositories: ['server'],
    acceptance: ['可以打开'],
    evidenceRefs: [],
  };
  const binding = { id: 'version', task: 'A', branch: '一期', revision: head, needs: [], acceptance: '可以打开' };
  assert.equal(contextFor(input).projects[0].referenceBranch, 'main');
  assert.deepEqual(
    contextFor(input, binding).projects.map((p) => [p.referenceBranch, p.revision]),
    [['一期', head]],
  );
});
test('all workspace destinations are in the global sidebar on the App testing overview', () => {
  const nav = adminHtml.match(/<header class="app-header">[\s\S]*?<nav id="platform-menu"[^>]*>([\s\S]*?)<\/nav>/)?.[1];
  assert.ok(nav);
  for (const hash of ['overview', 'batches', 'analysis', 'versions', 'dev', 'releases/merges', 'releases/history']) {
    assert.equal(nav.split('href="#' + hash + '"').length, 2, hash);
  }
  assert.ok(!nav.includes('href="#releases/versions"'));
  assert.ok(!adminHtml.includes('冻结并送测') && !adminHtml.includes('登记版本'));
  assert.ok(!adminHtml.includes('<nav class="app-tabs"') && !adminHtml.includes('<nav class="rel-navigation"'));
  assert.match(adminHtml, /aria-controls="platform-menu"/);
});
