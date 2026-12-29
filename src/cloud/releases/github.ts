import { branch } from './versions.js';
import { z } from 'zod';
import { TaskError } from '../../dev/store.js';

export const repository = 'kyriswu/huahuo-server';
export const owner = { login: 'kyriswu', id: 5120703 };
export const projects = {
  server: { name: repository, id: 1415659399, ci: 'release-smoke-check.yml', check: 'Server CI',
    release: 'main-release-readiness.yml', prepare: '核对代码检查并生成发布摘要',
    step: 'Verify exact main CI and prepare release summary', deploy: '部署到正式 K8S 集群', environment: 27362995070 },
  agent: { name: 'kyriswu/huahuo-agent', id: 1427064230, ci: 'agent-ci.yml', check: 'Agent CI',
    release: 'production-release.yml', prepare: 'candidate', step: 'Run node deploy/production/gate.mjs',
    deploy: 'release', environment: 27417127399 },
} as const;
export type Project = keyof typeof projects;
const root = (project: Project) => '/repos/' + projects[project].name;
export const sha = z.string().regex(/^[a-f0-9]{40}$/);
const number = z.number().int().positive();
const repo = z.object({ id: number, full_name: z.string() });
const belongs = (project: Project, value: z.infer<typeof repo>) =>
  value.id === projects[project].id && value.full_name === projects[project].name;
const ref = z.object({ ref: z.string(), sha, repo });
export const selection = z.strictObject({
  number, head: sha, main: sha, project: z.enum(['server', 'agent']).optional(), publish: z.boolean().optional(),
});
export type Selection = z.infer<typeof selection>;
const pull = z.object({
  number, title: z.string(), state: z.literal('open'), draft: z.literal(false), auto_merge: z.null(),
  head: ref, base: ref, user: z.object({ login: z.string(), id: number }), changed_files: number,
  mergeable: z.boolean().nullable(), mergeable_state: z.string(), merge_commit_sha: sha.nullish(),
});
type Pull = z.infer<typeof pull>;
export const workflow = z.object({
  id: number, path: z.string(), repository: repo, head_repository: repo, head_branch: z.string(), head_sha: sha,
  pull_requests:z.array(z.object({number,base:z.object({ref:z.string(),sha}),head:z.object({sha})})).optional(),
  run_attempt: number, status: z.string(), conclusion: z.string().nullable(), event: z.string(), display_title: z.string(),
});
const step = z.object({ name: z.string(), conclusion: z.string().nullable() });
const job = z.object({
  name: z.string(), run_id: number, run_attempt: number, head_sha: sha,
  status: z.string().optional(), conclusion: z.string().nullable(), steps: z.array(step).optional(),
});
export type Run = z.infer<typeof workflow>;
export type Reader = (path: string) => Promise<unknown>;
const runList = z.object({ workflow_runs: z.array(workflow) });
const invalid = () => new TaskError(409, '候选版本或校验记录已变化，请刷新后重新核对。');

type MergeRequest = { sha: string; merge_method: 'merge'; commit_title?: string; commit_message: string };

export async function github(path: string, token?: string, payload?: MergeRequest | { environment_ids: number[]; state: 'approved'; comment: string }) {
  const response = await fetch('https://api.github.com' + path, {
    method: !payload ? 'GET' : 'sha' in payload ? 'PUT' : 'POST', redirect: 'error', signal: AbortSignal.timeout(12_000),
    headers: { 'User-Agent': 'Huahuo-Harness', Accept: 'application/vnd.github+json',
      ...(token && { Authorization: 'Bearer ' + token }), ...(payload && { 'Content-Type': 'application/json' }) },
    body: payload && JSON.stringify(payload),
  }).catch(() => null);
  if (response?.status === 401) throw new TaskError(403, 'GitHub 授权已失效，请重新连接。');
  if (response?.status === 403 && response.headers.get('x-ratelimit-remaining') === '0') {
    throw new TaskError(503, 'GitHub 暂时限制了查询次数，请稍后刷新。');
  }
  if (payload && response && [403, 405, 409, 422].includes(response.status)) {
    throw new TaskError(409, 'sha' in payload ? 'GitHub 拒绝合并，请检查最新提交、CI、分支规则及授权。'
      : 'GitHub 拒绝正式部署审批，请核对环境权限和发布状态。');
  }
  if (!response?.ok) throw new TaskError(503, payload
    ? '未收到操作结果，请核对 GitHub 上的状态。' : '暂时无法读取 GitHub，请稍后刷新。');
  return response.json() as Promise<unknown>;
}

