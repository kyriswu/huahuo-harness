import {appendFileSync, readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';

const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
const base = process.env.GITHUB_EVENT_NAME === 'pull_request' ? event.pull_request?.base?.sha : event.before;
const checks = {cloud:false, runner:false, desktop:false};
let files;
if (process.env.GITHUB_EVENT_NAME !== 'workflow_dispatch' && /^[a-f0-9]{40}$/.test(base || '') && !/^0+$/.test(base)) {
  const diff = spawnSync('git', ['diff', '--name-only', '-z', base, 'HEAD'], {encoding:'utf8'});
  if (diff.status === 0) files = diff.stdout.split('\0').filter(Boolean);
}
// Reuse unchanged checks only from a revision whose full CI already succeeded.
let baselinePassed = false;
if (files && process.env.GH_TOKEN && process.env.GITHUB_REPOSITORY === 'kyriswu/huahuo-harness') {
  try {
    const response = await fetch('https://api.github.com/repos/kyriswu/huahuo-harness/actions/workflows/ci.yml/runs?per_page=100', {
      headers: {Authorization:'Bearer ' + process.env.GH_TOKEN, Accept:'application/vnd.github+json'},
      redirect:'error', signal:AbortSignal.timeout(15000),
    });
    if (response.ok) {
      const {workflow_runs: runs} = await response.json();
      const baseline = runs.filter(run => run.head_sha === base && run.event === 'push')
        .sort((a, b) => b.id - a.id)[0];
      baselinePassed = baseline?.status === 'completed' && baseline.conclusion === 'success';
    }
  } catch { /* An unavailable baseline requires all checks. */ }
}
if (!baselinePassed) files = undefined;
if (!files) Object.assign(checks, {cloud:true, runner:true, desktop:true});
else for (const file of files) {
  if (/^(docs\/|.*\.md$)/.test(file)) continue;
  if (file === 'scripts/ci-changes.mjs') {
    Object.assign(checks, {cloud:true, runner:true, desktop:true});
  } else if (file.startsWith('runner-go/')) {
    checks.runner = checks.desktop = true;
  } else if (file.startsWith('desktop/')) {
    checks.desktop = true;
  } else if (/^(src\/|test\/|scripts\/|deploy\/|Dockerfile$|compose\.yaml$|package(?:-lock)?\.json$|tsconfig\.json$)/.test(file)) {
    checks.cloud = true;
  } else Object.assign(checks, {cloud:true, runner:true, desktop:true});
}
for (const [name, required] of Object.entries(checks)) {
  appendFileSync(process.env.GITHUB_OUTPUT, name + '=' + required + '\n');
}
console.log('Required checks', checks);
