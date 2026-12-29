import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import { test } from 'node:test';
import { ReleaseDesk } from '../src/cloud/releases/service.js';
import { authorize, connect } from '../src/cloud/releases/auth.js';
import { owner, projects, type Project } from '../src/cloud/releases/github.js';
import { productionCandidate, publishMerge } from '../src/cloud/releases/deployment.js';

const main = '1'.repeat(40), head = '2'.repeat(40), merged = '3'.repeat(40);
const token = 'fixture-only-owner-token';
const origin = 'https://harness.example';
const step = (name: string) => ({ name, conclusion: 'success' });

function fixture(project: Project) {
  const target = projects[project], repo = { id: target.id, full_name: target.name };
  const item = { project, number: 81, head, main, publish: true };
  const ref = (name: string, sha: string) => ({ ref: 'refs/heads/' + name, object: { type: 'commit', sha } });
  const branch = 'feature/example';
  const pr = {
    number: item.number, title: 'Ready to ship', changed_files: 1, state: 'open', draft: false,
    mergeable: true, mergeable_state: 'clean', auto_merge: null, user: owner,
    head: { ref: branch, repo, sha: head }, base: { ref: 'main', repo, sha: main },
  };
  const run = (id: number, file: string, event: string, sha: string) => ({
    id, path: '.github/workflows/' + file, repository: repo, head_repository: repo,
    head_branch: event === 'pull_request' ? branch : 'main', head_sha: sha, run_attempt: 1,
    status: 'completed', conclusion: 'success' as string | null, event, display_title: 'CI',
    pull_requests: [],
  });
  const prCI = run(1, target.ci, 'pull_request', head);
  const ci = run(2, target.ci, 'push', merged);
  const release = { ...run(3, target.release, 'workflow_run', merged), status: 'waiting', conclusion: null as string | null };
  const job = (id: number, name: string, steps: ReturnType<typeof step>[] = []) => ({
    run_id: id, run_attempt: 1, head_sha: id === 1 ? head : merged, name, steps, status: 'completed',
    conclusion: 'success' as string | null,
  });
  const checks = [job(1, target.check, [step('Review release plan without granting deployment')])];
  if (project === 'server') {
    checks.push(job(1, 'Server code checks', [step(['PR 检查记录', item.number, 'main', branch, head, repo.id].join(' · '))]));
  }
  const prepare = job(3, target.prepare, [step(target.step)]);
  const deploy = { ...job(3, target.deploy), status: 'waiting', conclusion: null as string | null };
  const approval = {
    environment: { id: target.environment, name: 'production' }, current_user_can_approve: true,
    reviewers: [{ type: 'User', reviewer: owner }],
  };
  const jobs = (items: ReturnType<typeof job>[]) => ({ total_count: items.length, jobs: items });
  const resources: Record<string, unknown> = {
    '/git/ref/heads/main': ref('main', main), ['/git/ref/heads/' + branch]: ref(branch, head),
    '/pulls?base=main&state=open&per_page=100': [pr], '/pulls/81': pr,
    ['/actions/workflows/' + target.ci + '/runs?event=pull_request&head_sha=' + head + '&per_page=100']: { workflow_runs: [prCI] },
    ['/actions/workflows/' + target.ci + '/runs?branch=main&event=push&head_sha=' + merged + '&per_page=100']: { workflow_runs: [ci] },
    ['/actions/workflows/' + target.release + '/runs?branch=main&event=workflow_run&head_sha=' + merged + '&per_page=100']: { workflow_runs: [release] },
    '/actions/runs/1/attempts/1/jobs?per_page=100': jobs(checks),
    '/actions/runs/2/attempts/1/jobs?per_page=100': jobs([job(2, target.check)]),
    '/actions/runs/3/attempts/1/jobs?per_page=100': jobs([prepare, deploy]),
    '/actions/runs/3/pending_deployments': [approval], '/actions/runs/3': release,
    ['/git/commits/' + merged]: { sha: merged, parents: [{ sha: main }, { sha: head }] },
  };
  function afterMerge() {
    resources['/git/ref/heads/main'] = ref('main', merged);
    resources['/pulls?base=main&state=open&per_page=100'] = [];
  }
  return { item, repo, ci, release, prepare, deploy, approval, resources, afterMerge,
    read: async (path: string) => resources[path] };
}