export const reader = (token?: string, project: Project = 'server'): Reader => path => github(root(project) + path, token);
export async function verifyOwner(token: string, project: Project = 'server') {
  const identity = z.object({ id: number, login: z.string() }).parse(await github('/user', token));
  if (identity.id !== owner.id || identity.login !== owner.login) throw new TaskError(403, '只有仓库 Owner 可以合并。');
  const metadata = repo.extend({ owner: z.object({ id: number }), permissions: z.object({ push: z.boolean() }) })
    .parse(await github(root(project), token));
  if (!belongs(project, metadata) || metadata.owner.id !== identity.id || !metadata.permissions.push) throw new TaskError(403, '请核对 GitHub App 的仓库授权。');
}

// GitHub checks the exact head again at merge time.
export async function mergePull(token: string, target: Selection) {
  const id = number.parse(target.number);
  const request: MergeRequest = {
    sha: sha.parse(target.head), merge_method: 'merge', commit_message: 'Huahuo Harness · 仅合并',
  };
  // Bind the explicit publish choice to the reviewed parents, independent of the PR title and body.
  if (target.publish) {
    request.commit_title = 'Huahuo Harness · 合并并发布 #' + id;
    request.commit_message = 'main ' + sha.parse(target.main) + '\nhead ' + request.sha;
  }
  const result = await github(root(target.project ?? 'server') + '/pulls/' + id + '/merge', token, request);
  return z.object({ merged: z.literal(true), sha }).parse(result).sha;
}

export async function refSha(read: Reader, name: string) {
  const result = await read('/git/ref/heads/' + name.split('/').map(encodeURIComponent).join('/'));
  return z.object({ ref: z.literal('refs/heads/' + name), object: z.object({ type: z.literal('commit'), sha }) }).parse(result).object.sha;
}
export async function runJobs(read: Reader, run: Run) {
  const endpoint=`/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`;
  const schema=z.object({total_count:number,jobs:z.array(job)});
  const first=schema.parse(await read(endpoint));
  const all=[...first.jobs];
  for(let page=2;all.length<first.total_count;page++) {
    const next=schema.parse(await read(endpoint+'&page='+page));
    if(next.total_count!==first.total_count || !next.jobs.length)throw invalid();
    all.push(...next.jobs);
  }
  if(all.length!==first.total_count || !all.every(j=>j.run_id===run.id && j.run_attempt===run.run_attempt && j.head_sha===run.head_sha))throw invalid();
  return all;
}
async function jobs(read: Reader, run: Run) {
  const all=await runJobs(read,run);
  if(!all.every(j=>['success','skipped'].includes(j.conclusion??'')))throw invalid();
  return all.filter(j=>j.conclusion==='success');
}
export function hasStep(j: z.infer<typeof job>, name: string) {
  return j.steps?.some(s => s.name === name && s.conclusion === 'success');
}
async function pullCI(read: Reader, pr: Pull, project: Project) {
  const { ci: path, id: repoId, check } = projects[project];
  const data = await read(`/actions/workflows/${path}/runs?event=pull_request&head_sha=${pr.head.sha}&per_page=100`);
  const runs=runList.parse(data).workflow_runs.filter(r=>r.head_branch===pr.head.ref &&
    (!r.pull_requests?.length || r.pull_requests.some(p=>p.number===pr.number && p.head.sha===pr.head.sha &&
      p.base.ref==='main' && p.base.sha===pr.base.sha))).sort((a,b)=>b.id-a.id);
  const marker=['PR 检查记录',pr.number,'main',pr.head.ref,pr.head.sha,repoId].join(' · ');
  for(const run of runs) {
    if(!belongs(project,run.repository) || !belongs(project,run.head_repository) || run.event!=='pull_request' || run.head_sha!==pr.head.sha || run.path!=='.github/workflows/'+path)throw invalid();
    const evidence={run:run.id,attempt:run.run_attempt};
    if(run.status!=='completed')return {...evidence,status:'pending' as const};
    if(run.conclusion!=='success')return {...evidence,status:'failed' as const};
    const checked=await jobs(read,run);
    const matched = project === 'agent'
      ? checked.some(j => j.name === check && hasStep(j, 'Review release plan without granting deployment'))
      : checked.some(j => j.name === 'Server code checks' && hasStep(j, marker));
    if (matched) {
      if (!checked.some(j => j.name === check)) throw invalid();
      return {...evidence,status:'passed' as const};
    }
    if(run.pull_requests?.length)throw invalid();
  }
  return {status:'pending' as const};
}

