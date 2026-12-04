import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Agent } from '@mastra/core/agent';
import { createHonoServer } from '@mastra/deployer/server';
import { mastra } from '../src/mastra/index.js';
import { allowsLiveNavigation, apiPrefix, assignmentSchema, batchCaseSchema, jobSchema, recoveryPolicySchema, visualRequestSchema } from '../src/shared/protocol.js';
import { constrainVisualDecision } from '../src/cloud/vision.js';

test('live observations preserve the route count and reject private or actionable labels', () => {
  const request = { protocolVersion: 1, nodeId: 'mac', runId: 'run', leaseToken: randomUUID(),
    stepId: 'read', kind: 'missing-target', round: 1, screenshot: 'iVBORw0KGgo=' };
  const parse = (navigationLabels: string[]) => visualRequestSchema.safeParse({ ...request, navigationLabels }).success;
  assert.ok(parse(['返回', '设备列表', '我的', 'Profile']));
  const keys = Array.from({length: 9}, (_, i) => 'tab:' + String(i).padStart(24, '0'));
  assert.ok(parse(['首页', '我的', '发现', '设置', '概览', '分类', ...keys.slice(0, 8)]));
  assert.equal(parse(keys), false);
  for (const labels of [['我的', '我的'], ['允许'], ['发送验证码'], ['张三'], ['123456'],
    ['首页', '我的', '发现', '设置', '概览', '分类', '帮助', 'Home', 'Profile', 'Explore', 'Discover', 'Settings', 'Overview']]) {
    assert.equal(parse(labels), false);
  }
  assert.equal(recoveryPolicySchema.parse({}).discoverNavigation, undefined);
  assert.equal(recoveryPolicySchema.safeParse({ discoverNavigation: 'true' }).success, false);
  for (const extra of [{ alertText: '请允许相机权限', navigationLabels: ['我的'] }, { navigationLabels: ['设备列表'] }]) {
    const input = visualRequestSchema.parse({ ...request, ...extra });
    const targetText = extra.navigationLabels[0];
    assert.equal(constrainVisualDecision(input, { decision: 'navigate', targetText, reason: '恢复' }, [], false, true).decision, 'report');
  }
});

test('visible captions bind to this read-only frame without sending arbitrary labels in the request', () => {
  const offer = (caption: string) => 'tab:' + createHash('sha256').update(['run', 'read', caption].join('\0')).digest('hex').slice(0, 24);
  assert.equal(offer('Q&A'), 'tab:e02d999ed8231a33708cf000');
  for (const label of ['Q&A', 'For You 2', '最近(7)', '公告栏', '社区精选']) {
    const choice = offer(label);
    const input = visualRequestSchema.parse({ protocolVersion: 1, nodeId: 'mac', runId: 'run', leaseToken: randomUUID(), stepId: 'read',
      kind: 'missing-target', round: 1, screenshot: 'iVBORw0KGgo=', navigationLabels: [choice] });
    const decision = (targetText: string, allow = true) => constrainVisualDecision(input, {decision: 'navigate', targetText, reason: '转场'}, [], false, allow);
    assert.equal(decision(label).targetText, choice);
    assert.equal(decision(label, false).decision, 'report');
    assert.equal(decision('同名但未出现').decision, 'report');
    assert.equal(constrainVisualDecision({...input, stepId: 'elsewhere'}, {decision: 'navigate', targetText: label, reason: '转场'}, [], false, true).decision, 'report');
  }
  for (const label of ['确认支付', '验证码 6789', '123456', "x' or 'x"]) {
    const input = visualRequestSchema.parse({ protocolVersion: 1, nodeId: 'mac', runId: 'run', leaseToken: randomUUID(), stepId: 'read',
      kind: 'missing-target', round: 1, screenshot: 'iVBORw0KGgo=', navigationLabels: [offer(label)] });
    assert.equal(constrainVisualDecision(input, {decision: 'navigate', targetText: label, reason: '测试'}, [], false, true).decision, 'report');
  }
});

