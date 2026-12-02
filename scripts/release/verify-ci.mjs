import assert from 'node:assert/strict';

assert.equal(process.env.GITHUB_REPOSITORY, 'kyriswu/huahuo-harness');
assert.equal(process.env.GITHUB_REF, 'refs/heads/main');
const sha = process.env.GITHUB_SHA;
assert.match(sha, /^[a-f0-9]{40}$/);
assert.ok(process.env.GH_TOKEN);
const response = await fetch(
  'https://api.github.com/repos/kyriswu/huahuo-harness/actions/workflows/ci.yml/runs?event=push&head_sha=' + sha + '&per_page=100',
  { headers: { Authorization: 'Bearer ' + process.env.GH_TOKEN, Accept: 'application/vnd.github+json' },
    redirect: 'error', signal: AbortSignal.timeout(15000) },
);
assert.equal(response.status, 200);
const { workflow_runs: runs } = await response.json();
const latest = runs.filter(run => run.head_sha === sha && run.head_branch === 'main')
  .sort((a, b) => b.id - a.id)[0];
assert.ok(latest?.status === 'completed' && latest.conclusion === 'success', 'Wait for Harness CI to pass on this main commit.');
console.log('The exact main commit passed Harness CI.');