// GitHub owns the PR and branch rules. The owner approves a specific head and
// base, independently of what is currently running in the test environment.
export async function readPR(read: Reader, id: number, main: string, project: Project = 'server') {
  const pr = pull.parse(await read('/pulls/' + number.parse(id)));
  if (!belongs(project, pr.base.repo) || !belongs(project, pr.head.repo) || pr.number !== id || pr.base.ref !== 'main' || pr.base.sha !== main ||
      !branch.safeParse(pr.head.ref).success || pr.head.sha === main) throw invalid();
  const [ci, current] = await Promise.all([pullCI(read, pr, project), refSha(read, pr.head.ref)]);
  if (current !== pr.head.sha) throw invalid();
  return {
    project, number: id, head: pr.head.sha, main, title: pr.title, files: pr.changed_files,
    merge: pr.merge_commit_sha,
    ref: pr.head.ref, author: pr.user.login, ci, mergeability: pr.mergeable_state,
    // GitHub reports blocked even for green PRs under the owner-only update rule.
    // The merge endpoint enforces all rules with the authenticated owner's token.
    ready: ci.status === 'passed' && pr.mergeable === true && ['clean', 'blocked'].includes(pr.mergeable_state),
  };
}

export async function dashboard(read: Reader, project: Project = 'server') {
  const [main, results] = await Promise.all([refSha(read, 'main'), read('/pulls?base=main&state=open&per_page=100')]);
  const pulls = z.array(z.object({ number })).parse(results);
  const blocked: number[] = [];
  const proposals = await Promise.all(pulls.map(async ({ number: id }) => {
    try { return await readPR(read, id, main, project); }
    catch { blocked.push(id); return undefined; }
  }));
  return { main, checkedAt: Date.now(), blocked, proposals: proposals.filter(p => p !== undefined) };
}

export async function verifyCandidate(read: Reader, item: Selection) {
  const candidate = await readPR(read, item.number, item.main, item.project);
  if (!candidate.ready || candidate.head !== item.head || await refSha(read, 'main') !== item.main) throw invalid();
  return candidate;
}

// Public repositories can be read without installation access. Check the user's
// actual grant before offering a production action or merging on its behalf.
export async function deploymentAccess(token: string) {
  const { installations } = z.object({ installations: z.array(z.object({
    id: number, account: z.object({ id: number }), permissions: z.object({
      contents: z.string(), pull_requests: z.string(), deployments: z.string().optional(),
    }),
  })) }).parse(await github('/user/installations?per_page=100', token));
  const app = installations.find(i => i.account.id === owner.id);
  if (!app || app.permissions.contents !== 'write' || app.permissions.pull_requests !== 'write' ||
      app.permissions.deployments !== 'write') return [];
  const { repositories } = z.object({ repositories: z.array(repo) })
    .parse(await github('/user/installations/' + app.id + '/repositories?per_page=100', token));
  return (['server', 'agent'] as const).filter(project => repositories.some(r => belongs(project, r)));
}