test('only unique signed read-only destinations can be named in the navigation policy', () => {
  const target = { using: 'id', value: 'fixture' };
  const steps = [{ id: 'write', action: 'tap', target }, { id: 'read', action: 'wait', target }];
  const sample = { caseId: 'case', steps, runId: 'run', appId: 'com.example.test', platform: 'ios', policyVersion: '1', caseVersion: '1' };
  for (const [recovery, valid] of [
    [{ discoverNavigation: true, navigationStepIds: ['read'] }, true],
    [{ navigationStepIds: ['read'] }, false], [{ discoverNavigation: true, navigationStepIds: [] }, false],
    [{ discoverNavigation: true, navigationStepIds: ['missing'] }, false], [{ discoverNavigation: true, navigationStepIds: ['write'] }, false],
    [{ discoverNavigation: true, navigationStepIds: ['read', 'read'] }, false],
  ] as const) {
    assert.equal(batchCaseSchema.safeParse({ caseId: sample.caseId, steps, recovery }).success, valid);
    assert.equal(jobSchema.safeParse({ ...sample, recovery }).success, valid);
  }
  const named = batchCaseSchema.parse({ caseId: 'case', steps: [{ id: 'first', action: 'wait', target }, ...steps],
    recovery: { discoverNavigation: true, navigationStepIds: ['read'] } });
  assert.deepEqual(named.steps.map(step => allowsLiveNavigation(named, step)), [false, false, true]);
});

