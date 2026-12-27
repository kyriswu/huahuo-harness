import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startAdminSession } from '../src/cloud/admin-auth.js';
import { harnessRoutes } from '../src/cloud/routes.js';
import { apiPrefix } from '../src/shared/protocol.js';
import { dashboard, readPR, repository, verifyCandidate } from '../src/cloud/promotions/github.js';

const origin = 'https://harness.example';
const main = '66e54d20460798ec8933abfd785ea0e6cc9e4015', head = 'd6f5235b1e80a96edc28567594f93b75d11d3c5f';
const target = { number:533, main, test:'c'.repeat(40), head };
const repo = { id:1415659399, full_name:repository };
const actor = { login:'kyriswu', id:5120703 };
const auth = { origin, 'Content-Type':'application/json' };
const serverPath = '/repos/' + repository;
const makeStep = (name:string) => ({ name, conclusion:'success' });

function fixture(business = false) {
  const branch = business ? 'promotion/server-' + target.test.slice(0,12) + '-' + main.slice(0,12)
    : 'codex/auto-promote-verified-test';
  const id = business ? 541 : 533;
  const pr = { number:id, head:{ ref:branch, repo, sha:head }, base:{ ref:'main', repo, sha:main },
    title:'Candidate', draft:false, mergeable:true, auto_merge:null, changed_files:4,
    state:'open', user:business ? { login:'huahuo-server-promotion[bot]', id:123 } : actor };
  const ci = { id:22, event:'pull_request', status:'completed', conclusion:'success', run_attempt:1, head_repository:repo,
    repository:repo, head_branch:branch, head_sha:head, path:'.github/workflows/release-smoke-check.yml', display_title:'CI' };
  const job = { name:'Server CI', run_id:22, run_attempt:1, head_sha:head, conclusion:'success' };
  const check = { ...job, name:'Server code checks', steps:[makeStep(['PR 检查记录',id,'main',branch,head,repo.id].join(' · '))] };
  const deployment = { ...ci, id:33, head_sha:main, head_branch:'main', event:'workflow_run',
    path:'.github/workflows/test-server-release.yml', display_title:'测试环境更新 · ' + target.test + ' · CI 11' };
  const ack = { ...job, run_id:33, head_sha:main, name:'部署到测试 K8S 集群', steps:[
    makeStep('集群回执 · server · ' + target.test + ' · sha256:' + 'a'.repeat(64)),makeStep('部署回执 · 123:456:h5'),
  ] };
  const accepted = { ...ack, name:'核对已部署版本的公网入口', steps:[
    makeStep('已验收部署 · server · 33 · ' + target.test),makeStep('发布成功 · ' + target.test),
  ] };
  const data:Record<string,unknown> = {
    '/git/ref/heads/main':{ ref:'refs/heads/main', object:{type:'commit', sha:main} },
    '/git/ref/heads/test':{ ref:'refs/heads/test', object:{type:'commit', sha:target.test} },
    ['/compare/'+main+'...'+target.test+'?per_page=1']:{ahead_by: business ? 2 : 0},
    '/pulls?base=main&state=open&per_page=100':[pr], ['/pulls/'+id]:pr,
    ['/actions/workflows/release-smoke-check.yml/runs?event=pull_request&head_sha='+head+'&per_page=10']:{workflow_runs:[ci]},
    '/actions/runs/22/attempts/1/jobs?per_page=100':{total_count:2,jobs:[job,check]},
    ['/git/commits/'+head]:{sha:head,parents:[{sha:main},{sha:target.test}]},
    ['/compare/'+main+'...'+head+'?per_page=1']:{files:['a','b','c','d'].map(filename=>({filename}))},
    ['/compare/'+target.test+'...'+head+'?per_page=1']:{files:[{filename:'.github/workflows/promote-test.yml'}]},
    '/actions/workflows/test-server-release.yml/runs?branch=main&event=workflow_run&per_page=10':{workflow_runs:[deployment]},
    '/actions/runs/33/attempts/1/jobs?per_page=100':{total_count:2,jobs:[ack,accepted]},
  };
  async function read(key:string) { assert.ok(key in data, 'Unexpected resource ' + key); return data[key]; }
  return { pr, ci, job, check, deployment, ack, accepted, data, read };
}
test('the workflow bootstrap is pinned and never claims a business deployment', async () => {
  const {read} = fixture();
  const board = await dashboard(read);
  assert.equal(board.ahead,0);
  assert.equal(board.proposals.length,1);
  assert.equal(board.proposals[0].control,true);
  assert.equal(board.proposals[0].ready,true);
  assert.equal(board.proposals[0].release,undefined);
});
test('business promotion requires the tested pair of parents, a real cluster receipt and public acceptance',async()=>{
  const { read, data, accepted, ack } = fixture(true);
  const selected = { ...target, number:541 };
  const proposal = await verifyCandidate(read,selected);
  assert.deepEqual(proposal.release?.roles,['h5']);
  accepted.steps[0].conclusion='skipped';
  await assert.rejects(verifyCandidate(read,selected));
  accepted.steps[0].conclusion='success';
  ack.steps[0].conclusion='skipped';
  await assert.rejects(verifyCandidate(read,selected));
  ack.steps[0].conclusion='success';
  data['/git/commits/'+head] = { sha:head,parents:[{sha:main},{sha:head}] };
  await assert.rejects(verifyCandidate(read,selected));
});
for(const change of ['head','foreign','draft','base','target','workflow','failed','skipped','rerun','otherPR','auto','conflict','spoof'] as const) {
  test('rejects ' + change + ' before merge', async()=>{
    const { read, data, pr, ci, job, check } = fixture();
    if(change==='head') pr.head.sha=main;
    if(change==='foreign') pr.head.repo={...repo,id:12};
    if(change==='draft') pr.draft=true;
    if(change==='base') pr.base.sha=head;
    if(change==='target') data['/git/ref/heads/test']={ref:'refs/heads/test',object:{type:'commit',sha:main}};
    if(change==='workflow') ci.path='unrelated.yml';
    if(change==='failed') ci.conclusion='failure';
    if(change==='skipped') job.conclusion='skipped';
    if(change==='rerun') job.run_attempt=2;
    if(change==='otherPR') check.steps[0].name='PR 检查记录 · 111';
    if(change==='auto') Object.assign(pr,{auto_merge:{}});
    if(change==='conflict') pr.mergeable=false;
    if(change==='spoof') pr.user={...actor,id:1};
    await assert.rejects(verifyCandidate(read,target));
  });
}
test('a replacement tree with the same parents cannot substitute code or move workflow files',async()=>{
  const {read,data}=fixture(true);
  const key=(sha:string)=>'/compare/'+sha+'...'+head+'?per_page=1';
  const selected={...target,number:541};
  data[key(target.test)]={files:[{filename:'src/unverified.ts'}]};
  await assert.rejects(verifyCandidate(read,selected));
  data[key(target.test)]={files:Array.from({length:300},()=>({filename:'docs/large'}))};
  await assert.rejects(verifyCandidate(read,selected));
  data[key(target.test)]={files:[]};
  data[key(main)]={files:[{filename:'a',previous_filename:'.github/workflows/publish.yml'},
    {filename:'b'},{filename:'c'},{filename:'d'}]};
  await assert.rejects(verifyCandidate(read,selected));
});
test('only exact promotion branches are eligible',async()=>{
  const {read,pr}=fixture(true);
  pr.head.ref='test';
  await assert.rejects(readPR(read,541,main,target.test));
});

