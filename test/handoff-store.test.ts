import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { HarnessCaseMemory } from '../src/cloud/case-memory.js';
import { caseReportEvidence } from '../src/cloud/report.js';
import { HarnessStore } from '../src/cloud/store.js';
import { claimRequestSchema, handoffReplySchema, handoffRequestSchema, handoffStateSchema, jobSchema, protocolVersion,
  jobEventSchema, batchCaseSchema, type JobEvent, type DeviceReport } from '../src/shared/protocol.js';

const nodeId = 'primary';
const otherNode = 'spare';
const hardwareHash = 'c'.repeat(64);
const device: DeviceReport = {
  id: hardwareHash, hardwareHash, platform: 'android', connectionId: '192.0.2.10:43000', model: 'Fixture',
  connection: 'connected', readiness: 'ready',
};
const target = { using: 'accessibility id', value: 'Home' };
const step = { id: 'phone', action: 'handoff', target, prompt: '请在手机上登录测试账号。', waitMs: 3_000 };
const job = (runId: string, steps: unknown[] = [step]) => jobSchema.parse({
  runId, platform: device.platform, deviceId: hardwareHash, appId: 'com.hangzhouchuda.huahuoai', caseId: 'login',
  caseVersion: '1', policyVersion: '1', steps, recovery: {},
});

function fixture(t: TestContext, path = ':memory:') {
  let now = 1_000;
  const open = () => new HarnessStore(path, { now: () => now, leaseMs: 100, heartbeatMs: 1_000 });
  let store = open();
  store.heartbeat(nodeId, [device]);
  t.after(() => store.close());
  return {
    store, advance: (ms: number) => { now += ms; },
    reopen: () => { store.close(); store = open(); return store; },
  };
}

test('home shows a blocking overlay on the original handoff and restores the signed instruction in sequence', t => {
  const { store } = fixture(t);
  store.enqueue(job('explicit-overlay'));
  const claim = store.claim(nodeId, [hardwareHash], [], false, true)!;
  const runId = claim.job.runId;
  const open = () => store.handoff(nodeId, runId, claim.leaseToken, step.id, 'open')!.handoff;
  const event = (sequence: number, message: string) => store.appendEvent(nodeId, runId, claim.leaseToken,
    { kind: 'recovery', stepId: step.id, sequence, message });
  const original = open();
  const permission = '手机出现授权或同意请求。请按用例核对。如果没有指定选项，请保留弹窗并反馈。';
  const biometric = '手机正在等待本人验证。请按用例处理指纹或人脸提示，再继续原操作。';
  assert.equal(event(1, permission), true);
  assert.deepEqual(store.listHandoffs()[0], { ...original, prompt: permission, guidance: step.prompt });
  assert.deepEqual(open(), original);
  assert.equal(event(3, '刚才的授权或验证提示已消失，继续核对原操作。'), true);
  assert.equal(event(2, biometric), true); // A delayed older event must not put the overlay back.
  assert.deepEqual(store.listHandoffs()[0], original);
  assert.deepEqual(store.runHandoffs(runId), [original]);
  const verifying = 'Runner 正在核验当前页面是否达到本步目标。 当前可见「设备列表」。';
  assert.equal(event(4, verifying), true);
  assert.deepEqual(store.listHandoffs()[0], { ...original, monitoring: true, prompt: verifying, guidance: step.prompt });
  assert.equal(event(5, '已回到人工操作开始时的页面。'), true);
  assert.deepEqual(store.listHandoffs()[0], original);
  const clipboard = '手机正在请求读取剪贴板。请在手机上选择「允许粘贴」或「不允许粘贴」，Runner 会继续核对原步骤。';
  assert.equal(event(6, clipboard), true);
  assert.equal(event(7, verifying), true);
  assert.deepEqual(store.listHandoffs()[0], { ...original, prompt: clipboard, guidance: step.prompt });
  assert.equal(event(8, '手机正在请求位置权限，可选「不允许」、「私人数据」。请按用例在手机上选择。'), true);
  assert.equal(store.listHandoffs()[0]?.prompt, clipboard);
  const microphone = '手机正在请求麦克风权限，可选「不允许」、「仅此一次」、「使用期间允许」。请按用例在手机上选择。';
  assert.equal(event(9, microphone), true);
  assert.equal(store.listHandoffs()[0]?.prompt, microphone);
  assert.equal(event(10, '刚才的授权或验证提示已消失，继续核对原操作。'), true);
  assert.deepEqual(store.listHandoffs()[0], original);
  assert.equal(store.requestHandoffRecheck(original.requestId, 'recheck-once')?.accepted, true);
  const rechecked = open();
  assert.equal(event(11, verifying), true);
  assert.equal(store.listHandoffs()[0]?.monitoring, true);
  const waiting = '还没看到完成标志，继续等待。';
  assert.equal(event(12, waiting), true);
  assert.deepEqual(store.listHandoffs()[0], { ...rechecked, prompt: waiting, guidance: step.prompt });
  assert.deepEqual(open(), rechecked);
});

test('step evidence keeps actual receipts scoped to this run and future steps as plans', t => {
  const {store} = fixture(t);
  const plan = job('step-evidence', ['outside','first','second','current','next','last','beyond'].map(id =>
    ({id, action: 'assertVisible', target: {using:'accessibility id',value:id}})));
  store.enqueue(plan);
  const claim = store.claim(nodeId, [hardwareHash], [], false, true)!;
  for (const [index, id] of ['outside','first','second','current'].entries()) {
    assert.ok(store.appendEvent(nodeId, plan.runId, claim.leaseToken,
      {kind: id === 'current' ? 'recovery' : 'step', sequence:index + 1, stepId:id, message:'已核对 ' + id}));
  }
  for (let i = 5; i <= 15; i++) assert.ok(store.appendEvent(nodeId, plan.runId, claim.leaseToken,
    {kind:'recovery', sequence:i, stepId:'current', message:'正在复核，验证码：123456'}));
  const records = store.stepObservations(plan.runId, 'current');
  assert.equal(records.length, 12);
  assert.equal(records.at(-1)?.sequence, 15);
  assert.deepEqual(store.stepObservations('different-run', 'current'), []);
  const nearby = store.nearbyStepEvidence(plan, 'current')!;
  assert.deepEqual(nearby.map(s => [s.id,s.position]), [['first',-2],['second',-1],['current',0],['next',1],['last',2]]);
  assert.equal(nearby[0]?.observations.at(-1)?.kind, 'step');
  assert.equal(nearby[2]?.observations.length, 8);
  assert.doesNotMatch(JSON.stringify(nearby), /123456/);
  assert.deepEqual(nearby[3]?.observations, []);
  assert.deepEqual(nearby[4]?.observations, []);
});

