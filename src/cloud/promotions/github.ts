import { z } from 'zod';
import { TaskError } from '../../dev/store.js';

export const repository = 'kyriswu/huahuo-server';
export const owner = { login: 'kyriswu', id: 5120703 };
const repoId = 1415659399;
const root = '/repos/' + repository;
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const number = z.number().int().positive();
const repo = z.object({ id: z.literal(repoId), full_name: z.literal(repository) });
const ref = z.object({ ref: z.string(), sha, repo });
export const selection = z.strictObject({ number: z.number().int().nonnegative(), head: sha, main: sha, test: sha });
export type Selection = z.infer<typeof selection>;
const pull = z.object({
  number, title: z.string(), state: z.literal('open'), draft: z.literal(false), auto_merge: z.null(),
  head: ref, base: ref, user: z.object({ login: z.string(), id: number }), changed_files: number,
  mergeable: z.boolean().nullable(),
});
type Pull = z.infer<typeof pull>;
const workflow = z.object({
  id: number, path: z.string(), repository: repo, head_repository: repo, head_branch: z.string(), head_sha: sha,
  run_attempt: number, status: z.string(), conclusion: z.string().nullable(), event: z.string(), display_title: z.string(),
});
const step = z.object({ name: z.string(), conclusion: z.string().nullable() });
const job = z.object({
  name: z.string(), run_id: number, run_attempt: number, head_sha: sha,
  conclusion: z.string().nullable(), steps: z.array(step).optional(),
});
type Run = z.infer<typeof workflow>;
type Reader = (path: string) => Promise<unknown>;
const runList = z.object({ workflow_runs: z.array(workflow) });
const invalid = () => new TaskError(409, '候选版本或校验记录已变化，请刷新后重新核对。');

async function github(path: string, token?: string, payload?: { sha: string; merge_method: 'merge' }) {
  const response = await fetch('https://api.github.com' + path, {
    method: payload ? 'PUT' : 'GET', redirect: 'error', signal: AbortSignal.timeout(12_000),
    headers: { 'User-Agent': 'Huahuo-Harness', Accept: 'application/vnd.github+json',
      ...(token && { Authorization: 'Bearer ' + token }), ...(payload && { 'Content-Type': 'application/json' }) },
    body: payload && JSON.stringify(payload),
  }).catch(() => null);
  if (response?.status === 401) throw new TaskError(403, 'GitHub 授权已失效，请重新连接。');
  if (response?.status === 403 && response.headers.get('x-ratelimit-remaining') === '0') {
    throw new TaskError(503, 'GitHub 暂时限制了查询次数，请稍后刷新。');
  }
  if (payload && response && [403, 405, 409, 422].includes(response.status)) {
    throw new TaskError(409, 'GitHub 拒绝合并，请检查最新提交、CI、分支规则及授权。');
  }
  if (!response?.ok) throw new TaskError(503, payload
    ? '未收到合并结果，请先核对 GitHub 的 PR 状态。' : '暂时无法读取 GitHub，请稍后刷新。');
  return response.json() as Promise<unknown>;
}

export const reader = (token?: string): Reader => path => github(root + path, token);
export async function verifyOwner(token: string) {
  const identity = z.object({ id: number, login: z.string() }).parse(await github('/user', token));
  if (identity.id !== owner.id || identity.login !== owner.login) throw new TaskError(403, '只有仓库 Owner 可以合并。');
  const metadata = repo.extend({ owner: z.object({ id: number }), permissions: z.object({ push: z.boolean() }) })
    .parse(await github(root, token));
  if (metadata.owner.id !== identity.id || !metadata.permissions.push) throw new TaskError(403, '请核对 GitHub App 的仓库授权。');
}

// The only GitHub mutation. A PR head update cannot change the approved payload.
export async function mergePull(token: string, target: Selection) {
  const result = await github(root + '/pulls/' + number.parse(target.number) + '/merge', token,
    { sha: sha.parse(target.head), merge_method: 'merge' });
  return z.object({ merged: z.literal(true), sha }).parse(result).sha;
}

