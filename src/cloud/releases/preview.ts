import { z } from 'zod';
import { projects, runJobs, sha, workflow, type Project, type Reader, type Selection } from './github.js';
import { verifyMerge } from './deployment.js';

const deployment = z.object({
  id: z.number().int().positive(), sha, ref: z.literal('main'), environment: z.literal('production'),
  performed_via_github_app: z.object({ slug: z.literal('github-actions') }),
});
const status = z.object({ state: z.string(), log_url: z.string(), environment: z.literal('production') });

async function lastDeployment(read: Reader, project: Project) {
  const target = projects[project];
  const entries = z.array(deployment).parse(await read('/deployments?environment=production&per_page=10'));
  for (const entry of entries.sort((a, b) => b.id - a.id)) {
    const history = z.array(status).parse(await read('/deployments/' + entry.id + '/statuses?per_page=100'));
    const latest = history[0];
    // A cancelled approval never reached the deployment job. A failed rollout may have changed live services.
    if (latest?.state === 'error' && history.slice(1).some(s => s.state === 'waiting') &&
        history.every(s => ['waiting', 'error'].includes(s.state))) continue;
    if (latest?.state !== 'success') return;
    const prefix = 'https://github.com/' + target.name + '/actions/runs/';
    const match = latest.log_url.slice(prefix.length).match(/^(\d+)\/job\/\d+$/);
    if (!latest.log_url.startsWith(prefix) || !match) return;
    const run = workflow.parse(await read('/actions/runs/' + match[1]));
    if (run.id !== Number(match[1]) || run.head_sha !== entry.sha || run.head_branch !== 'main' ||
        run.path !== '.github/workflows/' + target.release || run.status !== 'completed' || run.conclusion !== 'success' ||
        run.repository.id !== target.id || run.head_repository.id !== target.id) return;
    const jobs = await runJobs(read, run);
    if (jobs.some(job => job.name === target.deploy && job.conclusion === 'success')) {
      return { sha: entry.sha, run: run.id };
    }
    return;
  }
}

const planPath = 'scripts/release/plan.json';
const planSchema = z.object({
  version: z.literal(1), baseRevision: sha.nullable(),
  services: z.array(z.enum(['api-server', 'worker', 'scheduler', 'admin', 'h5', 'web', 'agent'])).min(1),
  database: z.object({ migrations: z.array(z.string()) }),
  compatibility: z.record(z.string(), z.boolean()),
  rollout: z.object({ mode: z.string(), pendingPrerequisites: z.array(z.string()).optional() }).optional(),
  smoke: z.string(),
});
async function readPlan(read: Reader, candidate: string) {
  const file = z.object({ path: z.literal(planPath), type: z.literal('file'), encoding: z.literal('base64'),
    size: z.number().int().positive().max(65536), content: z.string().max(90000) })
    .parse(await read('/contents/' + planPath + '?ref=' + candidate));
  const bytes = Buffer.from(file.content, 'base64');
  if (bytes.length !== file.size) throw Error('Incomplete plan');
  return planSchema.parse(JSON.parse(bytes.toString('utf8')));
}

const comparison = z.object({
  status: z.literal('ahead'), merge_base_commit: z.object({ sha }),
  files: z.array(z.object({ filename: z.string(), previous_filename: z.string().optional(), status: z.string() })),
});
const control = /^(?:\.github\/|\.agents\/|docs\/|specs\/|tests?\/|deploy\/production\/|scripts\/kubernetes\/|(?:AGENTS|README|CHANGELOG|LICENSE)(?:\.md)?$)/;
const releaseControl = /^scripts\/release\/(?:main-release-readiness|test-release-.*|release-events|production-source|deployment-policy|promote-test|release-plan|version-candidate|version-promotion)\./;
const business = (file: string) => file !== planPath && file !== 'src/release/plan.ts' &&
  !control.test(file) && !releaseControl.test(file);

async function changesSince(read: Reader, base: string, candidate: string) {
  const diff = comparison.parse(await read('/compare/' + base + '...' + candidate));
  if (diff.merge_base_commit.sha !== base || diff.files.length >= 300 ||
      diff.files.some(f => f.status === 'renamed' && !f.previous_filename)) throw Error('Incomplete comparison');
  return diff.files;
}