test('human handoff protocol is bounded and only new runners claim it', (t) => {
  const { store } = fixture(t);
  const { waitMs, ...defaults } = step;
  const defaultStep = job('defaults', [defaults]).steps[0];
  assert.equal(defaultStep.action === 'handoff' && defaultStep.waitMs, 30 * 60_000);
  assert.throws(() => job('too-long', [{ ...step, waitMs: 2 * 60 * 60_000 + 1 }]));
  assert.equal(handoffReplySchema.safeParse({ decision: 'recheck', proof: 'untrusted' }).success, false);
  const runner = { nodeId, protocolVersion, hardwareHashes: [hardwareHash], supportsHandoff: true };
  assert.equal(claimRequestSchema.safeParse(runner).success, true);
  store.enqueue(job('gated'));
  assert.equal(store.claim(nodeId, [hardwareHash]), null);
  const claim = store.claim(nodeId, [hardwareHash], [], false, true);
  assert.ok(claim);
  const { leaseToken } = claim;
  assert.equal(handoffRequestSchema.safeParse({
    nodeId, protocolVersion, runId: claim.job.runId, leaseToken, stepId: step.id, mode: 'open',
  }).success, true);
});

test('one durable handoff accepts one cross-channel reply and physical evidence wins before close', (t) => {
  const { store, advance } = fixture(t);
  const next = { ...step, id: 'next' };
  store.enqueue(job('ordered', [step, next]));
  const claim = store.claim(nodeId, [hardwareHash], [], false, true)!;
  const call = (mode: 'open' | 'observe' | 'expire', stepId = step.id) =>
    store.handoff(nodeId, claim.job.runId, claim.leaseToken, stepId, mode);
  assert.equal(call('open', next.id), null);
  assert.equal(call('observe', 'stranger'), null);
  const first = call('open')!;
  assert.equal(first.created, true);
  assert.equal(first.handoff.state, 'waiting');
  assert.equal(first.handoff.expiresAt, 4_000);
  assert.equal(handoffStateSchema.safeParse(first.handoff).success, true);
  assert.deepEqual(call('open'), { handoff: first.handoff, created: false });
  assert.equal(call('expire')?.handoff.state, 'waiting');
  const { requestId } = first.handoff;
  const reply = store.replyToHandoff(requestId, { decision: 'blocked', note: '等待人工登录' }, 'feishu');
  assert.equal(reply?.state, 'waiting');
  assert.deepEqual(store.replyToHandoff(requestId, { decision: 'recheck' }, 'admin'), reply);
  assert.equal(store.complete(nodeId, claim.job.runId, claim.leaseToken, { verdict: 'passed', message: 'Premature' }), false);
  const completed = call('observe')!.handoff;
  assert.equal(completed.state, 'completed');
  assert.equal(completed.reply?.source, 'feishu');
  assert.deepEqual(store.replyToHandoff(requestId, { decision: 'recheck' }, 'admin'), completed);
  assert.deepEqual(call('observe'), { handoff: completed, created: false });

  advance(50);
  const alreadyVisible = call('observe', next.id)!;
  assert.equal(alreadyVisible.created, false);
  assert.equal(alreadyVisible.handoff.state, 'completed');
  assert.ok(alreadyVisible.handoff.requestId !== requestId);
  assert.equal(store.complete(nodeId, claim.job.runId, claim.leaseToken, { verdict: 'passed', message: 'Observed' }), true);
  assert.deepEqual(store.listHandoffs().map(({ state }) => state), ['completed', 'completed']);
});

test('a waiting handoff survives cloud reopen and fences its expired short lease until the same phone reconnects', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'huahuo-handoff-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { store, advance, reopen } = fixture(t, join(directory, 'cloud.sqlite'));
  store.enqueue(job('waiting'));
  const claim = store.claim(nodeId, [hardwareHash], [], false, true)!;
  const opened = store.handoff(nodeId, claim.job.runId, claim.leaseToken, step.id, 'open')!;
  store.enqueue(job('next-run', [{ id: 'home', action: 'assertVisible', target }]));
  store.heartbeat(otherNode, [{ ...device, connectionId: 'spare-route' }]);
  advance(200);
  const recovered = reopen();
  assert.deepEqual(recovered.listHandoffs(), [opened.handoff]);
  assert.equal(recovered.getRun(claim.job.runId)?.status, 'running');
  assert.equal(recovered.claim(otherNode, [hardwareHash], [], false, true), null);
  assert.equal(recovered.activeJob(nodeId, claim.job.runId, claim.leaseToken), null);
  assert.equal(recovered.renew(nodeId, claim.job.runId, claim.leaseToken), null);
  assert.equal(recovered.complete(nodeId, claim.job.runId, claim.leaseToken, { verdict: 'blocked', message: 'Short lease expired' }), false);
  assert.equal(recovered.handoff(nodeId, claim.job.runId, claim.leaseToken, step.id, 'observe'), null);
  assert.equal(recovered.reconnect(otherNode, claim.job.runId, claim.leaseToken, hardwareHash), null);
  assert.equal(recovered.reconnect(nodeId, claim.job.runId, claim.leaseToken, 'a'.repeat(64)), null);
  recovered.heartbeat(nodeId, [{ ...device, connectionId: 'new-route' }]);
  assert.equal(recovered.reconnect(nodeId, claim.job.runId, claim.leaseToken, hardwareHash)?.connectionId, 'new-route');
  assert.equal(recovered.handoff(nodeId, claim.job.runId, claim.leaseToken, step.id, 'observe')?.handoff.state, 'completed');
});

test('blocked requests require Runner closure, and late replies cannot extend the deadline', (t) => {
  const { store, advance } = fixture(t);
  store.enqueue(job('waiting'));
  const claim = store.claim(nodeId, [hardwareHash], [], false, true)!;
  const call = (mode: 'open' | 'observe' | 'expire') => store.handoff(nodeId, claim.job.runId, claim.leaseToken, step.id, mode);
  const opened = call('open')!.handoff;
  assert.equal(store.replyToHandoff(opened.requestId, { decision: 'blocked' }, 'admin')?.state, 'waiting');
  const blocked = call('expire')!.handoff;
  assert.equal(blocked.state, 'blocked');
  assert.deepEqual(call('observe'), { handoff: blocked, created: false });
  assert.equal(store.complete(nodeId, claim.job.runId, claim.leaseToken, { verdict: 'blocked', message: 'Still not visible' }), true);

  store.enqueue(job('deadline'));
  const next = store.claim(nodeId, [hardwareHash], [], false, true)!;
  const deadline = store.handoff(nodeId, next.job.runId, next.leaseToken, step.id, 'open')!.handoff;
  advance(step.waitMs);
  const late = store.replyToHandoff(deadline.requestId, { decision: 'recheck' }, 'feishu');
  assert.equal(late?.state, 'expired');
  assert.equal(late.reply, undefined);
  assert.equal(store.getRun(next.job.runId)?.status, 'interrupted');
  assert.equal(store.reconnect(nodeId, next.job.runId, next.leaseToken, hardwareHash), null);
});