async function refSha(read: Reader, name: 'main' | 'test') {
  const result = await read('/git/ref/heads/' + name);
  return z.object({ ref: z.literal('refs/heads/' + name), object: z.object({ type: z.literal('commit'), sha }) }).parse(result).object.sha;
}
async function jobs(read: Reader, run: Run) {
  const data = await read(`/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`);
  const batch = z.object({ total_count: number, jobs: z.array(job) }).parse(data);
  if (batch.total_count !== batch.jobs.length || !batch.jobs.every(j => j.run_id === run.id
    && j.run_attempt === run.run_attempt && j.head_sha === run.head_sha
    && ['success','skipped'].includes(j.conclusion ?? ''))) throw invalid();
  return batch.jobs.filter(j => j.conclusion === 'success');
}
function hasStep(j: z.infer<typeof job>, name: string) {
  return j.steps?.some(s => s.name === name && s.conclusion === 'success');
}
async function pullCI(read: Reader, pr: Pull) {
  const path = 'release-smoke-check.yml';
  const data = await read(`/actions/workflows/${path}/runs?event=pull_request&head_sha=${pr.head.sha}&per_page=10`);
  const run = runList.parse(data).workflow_runs.find(r => r.head_branch === pr.head.ref);
  if (!run) return { status: 'pending' as const };
  if (run.event !== 'pull_request' || run.head_sha !== pr.head.sha || run.path !== '.github/workflows/' + path) throw invalid();
  const evidence = { run: run.id, attempt: run.run_attempt };
  if (run.status !== 'completed') return { ...evidence, status: 'pending' as const };
  if (run.conclusion !== 'success') return { ...evidence, status: 'failed' as const };
  const checked = await jobs(read, run);
  const marker = ['PR 检查记录', pr.number, 'main', pr.head.ref, pr.head.sha, repoId].join(' · ');
  if (!checked.some(j => j.name === 'Server CI') || !checked.some(j => j.name === 'Server code checks' && hasStep(j, marker))) throw invalid();
  return { ...evidence, status: 'passed' as const };
}

// #533 installs the promotion workflow. It has no business deployment and is
// the only exception, tied to the reviewed head, base, branch and author.
const bootstrap = {
  number: 533, branch: 'codex/auto-promote-verified-test', head: 'd6f5235b1e80a96edc28567594f93b75d11d3c5f',
  main: '66e54d20460798ec8933abfd785ea0e6cc9e4015',
};
const promotionBranch = (main: string, test: string) => `promotion/server-${test.slice(0, 12)}-${main.slice(0, 12)}`;