const names = { 'api-server': 'API', worker: 'Worker', scheduler: 'Scheduler', admin: '后台', h5: 'H5', web: 'Web', agent: 'Agent' };
type Plan = z.infer<typeof planSchema>;
type Files = Awaited<ReturnType<typeof changesSince>>;

function describeChanges(files: Files, plan?: Plan) {
  if (!files.length) return '仅发布清单有变更';
  const deleted = files.filter(f => f.status === 'removed');
  const examples = (deleted.length ? deleted : files).slice(0, 2)
    .map(f => f.filename.split('/').pop()!.slice(0, 32)).join('、');
  const scope = plan ? plan.services.map(role => names[role]).join('、') + ' · ' : '';
  return scope + files.length + ' 个文件 · ' + (deleted.length ? '删除 ' : '') + examples;
}

function planIssue(project: Project, base: string, plan: Plan, files: Files) {
  if (!plan.baseRevision) return '缺少发布基准';
  if (plan.baseRevision !== base) {
    return files.length ? '基准已过期 · ' + plan.baseRevision.slice(0, 8) : '清单有变更，需复核';
  }
  if (plan.services.some(role => (role === 'agent') !== (project === 'agent'))) return '服务与仓库不匹配';
  if (plan.smoke !== (project === 'server' ? 'authenticated' : 'health')) return '验收方式需复核';
  if (Object.values(plan.compatibility).includes(false) || plan.rollout?.mode === 'maintenance' ||
      plan.rollout?.pendingPrerequisites?.length) return '有待处理的发布条件';
  if (project === 'server') {
    const required = {
      'api-server': /^src\/(?:apps|entrypoints)\/api-server\.ts$/,
      worker: /^src\/entrypoints\/worker(?:-audio)?\.ts$/,
      scheduler: /^src\/entrypoints\/scheduler\.ts$/,
      admin: /^admin-ui\//, h5: /^(?:h5-ui|shared-ui)\//, web: /^web-ui\//,
    } as const;
    for (const role of Object.keys(required) as Array<keyof typeof required>) {
      if (!plan.services.includes(role) && files.some(f => required[role].test(f.filename) ||
          (f.previous_filename && required[role].test(f.previous_filename)))) return '清单缺少 ' + names[role];
    }
  }
  const migrations = files.filter(f => f.filename.startsWith('migrations/') && f.filename.endsWith('.sql'));
  if ((project === 'agent' && plan.database.migrations.length) || migrations.length !== plan.database.migrations.length ||
      migrations.some(f => f.status !== 'added' || !plan.database.migrations.includes(f.filename.slice(11)))) {
    return '迁移与清单不一致';
  }
  return '';
}

export async function publishPreview(read: Reader, item: Selection & { merge?: string | null }) {
  const project = item.project ?? 'server';
  const receipt = await lastDeployment(read, project).catch(() => undefined);
  if (!receipt) return { last: '未核实', changes: '待核对', plan: '无法核实发布基准', warning: true };
  const base = receipt.sha;
  const last = base.slice(0, 8);
  if (!item.merge) return { last, run: receipt.run, changes: '待核对', plan: '合并结果尚未生成', warning: true };
  await verifyMerge(read, item, item.merge);
  const [plan, diff] = await Promise.all([
    readPlan(read, item.merge).catch(() => undefined),
    changesSince(read, base, item.merge).catch(() => undefined),
  ]);
  if (!diff) return { last, run: receipt.run, changes: '差异待核对', plan: '差异不完整，需复核', warning: true };
  const files = diff.filter(f => business(f.filename) || (f.previous_filename && business(f.previous_filename)));
  // A change to the release plan alone can request a configuration rollout.
  if (!files.length && !diff.some(f => f.filename === planPath || f.previous_filename === planPath)) {
    return { last, run: receipt.run, changes: '无待发业务变更',
      plan: plan ? '本次无需业务发布' : '清单缺失或无法读取', warning: !plan };
  }
  const issue = plan ? planIssue(project, base, plan, files) : '清单缺失或无法读取';
  return {
    last, run: receipt.run, changes: describeChanges(files, issue ? undefined : plan),
    plan: issue || '基准一致 · ' + plan?.database.migrations.length + ' 项迁移',
    warning: Boolean(issue),
  };
}