test('a run ending before the human deadline closes its handoff as blocked', (t) => {
  const { store } = fixture(t);
  store.enqueue(job('ended-early'));
  const { job: task, leaseToken } = store.claim(nodeId, [hardwareHash], [], false, true)!;
  const { handoff } = store.handoff(nodeId, task.runId, leaseToken, step.id, 'open')!;
  assert.ok(store.complete(nodeId, task.runId, leaseToken, { verdict: 'blocked', message: 'Invalid device configuration' }));
  const closed = store.replyToHandoff(handoff.requestId, { decision: 'recheck' }, 'admin');
  assert.equal(closed?.state, 'blocked');
  assert.equal(closed?.reply, undefined);
});

test('unexpected human action is durable on the current step and preserves the following planned handoff', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'huahuo-challenge-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { store, reopen } = fixture(t, join(directory, 'events.sqlite'));
  const current = 'check-account';
  const read = (id: string) => ({ id, action: 'assertVisible', target });
  store.enqueue(job('auth-window', [read('start'), read(current), step]));
  const { job: task, leaseToken } = store.claim(nodeId, [hardwareHash], [], false, true)!;
  const id = task.runId;
  assert.equal(store.handoff(nodeId, id, leaseToken, current, 'open', 'biometric'), null);
  assert.ok(store.appendEvent(nodeId, id, leaseToken, { kind: 'step', message: '已核对起始页面', sequence: 1, stepId: 'start' }));
  assert.equal(store.handoff(nodeId, id, leaseToken, current, 'observe', 'biometric'), null);
  const first = store.handoff(nodeId, id, leaseToken, current, 'open', 'biometric')!;
  assert.equal(first.created, true);
  assert.match(first.handoff.prompt, /指纹或人脸验证/);
  const recovered = reopen();
  assert.deepEqual(recovered.runHandoffs(id), [first.handoff]);
  assert.deepEqual(recovered.listHandoffs(otherNode), []);
  assert.deepEqual(recovered.handoff(nodeId, id, leaseToken, current, 'open', 'biometric'), { handoff: first.handoff, created: false });
  assert.equal(recovered.handoff(otherNode, id, leaseToken, current, 'observe', 'biometric'), null);
  assert.equal(recovered.handoff(nodeId, id, leaseToken, current, 'observe', 'permission'), null);
  assert.equal(recovered.handoff(nodeId, id, leaseToken, step.id, 'open'), null);
  assert.equal(recovered.replyToHandoff(first.handoff.requestId, { decision: 'recheck' }, 'admin')?.state, 'waiting');
  assert.equal(recovered.appendEvent(nodeId, id, leaseToken, { kind: 'step', message: '弹窗仍在', sequence: 2, stepId: current }), false);
  assert.equal(recovered.complete(nodeId, id, leaseToken, { verdict: 'passed', message: 'No proof' }), false);
  assert.equal(recovered.handoff(nodeId, id, leaseToken, current, 'observe', 'biometric')?.handoff.state, 'completed');
  assert.equal(recovered.replyToHandoffOutcome(first.handoff.requestId, { decision: 'blocked' }, 'feishu')?.accepted, false);
  assert.ok(recovered.appendEvent(nodeId, id, leaseToken, { kind: 'step', message: '已核对原步骤', sequence: 2, stepId: current }));
  assert.ok(recovered.handoff(nodeId, id, leaseToken, step.id, 'open')?.created);
  assert.equal(recovered.handoff(nodeId, id, leaseToken, step.id, 'observe')?.handoff.state, 'completed');
  assert.ok(recovered.complete(nodeId, id, leaseToken, { verdict: 'passed', message: '已核对' }));
});

test('clearing an unexpected authorization dialog alone cannot pass a one-step test', t => {
  const { store } = fixture(t);
  const id = 'assert-after-authorizing';
  store.enqueue(job('mic', [{ action: 'assertVisible', id, target }]));
  const claim = store.claim(nodeId, [hardwareHash], [], false, true)!;
  const run = claim.job.runId;
  const lease = claim.leaseToken;
  assert.ok(store.handoff(nodeId, run, lease, id, 'open', 'permission'));
  assert.equal(store.handoff(nodeId, run, lease, id, 'observe', 'permission')?.handoff.state, 'completed');
  const result = { verdict: 'passed' as const, message: '找到录制控件' };
  assert.equal(store.complete(nodeId, run, lease, result), false);
  assert.ok(store.appendEvent(nodeId, run, lease, { kind: 'step', message: '录制控件可见', sequence: 1, stepId: id }));
  assert.ok(store.complete(nodeId, run, lease, result));
});

test('a renewed online lease cannot extend the human deadline or accept late phone proof', (t) => {
  const { store, advance } = fixture(t);
  store.enqueue(job('online-deadline'));
  const { job: task, leaseToken } = store.claim(nodeId, [hardwareHash], [], false, true)!;
  const call = (mode: 'open' | 'observe' | 'expire') => store.handoff(nodeId, task.runId, leaseToken, step.id, mode)!.handoff;
  const opened = call('open');
  // The runner and phone stay connected across the deadline.
  for (let elapsed = 0; elapsed < step.waitMs - 50; elapsed += 50) {
    advance(50);
    store.heartbeat(nodeId, [device]);
    assert.ok(store.renew(nodeId, task.runId, leaseToken));
  }
  advance(49);
  assert.equal(call('open').state, 'waiting');
  advance(1);
  assert.equal(call('observe').state, 'expired');
  assert.equal(store.listHandoffs()[0]?.state, 'expired');
  assert.equal(store.replyToHandoff(opened.requestId, { decision: 'recheck' }, 'feishu')?.reply, undefined);
  assert.equal(call('expire').state, 'expired');
  assert.equal(store.getRun(task.runId)?.status, 'running');
});

