import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { adminHtml } from '../src/cloud/admin.js';
import { automationIdentity } from '../src/cloud/promotions/automation.js';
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
  head = '2'.repeat(40),
  target = '3'.repeat(40);
const team = { tenant: 'first', name: 'Dev' };
test('version state is tenant-scoped, persisted and revision-bound, including repeated Actions callbacks', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const store = new Versions(db),
      created = store.create(team, draft, main);
    assert.equal(store.publicList('other').length, 0);
    assert.throws(() => store.current('other', created), /找不到/);
    assert.throws(() => store.create(team, draft, main), /活动版本/);
    const frozen = store.transition(
      store.current(team.tenant, created),
      { state: 'testing', head },
      team.name,
      'freeze',
    );
    assert.deepEqual(
      store.queue().map((v) => v.prs),
      [[1, 2]],
    );
    assert.ok(!JSON.stringify(store.queue()).includes('页面'));
    assert.throws(() => store.reset(team, created), /已更新/);
    const callback = {
      id: created.id,
      revision: frozen.revision,
      head,
      main,
      number: 12,
      test: null,
      digest: null,
      releaseRun: null,
      releaseAttempt: null,
      stage: 'sent' as const,
    };
    store.result(callback, 34, 1);
    store.result(callback, 34, 1);
    assert.equal(store.queue().length, 0);
    const accepted = store.transition(
      store.get(created.id),
      {
        state: 'accepted',
        test: target,
        testPR: 12,
        releaseRun: 32,
        releaseAttempt: 1,
        digest: 'sha256:' + 'a'.repeat(64),
      },
      team.name,
      'accept',
    );
    const report = {
      ...callback,
      revision: accepted.revision,
      test: target,
      releaseRun: 32,
      releaseAttempt: 1,
      digest: 'sha256:' + 'a'.repeat(64),
      stage: 'proposed' as const,
      number: 20,
    };
    assert.throws(() => store.result({ ...report, test: head }, 99, 1));
    store.result(report, 99, 1);
    store.result(report, 99, 1);
    const again = new Versions(db),
      v = again.get(created.id);
    assert.equal(v.state, 'proposed');
    assert.equal(v.run, 99);
    again.claimMerge(v);
    const restored = new Versions(db);
    assert.throws(() => restored.reset(team, v), /合并结果/);
    assert.throws(() => restored.claimMerge(v), /合并结果/);
    restored.releaseClaim(v.id);
    again.reset(team, v);
    assert.equal(again.get(v.id).head, null);
    assert.throws(() => again.result(report, 99, 1));
    assert.equal(again.queue().length, 0);
  } finally {
    db.close();
  }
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
test('GitHub identity is restricted to this repository, workflow, revision and write environment', async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const key = await exportJWK(publicKey);
  const keys = createLocalJWKSet({ keys: [{ ...key, kid: 'fixture' }] });
  const repo = 'kyriswu/huahuo-server',
    workflow = repo + '/.github/workflows/version-promotion.yml@refs/heads/main';
  const base = {
    repository: repo,
    repository_id: '1415659399',
    repository_owner_id: '5120703',
    ref: 'refs/heads/main',
    workflow_ref: workflow,
    workflow_sha: main,
    sha: main,
    runner_environment: 'github-hosted',
    run_id: '9',
    run_attempt: '1',
    job_workflow_ref: repo + '/.github/workflows/version-delivery.yml@refs/heads/main',
    job_workflow_sha: main,
    event_name: 'schedule',
    environment: 'server-promotion',
  };
  async function auth(overrides: Record<string, unknown>, write = true) {
    const jwt = await new SignJWT({ ...base, ...overrides })
      .setProtectedHeader({ alg: 'RS256', kid: 'fixture' })
      .setIssuedAt()
      .setExpirationTime('2m')
      .setSubject('repo:' + repo + ':environment:server-promotion')
      .setIssuer('https://token.actions.githubusercontent.com')
      .setAudience('huahuo-harness/server-versions')
      .sign(privateKey);
    return automationIdentity(
      new Request('https://fixture.invalid', { headers: { authorization: 'Bearer ' + jwt } }),
      write,
      keys,
    );
  }
  assert.deepEqual(await auth({}), { main, run: 9, attempt: 1 });
  assert.deepEqual(await auth({ environment: undefined }, false), { main, run: 9, attempt: 1 });
  for (const change of [
    { ref: 'refs/heads/test' },
    { repository_id: '99' },
    { workflow_sha: head },
    { workflow_ref: 'other' },
    { job_workflow_ref: 'other' },
    { environment: 'test' },
    { event_name: 'pull_request' },
    { runner_environment: 'self-hosted' },
  ])
    await assert.rejects(auth(change));
});

test('all workspace destinations are in the global sidebar on the App testing overview', () => {
  const nav = adminHtml.match(/<header class="app-header">[\s\S]*?<nav id="platform-menu"[^>]*>([\s\S]*?)<\/nav>/)?.[1];
  assert.ok(nav);
  for (const hash of ['overview', 'batches', 'analysis', 'versions', 'dev', 'releases/versions', 'releases/merges', 'releases/history']) {
    assert.equal(nav.split('href="#' + hash + '"').length, 2, hash);
  }
  assert.ok(!adminHtml.includes('<nav class="app-tabs"') && !adminHtml.includes('<nav class="rel-navigation"'));
  assert.match(adminHtml, /aria-controls="platform-menu"/);
});