// Compare both parents. A push to an existing bot PR must not substitute
// another tree that merely has the right pair of parents.
async function checkTree(read: Reader, pr: Pull, main: string, test: string) {
  const files = z.object({ files: z.array(z.object({ filename: z.string(), previous_filename: z.string().optional() })) });
  const names = async (base: string, count?: number) => {
    const list = files.parse(await read(`/compare/${base}...${pr.head.sha}?per_page=1`)).files;
    // GitHub caps the compare response at 300 files. Never trust a possibly truncated diff.
    if (list.length >= 300 || (count !== undefined && list.length !== count)) throw invalid();
    return list.flatMap(f => f.previous_filename ? [f.previous_filename, f.filename] : [f.filename]);
  };
  const control = (path: string) => /^(?:\.github|\.agents|\.codex|deploy|infra)(?:\/|$)/.test(path)
    || /^(?:AGENTS\.md|\.gitattributes|\.gitmodules|src\/release\/plan\.ts)$/.test(path)
    || (path.startsWith('scripts/release/') && path !== 'scripts/release/plan.json' && !path.startsWith('scripts/release/changes/'));
  const [changes, drift] = await Promise.all([names(main, pr.changed_files), names(test)]);
  if (changes.some(p => control(p) || drift.includes(p))
    || drift.some(p => !control(p) && !/^(docs|tests)\//.test(p))) throw invalid();
}

async function deployment(read: Reader, main: string, test: string) {
  const path = 'test-server-release.yml';
  const data = await read(`/actions/workflows/${path}/runs?branch=main&event=workflow_run&per_page=10`);
  const run = runList.parse(data).workflow_runs.find(r => r.display_title.startsWith('测试环境更新 · ' + test + ' · CI '));
  if (!run || run.head_sha !== main || run.head_branch !== 'main' || run.path !== '.github/workflows/' + path
    || run.event !== 'workflow_run' || run.status !== 'completed' || run.conclusion !== 'success') return;
  const checked = await jobs(read, run);
  const ack = checked.find(j => j.name === '部署到测试 K8S 集群');
  const acceptance = checked.find(j => j.name === '核对已部署版本的公网入口');
  const digest = ack?.steps?.filter(s => s.conclusion === 'success' && s.name.startsWith('集群回执 · '));
  if (!digest || digest.length !== 1 || !digest[0].name.startsWith('集群回执 · server · ' + test + ' · ')
    || !/ · sha256:[a-f0-9]{64}$/.test(digest[0].name)
    || !acceptance || !hasStep(acceptance, '发布成功 · ' + test)
    || !hasStep(acceptance, `已验收部署 · server · ${run.id} · ${test}`)) return;
  const receipt = ack?.steps?.find(s => s.name.startsWith('部署回执 · ') && s.conclusion === 'success');
  const roles = receipt?.name.split(':').at(-1)?.split(',') ?? [];
  if (!roles.length || roles.some(role => !['api-server','h5','web','admin','worker','scheduler'].includes(role))) return;
  return { run: run.id, attempt: run.run_attempt, roles };
}

export async function readPR(read: Reader, id: number, main: string, test: string) {
  const pr = pull.parse(await read('/pulls/' + number.parse(id)));
  if (pr.number !== id || pr.base.ref !== 'main' || pr.base.sha !== main) throw invalid();
  const control = id === bootstrap.number;
  if (control) {
    if (pr.head.ref !== bootstrap.branch || pr.head.sha !== bootstrap.head || pr.user.id !== owner.id
      || pr.base.sha !== bootstrap.main) throw invalid();
  } else {
    if (pr.head.ref !== promotionBranch(main, test) || pr.user.login !== 'huahuo-server-promotion[bot]') throw invalid();
    const commit = await read('/git/commits/' + pr.head.sha);
    z.object({ sha: z.literal(pr.head.sha), parents: z.tuple([
      z.object({ sha: z.literal(main) }), z.object({ sha: z.literal(test) }),
    ]) }).parse(commit);
    await checkTree(read, pr, main, test);
  }
  const [ci, release] = await Promise.all([pullCI(read, pr), control ? undefined : deployment(read, main, test)]);
  return { number: id, head: pr.head.sha, main, test, title: pr.title, files: pr.changed_files, control,
    ci, release, ready: ci.status === 'passed' && pr.mergeable === true && (control || Boolean(release)) };
}

export async function dashboard(read: Reader) {
  const [main, test, results] = await Promise.all([refSha(read, 'main'), refSha(read, 'test'),
    read('/pulls?base=main&state=open&per_page=100')]);
  const pulls = z.array(z.object({ number, head: z.object({ ref: z.string(), repo: z.object({ id: number }).nullable() }) })).parse(results);
  const ids = pulls.filter(pr => pr.number === bootstrap.number ||
    (pr.head.repo?.id === repoId && pr.head.ref === promotionBranch(main, test))).map(pr => pr.number);
  const block: number[] = [];
  const prs = await Promise.all(ids.map(async id => {
    try { return await readPR(read, id, main, test); }
    catch (error) {
      if (error instanceof TaskError && error.status === 503) throw error;
      block.push(id);
    }
  }));
  const compared = z.object({ ahead_by: z.number().int().min(0) })
    .parse(await read(`/compare/${main}...${test}?per_page=1`));
  return { test, main, ahead: compared.ahead_by, checkedAt: Date.now(), blocked: block,
    proposals: prs.filter(pr => pr !== undefined) };
}

export async function verifyCandidate(read: Reader, selected: Selection) {
  const { number: id, main, test, head } = selected;
  if (!id) throw invalid();
  const item = await readPR(read, id, main, test);
  if (item.head !== head || !item.ready) throw invalid();
  await verifyRefs(read, main, test);
  return item;
}
export async function verifyRefs(read: Reader, main: string, test: string) {
  const [a, b] = await Promise.all([refSha(read, 'main'), refSha(read, 'test')]);
  if (a !== main || b !== test) throw invalid();
}