test('consecutive prompts get separate request IDs with one deadline; earlier messages cannot close a new prompt', (t) => {
  const { store,advance } = fixture(t);
  const original=job('two-system-prompts',[{id:'profile',action:'assertVisible',target}]);
  store.enqueue(original);
  const lease=store.claim(nodeId,[hardwareHash])!;
  const first=store.handoff(nodeId,original.runId,lease.leaseToken,'profile','open','permission')!;
  advance(5);
  const connect=(mode:'open'|'observe',parent=first.handoff.requestId)=>store.handoff(nodeId,original.runId,lease.leaseToken,'profile',mode,'biometric',parent);
  assert.equal(connect('open','aaaa0000-0000-4000-8000-000000000000'),null);
  const second=connect('open')!;
  assert.equal(second.created,true);
  assert.notEqual(first.handoff.requestId,second.handoff.requestId);
  assert.equal(first.handoff.expiresAt,second.handoff.expiresAt);
  assert.equal(connect('open')!.created,false);
  assert.deepEqual(connect('open')!.handoff,second.handoff);
  assert.equal(store.replyToHandoffOutcome(first.handoff.requestId,{decision:'blocked'},'feishu')?.accepted,false);
  assert.equal(store.handoffObservationContext(first.handoff.requestId)?.active,false);
  assert.equal(connect('open')!.handoff.reply,undefined);
  assert.equal(store.appendEvent(nodeId,original.runId,lease.leaseToken,{sequence:1,kind:'step',stepId:'profile',message:'verified'}),false);
  assert.equal(connect('observe')!.handoff.state,'completed');
  assert.equal(store.runHandoffs(original.runId).length,2);
  assert.equal(store.replyToHandoffOutcome(second.handoff.requestId,{decision:'recheck'},'admin')?.accepted,false);
});

test('a new picker cannot swallow an operator block; committed permission evidence still wins', t => {
  for (const observed of [false, true]) {
    const { store, advance } = fixture(t);
    const task = job('switch-after-feedback', [{ id: 'import', action: 'assertVisible', target }]);
    store.enqueue(task);
    const { leaseToken } = store.claim(nodeId, [hardwareHash])!;
    const call = (mode: 'open' | 'observe', challenge: 'permission' | 'picker', previous?: string, proof?: {requestId: string; observedAt: number}) =>
      store.handoff(nodeId, task.runId, leaseToken, 'import', mode, challenge, previous, proof);
    const prior = call('open', 'permission')!.handoff;
    advance(10);
    const proof = { requestId: prior.requestId, observedAt: 1_010 };
    assert.equal(store.replyToHandoffOutcome(prior.requestId, { decision: 'blocked' }, 'admin')?.accepted, true);
    if (observed) assert.equal(call('observe', 'permission', undefined, proof)?.handoff.state, 'completed');
    advance(10);
    const next = call('open', 'picker', prior.requestId)!;
    assert.equal(next.created, observed);
    assert.equal(next.handoff.expiresAt, prior.expiresAt);
    assert.equal(store.getRun(task.runId)?.humanRequests, observed ? 2 : 1);
    const retry = call('open', 'picker', prior.requestId);
    assert.deepEqual(retry, { created: false, handoff: next.handoff });
    if (observed) {
      assert.equal(next.handoff.state, 'waiting');
      assert.notEqual(next.handoff.requestId, prior.requestId);
      assert.equal(call('observe', 'permission', undefined, proof)?.handoff.state, 'completed');
    } else {
      assert.equal(next.handoff.requestId, prior.requestId);
      assert.equal(next.handoff.state, 'blocked');
      assert.equal(next.handoff.reply?.decision, 'blocked');
      assert.equal(store.runHandoffs(task.runId).length, 1);
      assert.equal(store.complete(nodeId, task.runId, leaseToken, { verdict: 'blocked', stepId: 'import', message: '操作员无法处理' }), true);
    }
  }
});