for (const project of ['server', 'agent'] as const) {
  test(project + ' owner confirms once, then the correct production deployment is reviewed once', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-release-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const desk = new ReleaseDesk(join(dir, 'promotions.sqlite'));
    const m = { session: { expires: Date.now() + 60000, subject: { tenantKey: 'team', openId: project } },
      name: 'Owner', actor: 'one', tenant: 'team', origin };
    const f = fixture(project);
    const other = fixture(project === 'server' ? 'agent' : 'server');
    const calls: string[] = [];
    const root = 'https://api.github.com/repos/' + f.repo.full_name;
    process.env.HARNESS_GITHUB_CLIENT_ID = 'fixture-id';
    process.env.HARNESS_GITHUB_CLIENT_SECRET = 'fixture-secret';
    t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
      if (url === 'https://github.com/login/oauth/access_token') return Response.json({ access_token: token });
      assert.equal(new Headers(options.headers).get('authorization'), 'Bearer ' + token);
      if (url.endsWith('/user')) return Response.json(owner);
      if (url.endsWith('/user/installations?per_page=100')) return Response.json({ installations: [
        { id: 1, account: owner, permissions: { contents: 'write', pull_requests: 'write', deployments: 'write' } },
      ] });
      if (url.endsWith('/user/installations/1/repositories?per_page=100')) {
        return Response.json({ repositories: [f.repo, other.repo] });
      }
      if (url === root || url === 'https://api.github.com/repos/' + other.repo.full_name) {
        return Response.json({ ...(url === root ? f.repo : other.repo), owner, permissions: { push: true } });
      }
      if (options.method === 'PUT') {
        assert.equal(url, root + '/pulls/81/merge');
        assert.deepEqual(JSON.parse(options.body as string), {
          sha: head, merge_method: 'merge', commit_title: 'Huahuo Harness · 合并并发布 #81',
          commit_message: 'main ' + main + '\nhead ' + head,
        });
        calls.push('merge');
        f.afterMerge();
        return Response.json({ merged: true, sha: merged });
      }
      if (options.method === 'POST') {
        assert.equal(url, root + '/actions/runs/3/pending_deployments');
        assert.deepEqual(JSON.parse(options.body as string), {
          environment_ids: [projects[project].environment], state: 'approved', comment: 'Huahuo Harness · ' + merged,
        });
        calls.push('approve');
        Object.assign(f.release, { status: 'completed', conclusion: 'success' });
        Object.assign(f.deploy, { status: 'completed', conclusion: 'success' });
        return Response.json([{ sha: merged, environment: 'production' }]);
      }
      if (url.startsWith(root + '/')) return Response.json(await f.read(url.slice(root.length)));
      const otherRoot = 'https://api.github.com/repos/' + other.repo.full_name;
      assert.ok(url.startsWith(otherRoot + '/'));
      return Response.json(await other.read(url.slice(otherRoot.length)));
    });
    const login = new URL(authorize(m.session, origin).url);
    await connect(m.session, origin, { state: login.searchParams.get('state')!, code: 'fixture-code' });
    const board = await desk.board(m);
    assert.deepEqual(board.allowed, ['server', 'agent']);
    for (const id of ['server', 'agent'] as const) {
      const result = board.projects[id];
      assert.ok('proposals' in result && result.proposals[0].ready);
      assert.equal(result.proposals[0].project, id);
    }
    const only = await desk.prepare(m, { ...f.item, publish: false });
    const check = async () => {};
    await assert.rejects(desk.merge(m, { ...f.item, ...only }, check));
    assert.deepEqual(calls, []);
    const confirmed = { ...f.item, ...await desk.prepare(m, f.item) };
    assert.deepEqual(await desk.merge(m, confirmed, check), { sha: merged, publishing: true });
    await assert.rejects(desk.merge(m, confirmed, check));
    await tick();
    assert.deepEqual(calls, ['merge', 'approve']);
    const events = desk.history(m).events;
    assert.deepEqual(events.map(e => e.kind), ['deployed', 'approved', 'waiting', 'merged', 'confirmed']);
    assert.equal(events[0].project, project);
    assert.equal(events[0].run, 3);
    assert.ok(!JSON.stringify(events).includes(token));
  });
}

test('wait for main CI and reject mismatched commits, changed workflows and stale approvals', async t => {
  const f = fixture('agent');
  f.afterMerge();
  f.ci.status = 'in_progress';
  assert.equal(await productionCandidate(f.read, 'agent', merged), undefined);
  f.ci.status = 'completed';
  f.ci.conclusion = 'failure';
  await assert.rejects(productionCandidate(f.read, 'agent', merged), /CI/);
  f.ci.conclusion = 'success';
  f.release.head_sha = head;
  await assert.rejects(productionCandidate(f.read, 'agent', merged));
  f.release.head_sha = merged;
  f.release.run_attempt = 2;
  await assert.rejects(productionCandidate(f.read, 'agent', merged));
  f.release.run_attempt = 1;
  f.prepare.steps[0].conclusion = 'skipped';
  await assert.rejects(productionCandidate(f.read, 'agent', merged));
  f.prepare.steps[0].conclusion = 'success';
  f.approval.environment.id = projects.server.environment;
  await assert.rejects(productionCandidate(f.read, 'agent', merged));
  f.approval.environment.id = projects.agent.environment;
  f.approval.current_user_can_approve = false;
  await assert.rejects(productionCandidate(f.read, 'agent', merged));
  f.approval.current_user_can_approve = true;
  f.resources['/git/ref/heads/main'] = { ref: 'refs/heads/main', object: { type: 'commit', sha: main } };
  await assert.rejects(productionCandidate(f.read, 'agent', merged));
  f.afterMerge();
  f.ci.status = 'in_progress';
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw Error('unexpected write'); });
  let checks = 0;
  await assert.rejects(publishMerge(f.read, token, f.item, merged, async () => {
    if (++checks === 2) throw Error('session expired');
  }, () => {}, async () => { f.ci.status = 'completed'; }), /session expired/);
  assert.equal(fetch.mock.callCount(), 0);
});
