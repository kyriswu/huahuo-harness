import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { TaskError } from '../../dev/store.js';
import { github, hasStep, owner, projects, refSha, runJobs, sha, verifyOwner, workflow,
  type Project, type Reader, type Selection } from './github.js';

const fail = (message: string) => new TaskError(409, message);
const stale = () => fail('主线提交或发布记录已变化，已停止自动审批。');
const pending = z.object({
  environment: z.object({ name: z.literal('production'), id: z.number().int().positive() }),
  current_user_can_approve: z.literal(true),
  reviewers: z.tuple([z.object({ type: z.literal('User'),
    reviewer: z.object({ id: z.literal(owner.id), login: z.literal(owner.login) }) })]),
});

async function latest(read: Reader, project: Project, file: string, event: string, commit: string) {
  const { workflow_runs: runs } = z.object({ workflow_runs: z.array(workflow) }).parse(await read(
    `/actions/workflows/${file}/runs?branch=main&event=${event}&head_sha=${commit}&per_page=100`));
  const target = projects[project];
  const run = runs.sort((a, b) => b.id - a.id)[0];
  if (!run) return;
  if (run.event !== event || run.head_branch !== 'main' || run.head_sha !== commit ||
      run.path !== '.github/workflows/' + file || run.run_attempt !== 1 ||
      [run.repository, run.head_repository].some(r => r.id !== target.id || r.full_name !== target.name)) throw stale();
  return run;
}

// The PR's head is not the commit which will be deployed. Bind both parents
// before following the main push and its automatic release workflow.
export async function verifyMerge(read: Reader, item: Selection, commit: string) {
  const result = z.object({ sha, parents: z.tuple([z.object({ sha }), z.object({ sha })]) })
    .parse(await read('/git/commits/' + commit));
  if (result.sha !== commit || result.parents[0].sha !== item.main || result.parents[1].sha !== item.head) throw stale();
}

export async function productionCandidate(read: Reader, project: Project, commit: string) {
  const target = projects[project];
  if (await refSha(read, 'main') !== commit) throw stale();
  const ci = await latest(read, project, target.ci, 'push', commit);
  if (!ci || ci.status !== 'completed') return;
  if (ci.conclusion !== 'success') throw fail('main CI 未通过，已停止自动审批。');
  const checks = await runJobs(read, ci);
  if (!checks.some(j => j.name === target.check && j.conclusion === 'success') ||
      !checks.every(j => ['success', 'skipped'].includes(j.conclusion ?? ''))) throw stale();
  const release = await latest(read, project, target.release, 'workflow_run', commit);
  if (!release) return;
  if (release.status === 'completed') throw fail('正式发布流程已结束，请核对 GitHub 上的运行结果。');
  if (release.status !== 'waiting') return;
  const jobs = await runJobs(read, release);
  if (jobs.length !== 2 || !jobs.some(j => j.name === target.prepare && j.conclusion === 'success' && hasStep(j, target.step)) ||
      !jobs.some(j => j.name === target.deploy && j.status === 'waiting' && j.conclusion === null)) throw stale();
  const result = z.tuple([pending]).safeParse(await read('/actions/runs/' + release.id + '/pending_deployments'));
  if (!result.success || result.data[0].environment.id !== target.environment) {
    throw fail('GitHub 未确认你的正式环境审批权限，请核对授权。');
  }
  return { run: release.id, ci: ci.id, environment: target.environment };
}

export async function approveProduction(token: string, project: Project, commit: string, run: number) {
  const target = projects[project];
  const result = await github(`/repos/${target.name}/actions/runs/${run}/pending_deployments`, token, {
    environment_ids: [target.environment], state: 'approved', comment: 'Huahuo Harness · ' + commit,
  });
  const receipt = z.tuple([z.object({ sha: z.literal(commit), environment: z.literal('production') })]).safeParse(result);
  if (!receipt.success) throw fail('审批回执待核对，请查看 GitHub 发布记录。');
}

export async function publishMerge(read: Reader, token: string, item: Selection, commit: string,
    checkSession: () => Promise<void>, onReady: (run: number) => void, pause = () => delay(15_000)) {
  const project = item.project ?? 'server';
  await verifyMerge(read, item, commit);
  const deadline = Date.now() + 25 * 60_000;
  while (Date.now() < deadline) {
    await checkSession();
    const candidate = await productionCandidate(read, project, commit);
    if (!candidate) {
      await pause();
      continue;
    }
    await verifyOwner(token, project);
    await checkSession();
    const current = await productionCandidate(read, project, commit);
    if (!current || current.run !== candidate.run || current.ci !== candidate.ci) throw stale();
    await checkSession();
    if (await refSha(read, 'main') !== commit) throw stale();
    onReady(current.run);
    await approveProduction(token, project, commit, current.run);
    return current.run;
  }
  throw fail('等待 main CI 或正式发布超时，请查看 GitHub。');
}

export async function releaseResult(read: Reader, project: Project, commit: string, id: number) {
  const target = projects[project];
  const run = workflow.parse(await read('/actions/runs/' + id));
  if (run.id !== id || run.head_sha !== commit || run.run_attempt !== 1 || run.event !== 'workflow_run' ||
      run.head_branch !== 'main' || run.path !== '.github/workflows/' + target.release ||
      run.repository.id !== target.id || run.head_repository.id !== target.id) throw stale();
  if (run.status !== 'completed') return;
  const jobs = await runJobs(read, run);
  return run.conclusion === 'success' && jobs.some(j => j.name === target.deploy && j.conclusion === 'success')
    ? 'deployed' : 'failed';
}