test('upgrading the old step uniqueness preserves report links and linked operator observations', t => {
  const dir=mkdtempSync(join(tmpdir(),'hh-old-intervention-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'harness.sqlite');
  const data=fixture(t,path);
  const jobRun=job('migrated-prompts',[{id:'connect',action:'assertVisible',target}]);
  data.store.enqueue(jobRun);
  const lease=data.store.claim(nodeId,[hardwareHash])!;
  const first=data.store.handoff(nodeId,jobRun.runId,lease.leaseToken,'connect','open','permission')!.handoff;
  const turnId='00000001-1111-4000-8000-000000000001';
  assert.ok(data.store.saveHandoffObservation(first.requestId,0,turnId,'提示在手机上。','请核对按钮。'));
  // Recreate the previous release's unique constraint and its original link target.
  const db=new DatabaseSync(path,{enableForeignKeyConstraints:false});
  db.exec(`
    BEGIN IMMEDIATE;
    CREATE TEMP TABLE saved AS SELECT rowid AS seq,* FROM harness_handoffs;
    DROP TABLE harness_handoffs;
    CREATE TABLE harness_handoffs (
      request_id TEXT PRIMARY KEY NOT NULL, run_id TEXT NOT NULL REFERENCES harness_runs(run_id),
      case_id TEXT NOT NULL, step_id TEXT NOT NULL, hardware_hash TEXT NOT NULL REFERENCES harness_devices(hardware_hash),
      prompt TEXT NOT NULL, state TEXT NOT NULL, expires_at INTEGER NOT NULL, resolved_at INTEGER, reply_json TEXT,
      challenge TEXT, UNIQUE(run_id, step_id)
    );
    INSERT INTO harness_handoffs(rowid,request_id,run_id,case_id,step_id,hardware_hash,prompt,state,expires_at,resolved_at,reply_json,challenge)
    SELECT seq,request_id,run_id,case_id,step_id,hardware_hash,prompt,state,expires_at,resolved_at,reply_json,challenge FROM saved;
    COMMIT;
  `);
  db.close();
  const migrated=data.reopen();
  assert.deepEqual(migrated.runHandoffs(jobRun.runId),[first]);
  assert.equal(migrated.handoffObservationContext(first.requestId)?.observations[0]?.turnId,turnId);
  const replacement=migrated.handoff(nodeId,jobRun.runId,lease.leaseToken,'connect','open','biometric',first.requestId)!.handoff;
  assert.notEqual(first.requestId,replacement.requestId);
  const reopened=data.reopen();
  assert.equal(reopened.handoffObservationContext(first.requestId)?.observations[0]?.note,'提示在手机上。');
  assert.equal(reopened.handoffObservationContext(replacement.requestId)?.active,true);
  const verify=new DatabaseSync(path);
  assert.deepEqual(verify.prepare('PRAGMA foreign_key_check').all(),[]);
  verify.close();
});

test('a timely device receipt can arrive after expiry, with one immutable observed time and a live owner', t => {
  for (const deliveryDelay of [1_000, 4_000]) {
    let now = 10_000;
    const store = new HarnessStore(':memory:', { now: () => now, leaseMs: 30_000, heartbeatMs: 30_000 });
    t.after(() => store.close());
    store.heartbeat(nodeId, [device]);
    const runId = 'observed-' + deliveryDelay;
    store.enqueue(job(runId));
    const { leaseToken } = store.claim(nodeId, [hardwareHash], [], false, true)!;
    const send = (id: string, observedAt: number, lease = leaseToken) =>
      store.handoff(nodeId, runId, lease, step.id, 'observe', undefined, undefined, { requestId: id, observedAt });
    const { requestId } = store.handoff(nodeId, runId, leaseToken, step.id, 'open')!.handoff;
    const onPhone = now + 500;
    now += deliveryDelay;
    // Exercise expiry in its own transaction before the receipt arrives.
    const before = store.listHandoffs().find(h => h.requestId === requestId)!;
    assert.equal(before.state, deliveryDelay < step.waitMs ? 'waiting' : 'expired');
    assert.equal(send('00000000-0000-4000-8000-000000000001', onPhone), null);
    assert.equal(send(requestId, 9_999), null);
    assert.equal(send(requestId, 13_000), null);
    assert.equal(send(requestId, now + 1), null);
    assert.equal(send(requestId, onPhone, 'other-lease'), null);
    assert.equal(send(requestId, onPhone)?.handoff.state, 'completed');
    assert.equal(send(requestId, onPhone)?.handoff.state, 'completed');
    assert.equal(send(requestId, onPhone + 1), null);
    assert.equal(store.getRun(runId)?.humanRequests, 1);
    assert.equal(store.getRun(runId)?.humanWaitMs, 500);
    assert.ok(store.complete(nodeId, runId, leaseToken, { verdict: 'passed', message: '已核实' }));
    assert.equal(send(requestId, onPhone), null);
  }
});

test('an expired operator receipt resumes after lease expiry only on the still-reserved phone', t => {
  for (const released of [false,true]) {
    const {store,advance} = fixture(t);
    const runId = 'timely-offline';
    store.enqueue(job(runId, [step, { id:'after',action:'assertVisible',target }]));
    const {leaseToken} = store.claim(nodeId,[hardwareHash],[],false,true)!;
    const opened = store.handoff(nodeId,runId,leaseToken,step.id,'open')!.handoff;
    const observation = { requestId:opened.requestId, observedAt:opened.expiresAt-10 };
    advance(3100);  // both the 100 ms lease and the 3 s operator deadline expired
    assert.equal(store.getRun(runId)?.status,'interrupted');
    assert.equal(store.runHandoffs(runId)[0].state,'expired');
    const request = { nodeId,protocolVersion,runId,leaseToken,hardwareHash,checkpoint:0,stepId:step.id,
      resumeId:'2c333333-bbbb-4111-8123-123456789abc', handoffObservation:observation };
    if (released) assert.equal(store.resolveRunReview(runId), true);
    store.heartbeat(nodeId,[{...device, connectionId:'usb-new'}]);
    assert.equal(store.resumeCheckpoint({...request,handoffObservation:undefined}),null);
    assert.equal(store.resumeCheckpoint({...request,nodeId:otherNode}),null);
    assert.equal(store.resumeCheckpoint({...request,handoffObservation:{...observation,observedAt:opened.expiresAt}}),null);
    if (released) {
      store.heartbeat(nodeId,[{...device,connectionId:'usb-new',readiness:'unverified'}]);
      store.heartbeat(nodeId,[{...device,connectionId:'usb-new'}]);
      store.enqueue(job('new-owner', [{id:'read',action:'assertVisible',target}]));
      assert.equal(store.claim(nodeId,[hardwareHash])?.job.runId,'new-owner');
      assert.equal(store.resumeCheckpoint(request),null);
      continue;
    }
    const grant=store.resumeCheckpoint(request);
    assert.ok(grant && typeof grant==='object');
    assert.notEqual(grant.leaseToken,leaseToken);
    assert.equal(grant.connectionId,'usb-new');
    assert.deepEqual(store.resumeCheckpoint(request),grant);
    assert.equal(store.handoff(nodeId,runId,leaseToken,step.id,'observe',undefined,undefined,observation),null);
    assert.equal(store.handoff(nodeId,runId,grant.leaseToken,step.id,'observe',undefined,undefined,observation)?.handoff.state,'completed');
    store.appendEvent(nodeId,runId,grant.leaseToken,{kind:'step',stepId:step.id,sequence:1,message:'on-time proof'});
    store.appendEvent(nodeId,runId,grant.leaseToken,{kind:'step',stepId:'after',sequence:2,message:'next step'});
    assert.equal(store.complete(nodeId,runId,grant.leaseToken,{verdict:'passed',message:'complete'}),true);
    assert.equal(store.getRun(runId)?.humanWaitMs,2990);
  }
});

test('a visual-result confirmation is explicit, exclusive to its active step and safe to retry', t => {
  const { store } = fixture(t);
  const id = 'review-focus';
  const confirmation = '点击正文区域，看到光标在正文中';
  const tap = { id, action: 'tap', target, after: { ...target, value: 'focused-content' }, manualVerification: confirmation };
  assert.throws(() => job('no-postcondition', [{ ...tap, after: undefined }]));
  assert.throws(() => job('system-choice', [{ ...tap, permission: { kind: 'camera', choice: 'allow' } }]));
  store.enqueue(job('manual-proof', [tap, step]));
  assert.equal(store.claim(nodeId, [hardwareHash], [], false, true), null);
  const claim = store.claim(nodeId, [hardwareHash], [], false, true, undefined, false, false, false, undefined, false, true)!;
  assert.ok(claim);
  const call = (mode: 'open' | 'observe' | 'expire', stepId = id) =>
    store.handoff(nodeId, claim.job.runId, claim.leaseToken, stepId, mode, 'manual-verification');
  assert.equal(call('open', step.id), null);
  const open = call('open')!;
  assert.equal(open.handoff.state, 'waiting');
  assert.ok(open.handoff.prompt.includes(confirmation));
  assert.ok(open.handoff.prompt.includes('确认并继续'));
  assert.equal(call('observe'), null);
  assert.equal(store.replyToHandoffOutcome(open.handoff.requestId, { decision: 'recheck' }, 'admin')?.accepted, false);
  assert.equal(store.replyToHandoffOutcome(open.handoff.requestId, { decision: 'confirmed' }, 'admin')?.accepted, true);
  assert.equal(store.replyToHandoffOutcome(open.handoff.requestId, { decision: 'confirmed' }, 'admin')?.accepted, false);
  const completed = call('observe')!;
  assert.equal(completed.handoff.state, 'completed');
  assert.deepEqual(call('open'), completed);
  assert.equal(store.appendEvent(nodeId, claim.job.runId, claim.leaseToken,
    { kind: 'step', stepId: id, sequence: 1, message: '已由人工核对', completionSource: 'operator-confirmed' }), true);
  const ordinary = store.handoff(nodeId, claim.job.runId, claim.leaseToken, step.id, 'open')!;
  assert.equal(store.replyToHandoffOutcome(ordinary.handoff.requestId, { decision: 'confirmed' }, 'admin')?.accepted, false);
});

test('picker cancellation updates the existing waiting request and preserves the original expiry', t => {
  const {store} = fixture(t);
  const runId = 'picker-cancel';
  const tap = {id:'choose', action:'tap', target, after:{using:'id',value:'imported'}, picker:{kind:'file',label:'sample.txt'}};
  store.enqueue(job(runId, [tap]));
  const claim = store.claim(nodeId,[hardwareHash],[],false,true,undefined,false,false,false,undefined,true)!;
  const open = () => store.handoff(nodeId,runId,claim.leaseToken,'choose','open','picker')!.handoff;
  const first = open();
  const signal = {kind:'recovery' as const,stepId:'choose',sequence:1,message:'应用已提示选择已取消，请重新打开选择器，完成原来的选择。'};
  assert(store.appendEvent(nodeId,runId,claim.leaseToken,signal));
  assert(store.appendEvent(nodeId,runId,claim.leaseToken,signal));
  const waiting = open();
  assert.equal(waiting.requestId,first.requestId);
  assert.equal(waiting.expiresAt,first.expiresAt);
  assert.match(waiting.prompt,/选择已取消.*重新打开.*sample\.txt/);
  assert.equal(store.listHandoffs().length,1);
  assert(store.appendEvent(nodeId,runId,claim.leaseToken,{...signal,sequence:2,message:'已重新看到系统选择器，继续等待原来要求的项目。'}));
  assert.match(open().prompt,/^选择器已打开。.*sample\.txt/);
});

test('an opened handoff or an operator recheck only proves the final state', t => {
  for (const scenario of [
    { verifyAction: true, waited: false, verdict: 'inconclusive' },
    { verifyAction: true, waited: true, verdict: 'inconclusive' },
    { verifyAction: false, waited: false, verdict: 'passed' },
    { verifyAction: false, waited: true, verdict: 'passed' },
  ]) {
    const { store } = fixture(t);
    const task = job('action-proof', [
      { ...step, ...(scenario.verifyAction && { verifyAction: true }) },
      { id: 'details', action: 'assertVisible', target: { using: 'id', value: 'details' } },
    ]);
    store.enqueue(task);
    const { leaseToken } = store.claim(nodeId, [hardwareHash], [], false, true)!;
    const handoff = (mode: 'open' | 'observe') => store.handoff(nodeId, task.runId, leaseToken, step.id, mode);
    if (scenario.waited) {
      const request = handoff('open')!.handoff;
      assert.ok(store.requestHandoffRecheck(request.requestId, 'recheck')?.accepted);
    }
    assert.equal(handoff('observe')?.handoff.state, 'completed');
    for (const [index, item] of task.steps.entries()) {
      // Legacy runners sent a plain step receipt after the overlay disappeared.
      assert.ok(store.appendEvent(nodeId, task.runId, leaseToken, { kind: 'step', sequence: index + 1, stepId: item.id, message: '已核对页面' }));
    }
    const result = { verdict: 'passed' as const, message: 'All steps completed.' };
    assert.ok(store.complete(nodeId, task.runId, leaseToken, result));
    assert.ok(store.complete(nodeId, task.runId, leaseToken, result));
    const run = store.getRun(task.runId)!;
    assert.equal(run.result?.verdict, scenario.verdict);
    assert.equal(run.humanRequests ?? 0, Number(scenario.waited));
    if (scenario.verdict === 'inconclusive') assert.equal(run.result?.stepId, step.id);
  }
});

test('a signed start and end observation belongs to the same opened action checkpoint', t => {
  for (const opened of [true, false]) {
    const { store } = fixture(t);
    const status = { using: 'id', value: 'pair-state' };
    const task = job('pairing', [
      { id: 'start', action: 'assertText', target: status, expectedText: '未配对' },
      { ...step, target: status, expectedText: '已连接', verifyAction: true },
      { id: 'model', action: 'assertText', target, expectedText: 'HH-03' },
    ]);
    store.enqueue(task);
    const { leaseToken } = store.claim(nodeId, [hardwareHash], [], false, true)!;
    const receipts: JobEvent[] = [];
    const append = (event: JobEvent) => {
      const accepted = store.appendEvent(nodeId, task.runId, leaseToken, jobEventSchema.parse(event));
      if (accepted) receipts.push(event);
      return accepted;
    };
    const transition = { kind: 'step', sequence: 2, stepId: step.id, completionSource: 'observed-transition', message: '已核实状态变化' } as const;
    assert.ok(append({ kind: 'step', sequence: 1, stepId: 'start', message: '未配对' }));
    if (opened) assert.ok(store.handoff(nodeId, task.runId, leaseToken, step.id, 'open'));
    assert.equal(append(transition), false);
    assert.ok(store.handoff(nodeId, task.runId, leaseToken, step.id, 'observe'));
    // The terminal result can reach the cloud before buffered step events.
    const result = { verdict: 'passed' as const, message: '用例结束' };
    assert.ok(store.complete(nodeId, task.runId, leaseToken, result));
    assert.equal(store.getRun(task.runId)?.result?.verdict, 'inconclusive');
    assert.equal(append(transition), opened);
    if (!opened) {
      const state = { ...transition, completionSource: undefined, message: '只核实了当前状态' };
      assert.ok(append(state));
      assert.equal(append(transition), false); // Conflicting message is never a retry.
    }
    assert.ok(append({ kind: 'step', sequence: 3, stepId: 'model', message: '已核实指定型号' }));
    assert.ok(store.complete(nodeId, task.runId, leaseToken, result));
    const run = store.getRun(task.runId)!;
    assert.equal(run.result?.verdict, opened ? 'passed' : 'inconclusive');
    const report = caseReportEvidence({ case: batchCaseSchema.parse({ caseId: task.caseId, steps: task.steps }), run, recoveryEvents: receipts });
    assert.match(report.receipts[2].find(item => item.label === '本次操作')!.value, opened ? /已核实用例约定的起点/ : /操作经过未能核实/);
    assert.ok(!report.fields.some(field => field.value.includes('未记录执行')));
    if (!opened) assert.ok(report.receipts[3].some(field => field.value.includes('HH-03')));
  }
});

test('a cross-page transition requires the executed origin and an observed, opened handoff on this run', t => {
  const marker = (label: string, unique = false) => {
    const raw = `//*[@text='${label}' or @content-desc='${label}']`;
    return { using: 'xpath', value: unique ? `${raw}[count(${raw})=1]` : raw };
  };
  for (const scenario of ['observed', 'same-marker', 'no-open', 'attested', 'skipped-origin', 'state-only'] as const) {
    const { store } = fixture(t);
    const start = { id: 'start', action: 'assertVisible', target: marker('领取页面') };
    const end = { ...step, target: marker(scenario === 'same-marker' ? '领取页面' : '领取成功', true), verifyAction: true };
    const branches = scenario === 'skipped-origin' ? [
      { id: 'fork', action: 'branch', target: marker('第一条路径'), alternative: marker('第二条路径'), firstSteps: 1, secondSteps: 1 },
      { id: 'selected', action: 'assertVisible', target: marker('第一条路径') },
    ] : [];
    const task = job(scenario, [...branches, start, end]);
    store.enqueue(task);
    const { leaseToken } = store.claim(nodeId, [hardwareHash], [], false, true, undefined, false, false, false, undefined, false, false, true, true, true)!;
    const append = (event: JobEvent) => store.appendEvent(nodeId, task.runId, leaseToken, event);
    if (scenario === 'skipped-origin') {
      // A valid skipped assertion has a receipt but does not attest the starting screen.
      assert.ok(append({ kind: 'step', sequence: 1, stepId: 'fork', message: '选择路径', branchPath: 'first' }));
      assert.ok(append({ kind: 'step', sequence: 2, stepId: 'selected', message: '第一条路径' }));
      assert.ok(append({ kind: 'step', sequence: 3, stepId: start.id, message: '本次未走', completionSource: 'branch-not-taken' }));
    } else {
      assert.ok(append({ kind: 'step', sequence: 1, stepId: start.id, message: '已核实起点' }));
    }
    if (scenario !== 'no-open') {
      const req = store.handoff(nodeId, task.runId, leaseToken, end.id, 'open', undefined, undefined, undefined, true)!.handoff;
      if (scenario === 'attested') assert.ok(store.replyToHandoffOutcome(req.requestId, { decision: 'attested' }, 'admin')?.accepted);
    }
    assert.equal(store.handoff(nodeId, task.runId, leaseToken, end.id, 'observe')?.handoff.state, 'completed');
    const state = { kind: 'step', sequence: task.steps.length, stepId: end.id, message: '核实完成页' } as const;
    const transition = { ...state, completionSource: 'observed-transition' } as const;
    if (scenario !== 'state-only') assert.equal(append(transition), scenario === 'observed', scenario);
    if (scenario !== 'observed') assert.ok(append(state));
    assert.ok(store.complete(nodeId, task.runId, leaseToken, { verdict: 'passed', message: '完成' }));
    const run = store.getRun(task.runId)!;
    assert.equal(run.result?.verdict, scenario === 'observed' ? 'passed' : 'inconclusive', scenario);
    if (scenario === 'observed') {
      const report = caseReportEvidence({ case: batchCaseSchema.parse({ caseId: task.caseId, steps: task.steps }), run,
        recoveryEvents: [transition] });
      assert.ok(report.receipts[2].some(field => field.value.includes('领取页面') && field.value.includes('领取成功')));
    }
  }
});

test('a visual pairing request uses the approved device and expectation and only opens once', t => {
  const directory = mkdtempSync(join(tmpdir(), 'huahuo-pairing-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'cloud.sqlite');
  const { store } = fixture(t, path);
  const memory = new HarnessCaseMemory(path, () => 1000);
  t.after(() => memory.close());
  const task = { ...job('pair-key', [{ id: 'device-model', action: 'assertText', target, expectedText: 'H3' }]),
    businessContext: { goal: '检查 03 号硬件配对后的型号', passCondition: '型号显示 H3', rules: [] } };
  store.enqueue(task);
  const { leaseToken } = store.claim(nodeId, [hardwareHash], [], false, true)!;
  const stepId = task.steps[0].id;
  const open = () => store.handoff(nodeId, task.runId, leaseToken, stepId, 'open', 'pairing-button');
  assert.equal(open(), null);
  const turn = memory.reserveVisualTurn(task, stepId, 1, undefined, null, 'missing-target', 'a'.repeat(64));
  assert.ok(turn.state === 'reserved');
  assert.ok(memory.finishVisualTurn(task, stepId, 1, { decision: 'report', disposition: 'pairing-button' }, turn.token));
  const first = open()!;
  assert.ok(first.created);
  assert.equal(first.handoff.deviceId, hardwareHash);
  assert.match(first.handoff.prompt, /03 号硬件.*按一次.*配对键.*核对.*H3/);
  assert.deepEqual(open(), { ...first, created: false });
  assert.equal(store.getRun(task.runId)?.humanRequests, 1);
});

test('operator can resolve only the current capable handoff; late phone proof cannot overwrite that choice', t => {
  for (const decision of ['attested','skipped','stopped'] as const) {
    const {store} = fixture(t);
    const task = job('decision-' + decision);
    store.enqueue(task);
    const claim = store.claim(nodeId,[hardwareHash],[],false,true)!;
    const open = (supported:boolean) => store.handoff(nodeId,task.runId,claim.leaseToken,step.id,'open',undefined,undefined,undefined,supported)!.handoff;
    const id = open(false).requestId;
    assert.equal(store.replyToHandoffOutcome(id,{decision},'admin')?.accepted,false);
    open(true);
    assert.equal(store.listHandoffs()[0].operatorControls,true);
    assert.equal(store.replyToHandoffOutcome(id,{decision},'feishu')?.accepted,false);
    assert.equal(store.replyToHandoffOutcome(id,{decision},'admin')?.accepted,true);
    assert.equal(store.replyToHandoffOutcome(id,{decision:'skipped'},'admin')?.accepted,false);
    const phone = store.handoff(nodeId,task.runId,claim.leaseToken,step.id,'observe',undefined,undefined,{requestId:id,observedAt:1000},true)!.handoff;
    assert.equal(phone.reply?.decision,decision);
    assert.equal(phone.state,decision === 'stopped' ? 'blocked' : 'completed');
    if (decision === 'stopped') {
      const late = {verdict:'failed' as const,stepId:step.id,message:'Late page mismatch'};
      assert.equal(store.complete(nodeId,task.runId,claim.leaseToken,late),true);
      assert.equal(store.getRun(task.runId)?.result?.message,'测试员已终止本条用例。');
      continue;
    }
    const receipt = {sequence:1,kind:'step' as const,stepId:step.id,message:'人工决定',
      completionSource:decision === 'skipped' ? 'operator-skipped' as const : 'operator-confirmed' as const};
    assert.equal(store.appendEvent(nodeId,task.runId,claim.leaseToken,receipt),true);
    assert.equal(store.complete(nodeId,task.runId,claim.leaseToken,{verdict:'passed',message:'Done'}),true);
    assert.equal(store.getRun(task.runId)?.result?.verdict,decision === 'skipped' ? 'inconclusive' : 'passed');
  }
});

test('a skipped step preserves the diagnostic from an unresolved later step', t => {
  const {store} = fixture(t);
  const task = job('after-skip', [step,{id:'next',action:'assertVisible',target}]);
  store.enqueue(task);
  const claim = store.claim(nodeId,[hardwareHash],[],false,true)!;
  const request = store.handoff(nodeId,task.runId,claim.leaseToken,step.id,'open',undefined,undefined,undefined,true)!.handoff;
  assert.equal(store.replyToHandoffOutcome(request.requestId,{decision:'skipped'},'admin')?.accepted,true);
  const result = {verdict:'inconclusive' as const,stepId:'next',message:'下一步页面未读到。'};
  assert.equal(store.complete(nodeId,task.runId,claim.leaseToken,result),true);
  assert.deepEqual(store.getRun(task.runId)?.result,result);
});

test('a reviewed assertion keeps the observed evidence and lets the operator continue, skip or stop', t => {
  const directory = mkdtempSync(join(tmpdir(), 'harness-assertion-review-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const decision of ['recheck', 'skipped', 'stopped'] as const) {
    const path = join(directory, decision + '.sqlite');
    const {store, advance} = fixture(t, path);
    const memory = new HarnessCaseMemory(path, () => 1_000);
    t.after(() => memory.close());
    const task = job('assertion-' + decision, [{id:'read',action:'assertVisible',target}]);
    store.enqueue(task);
    const claim = store.claim(nodeId, [hardwareHash], [], false, true)!;
    const kind = 'assertion-review';
    const open = () => store.handoff(nodeId, task.runId, claim.leaseToken, 'read', 'open', kind, undefined, undefined, true);
    assert.equal(open(), null);
    const turn = memory.reserveVisualTurn(task, 'read', 1, undefined, null, 'missing-target', 'b'.repeat(64));
    assert.ok(turn.state === 'reserved');
    const screenshot = 'iVBORw0KGgo=';
    const reason = '当前显示列表，未见预期的首页。';
    assert.ok(memory.finishVisualTurn(task, 'read', 1, {decision:'report',disposition:kind}, turn.token, {reason,screenshot}));

    const opened = open()!;
    assert.ok(opened?.created);
    const id = opened.handoff.requestId;
    assert.equal(open()!.handoff.requestId, id);
    assert.equal(store.getRun(task.runId)?.humanRequests, 1);
    // A quiet operator and a dropped lease keep the same pending request.
    advance(150);
    assert.equal(store.getRun(task.runId)?.status, 'running');
    assert.ok(store.reconnect(nodeId, task.runId, claim.leaseToken, hardwareHash));
    assert.equal(open()!.handoff.expiresAt, opened.handoff.expiresAt);
    const shown = handoffStateSchema.parse(store.listHandoffs()[0]);
    assert.equal(shown.operatorControls, true);
    assert.equal(shown.hasReviewScreenshot, true);
    assert.match(shown.prompt, /Home.*当前显示列表/);
    assert.equal(store.handoffReviewScreenshot(id), screenshot);
    assert.equal(store.replyToHandoffOutcome(id, {decision:'attested'}, 'admin')?.accepted, false);
    assert.equal(store.replyToHandoffOutcome(id, {decision:'skipped'}, 'feishu')?.accepted, false);
    const receipt = { kind:'step',sequence:1,stepId:'read',message:'记录本步结果。' } as const;
    assert.equal(store.appendEvent(nodeId, task.runId, claim.leaseToken, {...receipt,completionSource:'operator-skipped'}), false);
    const observed = () => store.handoff(nodeId, task.runId, claim.leaseToken, 'read', 'observe', kind,
      undefined, {requestId:id,observedAt:1_000}, true);
    if (decision === 'recheck') {
      const recheck = store.requestHandoffRecheck(id, 'again')?.handoff;
      assert.equal(recheck?.recheckRevision, 1);
      assert.equal(recheck?.operatorControls, true);
      assert.equal(recheck?.hasReviewScreenshot, true);
      assert.equal(open()!.handoff.state, 'waiting');
      assert.equal(observed()?.handoff.state, 'completed');
      assert.equal(store.appendEvent(nodeId, task.runId, claim.leaseToken, receipt), true);
    } else {
      const decisionState = store.replyToHandoffOutcome(id, {decision}, 'admin');
      assert.equal(decisionState?.accepted, true);
      assert.equal(decisionState?.handoff.hasReviewScreenshot, true);
      assert.equal(observed()?.handoff.reply?.decision, decision);
      if (decision === 'skipped') {
        assert.equal(store.appendEvent(nodeId, task.runId, claim.leaseToken, {...receipt,completionSource:'operator-skipped'}), true);
      }
    }
    const result = decision === 'stopped' ? {verdict:'failed',message:'Late assertion'} as const : {verdict:'passed',message:'Done'} as const;
    assert.equal(store.complete(nodeId, task.runId, claim.leaseToken, result), true);
    assert.equal(store.getRun(task.runId)?.result?.verdict, decision === 'recheck' ? 'passed' : 'inconclusive');
    assert.equal(store.handoffReviewScreenshot(id), screenshot);
  }
});