async function call(path:string, headers: Record<string,string>, body?:unknown) {
  const method = body === undefined ? 'GET' : 'POST';
  const route = harnessRoutes.find(r => r.path === apiPrefix + '/promotions' + path && r.method === method);
  assert.ok(route && 'handler' in route);
  const raw = new Request(origin + route.path, { headers, method, body: JSON.stringify(body) });
  const response = await route.handler({req:{raw,param:()=>undefined}} as never,async()=>{});
  assert.ok(response instanceof Response);
  return response;
}
test('team requests, OAuth session binding, live checks and one-shot owner confirmation with a fake GitHub transport',async t=>{
  const dir = mkdtempSync(join(tmpdir(),'harness-promotion-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const operator = 'test-only-bearer-not-eligible-for-promotion';
  Object.assign(process.env,{ HARNESS_DB_PATH:join(dir,'test.sqlite'), HUAHUO_AUTH_URL:origin, HUAHUO_AUTH_PUBLIC_ORIGIN:origin,
    HARNESS_ADMIN_ORIGIN:origin, HUAHUO_AUTH_ENVIRONMENT:'test', HUAHUO_AUTH_CLIENT_SECRET:'test-only-auth-client-secret-0123456789',
    HARNESS_OPERATOR_TOKEN:operator, HARNESS_PROMOTION_CLIENT_ID:'fixture-client', HARNESS_PROMOTION_CLIENT_SECRET:'fixture-secret' });
  function member(openId?: string, tenantKey='one'){
    const cookie = startAdminSession(new Request(origin),new URL(origin),'name',openId?{openId,tenantKey}:undefined);
    return {...auth,cookie:cookie.split(';')[0]};
  }
  const alice=member('ou_alice'),bob=member('ou_bob'),other=member('ou_alice','two');
  let identity = {...actor,id:11}, writes=0, access=true;
  const {read,ci} = fixture();
  const token = 'test-oauth-user-credential';
  let challenge='';
  t.mock.method(globalThis,'fetch',async (url:string, options:RequestInit)=>{
    assert.equal(options.redirect,'error');
    if(url===origin+'/v1/access')return Response.json({roleKey:'access',environment:'test'},{status:access?200:403});
    if(url==='https://github.com/login/oauth/access_token'){
      const {code_verifier}=JSON.parse(options.body as string);
      assert.equal(createHash('sha256').update(code_verifier).digest('base64url'),challenge);
      return Response.json({access_token:token,expires_in:1800});
    }
    assert.ok(url.startsWith('https://api.github.com/'));
    if(url.endsWith('/user'))return Response.json(identity);
    if(url.endsWith(serverPath))return Response.json({...repo,owner:actor,permissions:{push:true}});
    const path=url.slice(('https://api.github.com'+serverPath).length);
    if(options.method==='PUT'){
      assert.equal(path,'/pulls/533/merge');
      assert.deepEqual(JSON.parse(options.body as string),{sha:head,merge_method:'merge'});
      assert.equal(new Headers(options.headers).get('authorization'),'Bearer '+token);
      writes++;return Response.json({merged:true,sha:main});
    }
    return Response.json(await read(path));
  });
  assert.equal((await call('',{})).status,401);
  assert.equal((await call('',member())).status,401);
  assert.equal((await call('',{...alice,authorization:'Bearer '+operator})).status,403);
  assert.equal((await call('/request',{...alice,origin:'https://other.example'},target)).status,403);
  assert.equal((await call('/prepare',alice,target)).status,403);
  assert.equal((await call('/merge',alice,{...target,confirmation:'a'.repeat(43)})).status,403);
  assert.equal((await call('/request',alice,{...target,note:'test',owner:true})).status,400);
  for(const user of [alice,alice,bob])assert.equal((await call('/request',user,{...target,note:'ready'})).status,200);
  assert.equal((await (await call('',bob)).json()).events.length,2);
  assert.deepEqual((await (await call('',other)).json()).events,[]);
  const callback = await call('/callback',{});
  assert.match(callback.headers.get('content-security-policy')!,/frame-ancestors 'none'/);
  assert.equal(callback.headers.get('cache-control'),'no-store');
  async function oauth(user:typeof alice) {
    const url = new URL((await (await call('/authorize',user,{})).json()).url);
    assert.equal(url.origin,'https://github.com');
    assert.equal(url.searchParams.get('code_challenge_method'),'S256');
    challenge=url.searchParams.get('code_challenge')!;
    return { code:'fixture-code',state:url.searchParams.get('state') };
  }
  const failed = await oauth(bob);
  assert.equal((await call('/connect',bob,failed)).status,403);
  identity=actor;
  assert.equal((await call('/connect',bob,failed)).status,403);
  const ok = await oauth(alice);
  assert.equal((await call('/connect',bob,ok)).status,403);
  assert.equal((await call('/connect',alice,ok)).status,200);
  const view = await (await call('',alice)).json();
  assert.equal(view.owner,true);
  assert.ok(!JSON.stringify(view).includes(token));
  assert.equal((await (await call('',bob)).json()).owner,false);
  assert.equal((await call('/prepare',member('ou_alice'),target)).status,403);
  const confirmation=async()=>({...target,...await (await call('/prepare',alice,target)).json()});
  const stale=await confirmation();
  assert.equal((await call('/merge',bob,stale)).status,403);
  ci.conclusion='failure';
  assert.equal((await call('/merge',alice,stale)).status,409);
  ci.conclusion='success';
  assert.equal((await call('/merge',alice,stale)).status,409);
  const decision=await confirmation();
  assert.equal(writes,0);
  access=false;
  assert.equal((await call('/merge',alice,decision)).status,403);
  access=true;
  assert.equal((await call('/merge',alice,decision)).status,200);
  assert.equal((await call('/merge',alice,decision)).status,409);
  assert.equal(writes,1);
  assert.equal((await (await call('',bob)).json()).events[0].kind,'merged');
  assert.equal((await call('/disconnect',alice,{})).status,200);
  assert.equal((await call('/prepare',alice,target)).status,403);
  process.env.HUAHUO_AUTH_ENVIRONMENT='production';
  assert.equal((await call('/callback',{})).status,404);
});