test('opt-in tab navigation needs a capable Runner, an eligible step and the same live frame', async t => {
  const root = mkdtempSync(join(tmpdir(), 'harness-live-tabs-'));
  const operator = 'o'.repeat(32), runner = 'r'.repeat(32), nodeId = 'fixture-mac';
  const env = { HARNESS_PROJECT_ROOT: root, HARNESS_DB_PATH: join(root, 'cloud.sqlite'), HARNESS_REPORT_DIR: join(root, 'reports'),
    HARNESS_OPERATOR_TOKEN: operator, HARNESS_NODE_ID: nodeId, HARNESS_RUNNER_TOKEN: runner, HARNESS_RUNNER_NODES: '',
    HARNESS_VISION_MODEL: 'openai/test-model', HARNESS_VISION_RECOVERY: '1', OPENAI_API_KEY: 'fixture-key' };
  const previous = new Map(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of previous) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    rmSync(root, { recursive: true, force: true });
  });
  const app = await createHonoServer(mastra, { tools: {}, browserStream: false });
  let label = '我的';
  const model = t.mock.method(Agent.prototype, 'generate', async () => ({ object: { decision: 'navigate', reason: '打开当前可见的页签后核对原断言。', label } }));
  const post = (path: string, data: object, capable = false) => {
    const fromRunner = path.startsWith('/runner/');
    return app.request('http://localhost' + apiPrefix + path, { method: 'POST', headers: {
      'content-type': 'application/json', authorization: 'Bearer ' + (fromRunner ? runner : operator),
      ...(capable ? { 'X-Harness-Live-Navigation': '1', 'X-Harness-Branches': '1' } : {}),
    }, body: JSON.stringify(fromRunner ? { nodeId, protocolVersion: 1, ...data } : data) });
  };
  const device = 'a'.repeat(64), connectionId = 'fixture-iphone';
  assert.equal((await post('/runner/heartbeat', { devices: [{ id: device, hardwareHash: device, connectionId,
    platform: 'ios', model: 'iPhone', connection: 'connected', readiness: 'ready' }] })).status, 200);
  const target = { using: 'id', value: 'fixture' };
  const steps = ['historyPage', 'historyList', 'write', 'result'].map(id => ({
    id, action: id === 'write' ? 'tap' : 'assertVisible', target: { ...target, value: id },
  }));
  async function enqueue(id: string, enabled: boolean, caseSteps: object[] = steps, navigationStepIds?: string[]) {
    const response = await post('/batches', { batchId: id, title: '动态页签', deviceId: device, platform: 'ios', appId: 'com.example.test',
      cases: [{ caseId: id, steps: caseSteps, recovery: enabled ? { discoverNavigation: true, navigationStepIds } : {} }] });
    assert.equal(response.status, 202);
  }
  await enqueue('opt-in', true);
  const intent = { hardwareHashes: [device], claimRequests: { [device]: randomUUID() } };
  const claim = async (payload: object, capable = false) => (await (await post('/runner/claim', payload, capable)).json()).assignment;
  assert.equal(await claim(intent), null);
  const offer = assignmentSchema.parse(await claim(intent, true));
  assert.equal(await claim(intent), null);
  assert.deepEqual((await claim(intent, true)).job, offer.job);
  const ticket = { hardwareHash: device, connectionId, runId: offer.job.runId, leaseToken: offer.leaseToken };
  assert.equal((await post('/runner/accept-claim', ticket)).status, 409);
  const grant = await post('/runner/accept-claim', ticket, true);
  assert.equal(grant.status, 200);
  const lease = { runId: ticket.runId, leaseToken: (await grant.json()).leaseToken };
  const frame = { ...lease, kind: 'missing-target', round: 1, screenshot: 'iVBORw0KGgo=', navigationLabels: ['我的'] };
  const assess = async (stepId: string, extra = {}) => {
    const res = await post('/runner/vision', { ...frame, stepId, ...extra });
    assert.equal(res.status, 200);
    return (await res.json()).assessment;
  };
  const event = async (token: typeof lease, sequence: number, stepId: string, more = {}) => {
    const res = await post('/runner/events', { ...token, event: { sequence, kind: 'step', stepId, message: '核对现场', ...more } });
    assert.equal(res.status, 200);
  };
  assert.equal((await post('/runner/vision', { ...frame, stepId: 'result' })).status, 409);
  assert.equal((await assess('historyPage')).targetText, '我的');
  label = '社区精选';
  const choice = 'tab:' + createHash('sha256').update([lease.runId, 'historyPage', label].join('\0')).digest('hex').slice(0, 24);
  const nextFrame = { round: 2, previousOutcome: 'screen-changed', navigationLabels: [choice] };
  assert.equal((await assess('historyPage', nextFrame)).targetText, choice);
  const calls = model.mock.callCount();
  assert.equal((await assess('historyPage', { ...nextFrame, resume: true })).targetText, choice);
  assert.equal(model.mock.callCount(), calls);
  assert.equal((await post('/runner/vision', { ...frame, ...nextFrame, stepId: 'historyPage', resume: true, navigationLabels: [] })).status, 409);
  async function reportUnverifiedNavigation(token: typeof lease) {
    const stepId = 'historyPage';
    await event(token, 1, stepId, { kind: 'recovery', message: '已记录导航意图，已定位到第 2 轮现场核实的唯一页签。' });
    assert.equal((await post('/runner/result', { ...token, result: { verdict: 'needs-review', stepId,
      message: '中断前已记录导航操作，未能核实原步骤的目标，请人工确认。' } })).status, 200);
    const summary = await app.request('http://localhost' + apiPrefix + '/runs/' + token.runId,
      { headers: { authorization: 'Bearer ' + operator } });
    return (await summary.json()).run.result;
  }
  assert.equal((await reportUnverifiedNavigation(lease)).verdict, 'inconclusive');

  await enqueue('ordered-case', true);
  const ordered = assignmentSchema.parse(await claim({ hardwareHashes: [device] }, true));
  const orderedLease = { runId: ordered.job.runId, leaseToken: ordered.leaseToken };
  label = '我的';
  assert.equal((await assess('historyPage', { ...orderedLease, navigationLabels: [] })).decision, 'report');
  await event(orderedLease, 1, 'historyPage');
  label = '我的';
  assert.equal((await assess('historyList', orderedLease)).decision, 'report', 'a list must be checked on the page just reached');
  await event(orderedLease, 2, 'historyList');
  assert.equal((await assess('write', orderedLease)).decision, 'report');
  await event(orderedLease, 3, 'write');
  assert.equal((await assess('result', orderedLease)).decision, 'report', 'the outcome of the approved tap cannot be reached via another tab');
  assert.equal((await post('/runner/result', { ...orderedLease, result: { verdict: 'failed', message: 'fixture' } })).status, 200);
  const fork = { id: 'fork', action: 'branch', target, alternative: { using: 'id', value: 'second' }, firstSteps: 1, secondSteps: 1 };
  await enqueue('opt-branch', true, [fork, steps[0], steps[1], steps[3]], ['historyPage', 'historyList']);
  const branch = assignmentSchema.parse(await claim({ hardwareHashes: [device] }, true));
  const branchLease = { runId: branch.job.runId, leaseToken: branch.leaseToken };
  await event(branchLease, 1, 'fork', { branchPath: 'second' });
  assert.equal((await post('/runner/vision', { ...frame, ...branchLease, stepId: 'historyPage' })).status, 409);
  await event(branchLease, 2, 'historyPage', { completionSource: 'branch-not-taken' });
  assert.equal((await assess('historyList', branchLease)).targetText, '我的');
  assert.equal((await post('/runner/result', { ...branchLease, result: { verdict: 'failed', message: 'fixture' } })).status, 200);
  await enqueue('no-opt-in', false);
  const old = assignmentSchema.parse(await claim({ hardwareHashes: [device] }));
  label = '设置';
  assert.equal((await assess('historyPage', { runId: old.job.runId, leaseToken: old.leaseToken, navigationLabels: [label] })).decision, 'report');
  assert.equal((await reportUnverifiedNavigation({ runId: old.job.runId, leaseToken: old.leaseToken })).verdict, 'needs-review');
});
