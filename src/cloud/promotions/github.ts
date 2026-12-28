import type { Version } from './versions.js';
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
  pull_requests:z.array(z.object({number,base:z.object({ref:z.string(),sha}),head:z.object({sha})})).optional(),
  run_attempt: number, status: z.string(), conclusion: z.string().nullable(), event: z.string(), display_title: z.string(),
});
const step = z.object({ name: z.string(), conclusion: z.string().nullable() });
const job = z.object({
  name: z.string(), run_id: number, run_attempt: number, head_sha: sha,
  conclusion: z.string().nullable(), steps: z.array(step).optional(),
});
type Run = z.infer<typeof workflow>;
export type Reader = (path: string) => Promise<unknown>;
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

export async function refSha(read: Reader, name: string) {
  const result = await read('/git/ref/heads/' + name.split('/').map(encodeURIComponent).join('/'));
  return z.object({ ref: z.literal('refs/heads/' + name), object: z.object({ type: z.literal('commit'), sha }) }).parse(result).object.sha;
}
async function runJobs(read: Reader, run: Run) {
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
function hasStep(j: z.infer<typeof job>, name: string) {
  return j.steps?.some(s => s.name === name && s.conclusion === 'success');
}
async function pullCI(read: Reader, pr: Pull) {
  const path = 'release-smoke-check.yml';
  const data = await read(`/actions/workflows/${path}/runs?event=pull_request&head_sha=${pr.head.sha}&per_page=100`);
  const runs=runList.parse(data).workflow_runs.filter(r=>r.head_branch===pr.head.ref &&
    (!r.pull_requests?.length || r.pull_requests.some(p=>p.number===pr.number && p.head.sha===pr.head.sha &&
      p.base.ref==='main' && p.base.sha===pr.base.sha))).sort((a,b)=>b.id-a.id);
  const marker=['PR 检查记录',pr.number,'main',pr.head.ref,pr.head.sha,repoId].join(' · ');
  for(const run of runs) {
    if(run.event!=='pull_request' || run.head_sha!==pr.head.sha || run.path!=='.github/workflows/'+path)throw invalid();
    const evidence={run:run.id,attempt:run.run_attempt};
    if(run.status!=='completed')return {...evidence,status:'pending' as const};
    if(run.conclusion!=='success')return {...evidence,status:'failed' as const};
    const checked=await jobs(read,run);
    if(checked.some(j=>j.name==='Server code checks' && hasStep(j,marker))) {
      if(!checked.some(j=>j.name==='Server CI'))throw invalid();
      return {...evidence,status:'passed' as const};
    }
    if(run.pull_requests?.length)throw invalid();
  }
  return {status:'pending' as const};
}

// A control change is reviewed and merged by the owner through the same UI. Compare the
// complete file list, including rename sources, before offering this path without an ACK rollout.
const releaseControl = (path:string) => [
  'AGENTS.md','.github/CODEOWNERS','.github/pull_request_template.md','.github/workflows/version-promotion.yml','.github/workflows/version-delivery.yml',
  '.github/workflows/promote-test.yml','.github/workflows/release-smoke-check.yml','src/release/plan.ts',
  '.github/release-impact/version-promotion.test.mjs','.github/release-impact/check-ci-scope.mjs','.github/release-impact/check-ci-scope.test.mjs',
  'docs/runbooks/team-releases.md','docs/runbooks/standard-release.md','docs/runbooks/test-server-release.md',
  '.agents/skills/huahuo-release/SKILL.md',
].includes(path) || /^scripts\/release\/(?:version-[\w-]+|promote-test|test-release-trigger)\.mjs$/.test(path)
  || /^tests\/unit\/(?:version-[\w-]+|promote-test|test-release-trigger)\.test\.ts$/.test(path);

async function verifyControl(read:Reader,pr:Pull) {
  if(pr.user.id!==owner.id || pr.user.login!==owner.login || !pr.head.ref.startsWith('codex/')) throw invalid();
  const data=z.object({merge_base_commit:z.object({sha}),files:z.array(z.object({filename:z.string(),previous_filename:z.string().optional()}))})
    .parse(await read(`/compare/${pr.base.sha}...${pr.head.sha}?per_page=1`));
  if(data.merge_base_commit.sha!==pr.base.sha || data.files.length!==pr.changed_files || data.files.length>=300 ||
    !data.files.every(f=>releaseControl(f.filename) && (!f.previous_filename || releaseControl(f.previous_filename)))) throw invalid();
}

export async function deployment(read:Reader,main:string,test:string,id?:number) {
  const path='test-server-release.yml';
  const run=id ? workflow.parse(await read('/actions/runs/'+id)) :
    runList.parse(await read(`/actions/workflows/${path}/runs?branch=main&event=workflow_run&per_page=50`)).workflow_runs
      .find(r=>r.display_title.startsWith('测试环境更新 · '+test+' · CI '));
  if (!run || (id && run.id!==id) || !run.display_title.startsWith('测试环境更新 · '+test+' · CI ') ||
    run.head_sha!==main || run.head_branch!=='main' || run.path!=='.github/workflows/'+path ||
    run.event!=='workflow_run' || run.status!=='completed' || run.conclusion!=='success') return;
  const checked=await jobs(read,run);
  const ack=checked.find(j=>j.name==='部署到测试 K8S 集群');
  const acceptance=checked.find(j=>j.name==='核对已部署版本的公网入口');
  const matches=ack?.steps?.filter(s=>s.conclusion==='success' && s.name.startsWith('集群回执 · '));
  const digest=matches?.[0]?.name.split(' · ')[3];
  if (matches?.length!==1 || matches[0]?.name!=='集群回执 · server · '+test+' · '+digest ||
      !digest || !/^sha256:[a-f0-9]{64}$/.test(digest) || !acceptance ||
      !hasStep(acceptance,'发布成功 · '+test) || !hasStep(acceptance,`已验收部署 · server · ${run.id} · ${test}`)) return;
  const roles=ack?.steps?.find(s=>s.name.startsWith('部署回执 · ') && s.conclusion==='success')?.name.split(':').at(-1)?.split(',');
  if (!roles?.length || roles.some(r=>!['api-server','worker','admin','scheduler','h5','web'].includes(r))) return;
  return {run:run.id,attempt:run.run_attempt,digest,roles};
}

export async function freezeRefs(read:Reader,ref:string) {
  const [main,head]=await Promise.all([refSha(read,'main'),refSha(read,ref)]);
  const cmp=z.object({status:z.literal('ahead'),merge_base_commit:z.object({sha:z.literal(main)})});
  if(!cmp.safeParse(await read(`/compare/${main}...${head}?per_page=1`)).success)
    throw new TaskError(409,'请将最新 main 合入原分支，核对本期差异后重新送测。');
  return {main,head};
}
const mergedPR=z.object({number,merged:z.literal(true),merge_commit_sha:sha,base:ref,head:ref});
export async function testedPR(read:Reader,v:Version,id:number) {
  if (!v.head) throw invalid();
  const pr=mergedPR.parse(await read('/pulls/'+number.parse(id)));
  if(pr.number!==id || pr.base.ref!=='test') throw invalid();
  const [main,source,test]=await Promise.all([refSha(read,'main'),refSha(read,v.ref),refSha(read,'test')]);
  if (v.main!==main || v.head!==source || pr.merge_commit_sha!==test) throw invalid();
  const commit=z.object({sha:z.literal(test),parents:z.tuple([z.object({sha}),z.object({sha:z.literal(pr.head.sha)})])})
    .parse(await read('/git/commits/'+test));
  if (pr.head.ref!==v.ref || pr.head.sha!==source) {
    const compare=z.object({merge_base_commit:z.object({sha:z.literal(source)})});
    if(!compare.safeParse(await read(`/compare/${source}...${pr.head.sha}?per_page=1`)).success) throw invalid();
  }
  if(commit.parents[0].sha===source) throw invalid();
  return {test,release:await deployment(read,main,test)};
}

async function checkedVersion(read:Reader,pr:Pull,v:Version) {
  if(v.state!=='proposed' || v.number!==pr.number || v.ref!==pr.head.ref || v.head!==pr.head.sha ||
    v.main!==pr.base.sha || !v.test || !v.run || !v.attempt || !v.releaseRun) throw invalid();
  if(await refSha(read,v.ref)!==v.head) throw invalid();
  const run=workflow.parse(await read('/actions/runs/'+v.run));
  if(run.id!==v.run || run.run_attempt!==v.attempt || run.status!=='completed' ||
    run.head_sha!==v.main || run.head_branch!=='main' || run.path!=='.github/workflows/version-promotion.yml' ||
    !['schedule','workflow_run','workflow_dispatch'].includes(run.event)) throw invalid();
  const list=await runJobs(read,run);
  const mark=`主线提案 · ${v.id} · ${v.revision-1} · ${v.head}`;
  if(!list.some(j=>j.run_id===v.run && j.run_attempt===v.attempt && j.head_sha===v.main &&
    j.conclusion==='success' && hasStep(j,mark))) throw invalid();
  const release=await deployment(read,v.main,v.test,v.releaseRun);
  if (!release || release.attempt!==v.releaseAttempt || release.digest!==v.digest) throw invalid();
  return release;
}
export async function readPR(read:Reader,id:number,main:string,test:string,v?:Version) {
  const pr=pull.parse(await read('/pulls/'+number.parse(id)));
  if(pr.number!==id || pr.base.ref!=='main' || pr.base.sha!==main || ['test','main'].includes(pr.head.ref)) throw invalid();
  if (!v) await verifyControl(read,pr);
  const [ci,release]=await Promise.all([pullCI(read,pr),v ? checkedVersion(read,pr,v) : undefined]);
  return {number:id,head:pr.head.sha,main,test:v?.test??test,title:pr.title,files:pr.changed_files,control:!v,ref:pr.head.ref,
    ci,release,version:v?.id,revision:v?.revision,ready:ci.status==='passed' && pr.mergeable===true && (!v || !!release)};
}
export async function dashboard(read:Reader,versions:Version[]=[]) {
  const [main,test,results]=await Promise.all([refSha(read,'main'),refSha(read,'test'),read('/pulls?base=main&state=open&per_page=100')]);
  const pulls=z.array(z.object({number,user:z.object({id:number}).optional(),head:z.object({ref:z.string(),repo:z.object({id:number}).nullable()})})).parse(results);
  const byPr=new Map(versions.filter(v=>v.state==='proposed').map(v=>[v.number,v]));
  const ids=new Set<number>([...byPr.keys()].filter((n):n is number=>n!==null));
  for (const p of pulls) if(p.head.repo?.id===repoId && p.user?.id===owner.id && p.head.ref.startsWith('codex/') &&
    !versions.some(v=>v.ref===p.head.ref)) ids.add(p.number);
  const blocked:number[]=[];
  const proposals=await Promise.all([...ids].map(async id=>{
    try{return await readPR(read,id,main,test,byPr.get(id));}catch{if(byPr.has(id))blocked.push(id);}
  }));
  return {main,test,checkedAt:Date.now(),blocked,proposals:proposals.filter(p=>p!==undefined)};
}
export async function verifyCandidate(read:Reader,item:Selection,versions:Version[]=[]) {
  if(!item.number) throw invalid();
  const v=versions.find(v=>v.state==='proposed' && v.number===item.number);
  if(!v && versions.some(ver=>ver.ref && ver.head===item.head)) throw invalid();
  const candidate=await readPR(read,item.number,item.main,item.test,v);
  if(!candidate.ready || candidate.head!==item.head || candidate.test!==item.test || await refSha(read,'main')!==item.main ||
    (!v && await refSha(read,'test')!==item.test))throw invalid();
  return candidate;
}