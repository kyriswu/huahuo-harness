import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createHonoServer } from '@mastra/deployer/server';
import { mastra } from '../src/mastra/index.js';
import { getCaseAgentMemory } from '../src/cloud/agent-runtime.js';
import { HarnessCaseMemory } from '../src/cloud/case-memory.js';
import { startAdminSession } from '../src/cloud/admin-auth.js';
import { apiPrefix, assignmentSchema, maxHandoffWaitMs, protocolVersion } from '../src/shared/protocol.js';

const operator = 'o'.repeat(32);
const runner = 'r'.repeat(32);
const nodeId = 'mock-mac';
const deviceId = 'a'.repeat(64);
const appId = 'cli_harnessfixture';
const encryptKey = 'mock-callback-encryption-key';

function signedReply(requestId: string) {
  const plain = JSON.stringify({
    schema: '2.0',
    header: { app_id: appId, event_type: 'card.action.trigger', event_id: 'mock-event' },
    event: {
      operator: { open_id: 'ou_fixture' },
      action: { tag: 'button', value: { action: 'harness_handoff', requestId, decision: 'blocked' } },
    },
  });
  const iv = Buffer.alloc(16, 123);
  const cipher = createCipheriv('aes-256-cbc', createHash('sha256').update(encryptKey).digest(), iv);
  const raw = JSON.stringify({ encrypt: Buffer.concat([iv, cipher.update(plain), cipher.final()]).toString('base64') });
  const timestamp = String(Math.floor(Date.now() / 1_000));
  const nonce = 'fixture-nonce';
  return { raw, headers: {
    'x-lark-request-timestamp': timestamp, 'x-lark-request-nonce': nonce,
    'x-lark-signature': createHash('sha256').update(timestamp + nonce + encryptKey + raw).digest('hex'),
  } };
}

test('the authenticated Admin and Feishu callback store on the same request, and late replies cannot undo phone completion', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'harness-handoff-api-'));
  const env = {
    HARNESS_PROJECT_ROOT: directory, HARNESS_DB_PATH: join(directory, 'cloud.sqlite'),
    HARNESS_REPORT_DIR: join(directory, 'reports'),
    HARNESS_OPERATOR_TOKEN: operator, HARNESS_NODE_ID: nodeId, HARNESS_RUNNER_TOKEN: runner, HARNESS_RUNNER_NODES: '',
    HARNESS_FEISHU_APP_ID: appId, HARNESS_FEISHU_CALLBACK_TOKEN: 'test-verification-token',
    HARNESS_FEISHU_CALLBACK_ENCRYPT_KEY: encryptKey, HARNESS_FEISHU_OPERATOR_OPEN_IDS: 'ou_fixture',
    HARNESS_FEISHU_WEBHOOK_URL: 'https://open.feishu.cn/open-apis/bot/v2/hook/test-card',
    HARNESS_FEISHU_ADMIN_URL: 'https://qa.example.test/admin', HARNESS_FEISHU_APP_SECRET: '', HARNESS_FEISHU_CHAT_ID: '',
    HARNESS_FEISHU_LOGIN_APP_ID: '', HUAHUO_AUTH_URL: '', HUAHUO_AUTH_PUBLIC_ORIGIN: '',
    HUAHUO_AUTH_ENVIRONMENT: '', HUAHUO_AUTH_CLIENT_SECRET: '', HARNESS_ADMIN_ORIGIN: '',
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(directory, { recursive: true, force: true });
  });
  let sentCard = '';
  const privateCards: { receive_id: string; uuid: string; content: string }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: URL, request: RequestInit) => {
    if (String(url) === 'https://auth.example.test/v1/access') {
      const subject = JSON.parse(String(request.body));
      assert.equal(subject.tenantKey, 'fixture-team');
      assert.ok(['ou_batch_operator', 'ou_review_operator'].includes(subject.openId));
      return Response.json({ roleKey: 'access', environment: 'test' });
    }
    if (String(url).endsWith('/auth/v3/tenant_access_token/internal')) {
      assert.equal(JSON.parse(String(request.body)).app_id, appId);
      return Response.json({ code: 0, tenant_access_token: 'fixture-app-token' });
    }
    if (String(url) === 'https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=open_id') {
      privateCards.push(JSON.parse(String(request.body)));
      return Response.json({ code: 0 });
    }
    assert.equal(String(url), env.HARNESS_FEISHU_WEBHOOK_URL);
    sentCard = JSON.parse(String(request.body)).card.body.elements[0].text.content;
    return Response.json({ code: 0 });
  });
  const app = await createHonoServer(mastra, { tools: {}, browserStream: false });
  const url = (path: string) => 'http://127.0.0.1:4111' + apiPrefix + path;
  const send = (path: string, data: object, token = operator, headers: Record<string, string> = {}) => app.request(url(path), {
    method: 'POST', body: JSON.stringify(data), headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token, ...headers },
  });
  const run = (path: string, payload: object, headers?: Record<string, string>) => send('/runner/' + path, { nodeId, protocolVersion, ...payload }, runner, headers);
  const batch = {
    batchId: 'handoff-demo', deviceId, platform: 'android', appId: 'com.example.test', title: 'Handoff',
    cases: [{ caseId: 'qa-case', steps: [
      { action: 'handoff', id: 'signin', target: { using: 'id', value: 'qa-profile' }, prompt: '请在测试手机上登录。' },
    ] }],
  };
  assert.equal((await run('heartbeat', { devices: [{
    id: deviceId, hardwareHash: deviceId, connectionId: 'test-phone', model: 'Mock phone',
    platform: 'android', connection: 'connected', readiness: 'ready',
  }] })).status, 200);
  assert.equal((await send('/batches', batch)).status, 202);
  assert.equal((await (await run('claim', { hardwareHashes: [deviceId] })).json()).assignment, null);
  const assignment = assignmentSchema.parse((await (await run('claim', { hardwareHashes: [deviceId], supportsHandoff: true })).json()).assignment);
  const lease = { runId: assignment.job.runId, leaseToken: assignment.leaseToken };
  const opening = await run('handoff', { ...lease, mode: 'open', stepId: 'signin' });
  assert.equal(opening.status, 200);
  assert.match(sentCard, /设备 Mock phone · aaaaaaaa/);
  const { handoff } = await opening.json();
  const path = '/handoffs/' + handoff.requestId + '/reply';
  const trigger = '/handoffs/' + handoff.requestId + '/recheck';
  assert.equal('reminderCount' in handoff || 'recheckRevision' in handoff || 'lastReminderAt' in handoff,false);
  const retry = { turnId: randomUUID() };
  assert.equal((await send(trigger,retry,runner)).status,401);
  assert.equal((await send(trigger,{turnId:'no'})).status,400);
  assert.equal((await (await send(trigger,retry)).json()).accepted,true);
  assert.equal((await (await send(trigger,retry)).json()).accepted,false);
  assert.equal((await (await send(trigger,{turnId:randomUUID()})).json()).handoff.recheckRevision,2);
  const upgraded = await (await run('handoff', { ...lease, mode:'open',stepId:'signin', supportsRecheck:true })).json();
  assert.equal(upgraded.handoff.recheckRevision,2);
  assert.equal(upgraded.handoff.requestId,handoff.requestId);
  assert.equal(upgraded.handoff.expiresAt,handoff.expiresAt);
  assert.equal('reminderCount' in upgraded.handoff,false);
  const feedback = '/handoffs/' + handoff.requestId + '/observations';
  const turn = { turnId: randomUUID(), note: '两台同名设备' };
  assert.equal((await send(feedback, turn, runner)).status, 401);
  const response = await send(feedback, turn);
  assert.equal(response.status, 200);
  const discussion = await response.json();
  assert.equal(discussion.request.requestId, handoff.requestId);
  assert.equal(discussion.active, true);
  assert.match(discussion.observations[0].guidance, /唯一标识/);
  assert.equal((await send(feedback, { ...turn, note: '密码：private' })).status, 400);
  assert.equal((await send(path, { decision: 'recheck' }, runner)).status, 401);
  assert.equal((await (await send(path, { decision: 'recheck', note: '测试员正在操作。' })).json()).accepted, true);
  const callback = signedReply(handoff.requestId);
  const fromFeishu = (signed: boolean) => app.request(url('/integrations/feishu/handoff'), {
    method: 'POST', body: callback.raw, headers: signed ? callback.headers : {},
  });
  assert.equal((await fromFeishu(false)).status, 403);
  assert.match((await (await fromFeishu(true)).json()).toast.content, /先前回复/);
  assert.equal((await (await send(path, { decision: 'blocked' })).json()).accepted, false);
  const waiting = await (await app.request(url('/handoffs'), { headers: { authorization: 'Bearer ' + operator } })).json();
  assert.equal(waiting.handoffs[0].reply.decision, 'recheck');
  assert.equal((await run('result', { ...lease, result: { verdict: 'passed', message: 'done' } })).status, 409);
  const observed = await (await run('handoff', { ...lease, mode: 'observe', stepId: 'signin' })).json();
  assert.equal(observed.handoff.requestId, handoff.requestId);
  assert.equal(observed.handoff.state, 'completed');
  const lateRecheck = await (await send(trigger,{turnId:randomUUID()})).json();
  assert.equal(lateRecheck.accepted,false);
  assert.equal(lateRecheck.handoff.recheckRevision,2);
  const history = await app.request(url(feedback), { headers: { authorization: 'Bearer ' + operator } });
  assert.equal((await history.json()).active, false);
  assert.equal((await send(feedback, { ...turn, turnId: randomUUID() })).status, 409);
  assert.match((await (await fromFeishu(true)).json()).toast.content, /已结束/);
  const late = await (await send(path, { decision: 'blocked' })).json();
  assert.equal(late.handoff.state, 'completed');
  assert.equal(late.handoff.reply.decision, 'recheck');
  assert.equal((await run('result', { ...lease, result: { verdict: 'passed', message: 'done' } })).status, 200);

  const manual = { ...batch, batchId: 'manual-visual-proof', cases: [{ caseId: 'editor-fixture', steps: [
    { action: 'tap', id: 'focus', target: { using: 'id', value: 'body' }, after: { using: 'id', value: 'body-focused' },
      manualVerification: '点击正文区域，看到光标在正文中' },
  ] }] };
  assert.equal((await send('/batches', manual)).status, 202);
  assert.equal((await (await run('claim', { hardwareHashes: [deviceId], supportsHandoff: true })).json()).assignment, null);
  const manualAssign = assignmentSchema.parse((await (await run('claim', {
    hardwareHashes: [deviceId], supportsHandoff: true, supportsManualVerification: true,
  })).json()).assignment);
  const manualLease = { runId: manualAssign.job.runId, leaseToken: manualAssign.leaseToken };
  const request = { ...manualLease, stepId: 'focus', challenge: 'manual-verification' };
  sentCard = '';
  const openedManual = await run('handoff', { ...request, mode: 'open' });
  assert.equal(openedManual.status, 200);
  const { handoff: pending } = await openedManual.json();
  assert.match(pending.prompt, /看到光标在正文中.*确认并继续/);
  assert.equal(sentCard, '');
  assert.equal((await run('handoff', { ...request, mode: 'observe' })).status, 409);
  const manualReply = '/handoffs/' + pending.requestId + '/reply';
  assert.equal((await send(manualReply, { decision: 'confirmed' }, runner)).status, 401);
  assert.equal((await (await send(manualReply, { decision: 'confirmed' })).json()).accepted, true);
  assert.equal((await (await run('handoff', { ...request, mode: 'observe' })).json()).handoff.state, 'completed');
  assert.equal((await run('events', { ...manualLease, event: {
    kind: 'step', sequence: 1, stepId: 'focus', message: '操作员已在手机上核对约定结果', completionSource: 'operator-confirmed',
  } })).status, 200);
  assert.equal((await run('result', { ...manualLease, result: { verdict: 'passed', message: 'done' } })).status, 200);
  const caseMemory = new HarnessCaseMemory(env.HARNESS_DB_PATH);
  t.after(() => caseMemory.close());
  const facts = t.mock.method(getCaseAgentMemory(), 'record', async () => {});
  const target = { using: 'id', value: 'status' };
  for (const source of ['state-only', 'observed-transition', 'legacy-replay'] as const) {
    const steps = [
      { id: 'start', action: 'assertText', target, expectedText: '未配对' },
      { id: 'pair', action: 'handoff', target, expectedText: '已配对', prompt: '请进行首次配对。', verifyAction: true },
    ];
    assert.equal((await send('/batches', { ...batch, batchId: source, cases: [{ caseId: 'pair-case', steps }] })).status, 202);
    const { job, leaseToken } = assignmentSchema.parse((await (await run('claim', { hardwareHashes: [deviceId], supportsHandoff: true })).json()).assignment);
    const lease = { runId: job.runId, leaseToken };
    const remembered = () => caseMemory.context(job, 'start', [], source).upcoming[0].previouslyVerifiedInThisCaseVersion;
    assert.equal((await run('events', { ...lease, event: { kind: 'step', sequence: 1, stepId: 'start', message: '核实起点' } })).status, 200);
    for (const mode of ['open', 'observe']) assert.equal((await run('handoff', { ...lease, stepId: 'pair', mode })).status, 200);
    assert.equal(remembered(), undefined);
    const event = { kind: 'step', sequence: 2, stepId: 'pair', message: '核实终点' };
    if (source === 'legacy-replay') assert.equal((await run('events', { ...lease, event })).status, 200);
    const completionSource = source === 'state-only' ? undefined : 'observed-transition';
    assert.equal((await run('events', { ...lease, event: { ...event, completionSource } })).status, 200);
    assert.equal(remembered(), source === 'observed-transition' ? true : undefined);
    assert.equal(facts.mock.calls.some(call => {
      const [fact] = call.arguments;
      return fact?.runId === job.runId && fact.stepId === 'pair' && fact.kind === 'step-verified';
    }), source === 'observed-transition');
    assert.equal((await run('result', { ...lease, result: { verdict: 'passed', message: 'done' } })).status, 200);
  }
  const longBatch = { ...batch, batchId: 'long-handoff', cases: [{ ...batch.cases[0], humanWaitMs: maxHandoffWaitMs }] };
  assert.equal((await send('/batches', longBatch)).status, 202);
  const claim = { hardwareHashes: [deviceId], supportsHandoff: true, claimRequests: { [deviceId]: randomUUID() } };
  assert.equal((await (await run('claim', claim)).json()).assignment, null);
  const capability = { 'X-Harness-Long-Handoff': '1' };
  const offer = assignmentSchema.parse((await (await run('claim', claim, capability)).json()).assignment);
  assert.equal(offer.job.humanWaitMs, maxHandoffWaitMs);
  assert.equal(offer.job.steps[0].action === 'handoff' && offer.job.steps[0].waitMs, maxHandoffWaitMs);
  const accept = { runId: offer.job.runId, leaseToken: offer.leaseToken, hardwareHash: deviceId, connectionId: 'test-phone' };
  assert.equal((await run('accept-claim', accept)).status, 409);
  assert.equal((await run('accept-claim', accept, capability)).status, 200);

  Object.assign(process.env, {
    HARNESS_FEISHU_LOGIN_APP_ID: appId, HARNESS_FEISHU_APP_SECRET: 'fixture-secret',
    HUAHUO_AUTH_URL: 'https://auth.example.test', HUAHUO_AUTH_PUBLIC_ORIGIN: 'https://auth.example.test',
    HUAHUO_AUTH_ENVIRONMENT: 'test', HUAHUO_AUTH_CLIENT_SECRET: 's'.repeat(32),
    HARNESS_ADMIN_ORIGIN: 'http://127.0.0.1:4111',
  });
  const otherDevice = 'b'.repeat(64);
  const otherHeartbeat = await run('heartbeat', { devices: [{
    id: otherDevice, hardwareHash: otherDevice, connectionId: 'other-phone', model: 'Other test phone',
    platform: 'android', connection: 'connected', readiness: 'ready',
  }] });
  assert.equal(otherHeartbeat.status, 200, await otherHeartbeat.text());
  const origin = new URL('http://127.0.0.1:4111');
  const cookie = startAdminSession(new Request(origin), origin, 'Fixture operator',
    { openId: 'ou_batch_operator', tenantKey: 'fixture-team' }).split(';')[0];
  const create = await app.request(url('/batches/handoff-demo/regressions'), {
    method: 'POST', headers: { 'content-type': 'application/json', cookie, origin: origin.origin },
    body: JSON.stringify({ batchId: 'personal-regression', deviceId: otherDevice, versionMode: 'installed' }),
  });
  const createdBody = await create.text();
  assert.equal(create.status, 202, createdBody);
  assert.doesNotMatch(createdBody, /ou_batch_operator/);
  const privateRun = assignmentSchema.parse((await (await run('claim', { hardwareHashes: [otherDevice], supportsHandoff: true })).json()).assignment);
  const openPrivate = { runId: privateRun.job.runId, leaseToken: privateRun.leaseToken, mode: 'open', stepId: 'signin' };
  const { handoff: privateHandoff } = await (await run('handoff', openPrivate)).json();
  for (let attempt = 0; !privateCards.length && attempt < 20; attempt++) await delay(10);
  assert.equal(privateCards.length, 1);
  assert.equal(privateCards[0].receive_id, 'ou_batch_operator');
  assert.equal(privateCards[0].uuid, privateHandoff.requestId);
  assert.match(privateCards[0].content, /打开测试后台/);
  assert.doesNotMatch(privateCards[0].content, /callback|请在测试手机上登录/);
  assert.equal((await run('handoff', openPrivate)).status, 200);
  assert.equal(privateCards.length, 1);

  const reviewDevice = 'c'.repeat(64);
  assert.equal((await run('heartbeat', { devices: [{
    id: reviewDevice, hardwareHash: reviewDevice, connectionId: 'review-phone', model: 'Review phone',
    platform: 'android', connection: 'connected', readiness: 'ready',
  }] })).status, 200);
  const reviewCookie = startAdminSession(new Request(origin), origin, 'Second fixture operator',
    { openId: 'ou_review_operator', tenantKey: 'fixture-team' }).split(';')[0];
  const reviewBatch = {
    ...batch, batchId: 'private-assertion-review', deviceId: reviewDevice,
    cases: [{ caseId: 'review-case', steps: [{ id: 'check-home', action: 'assertVisible', target: { using: 'id', value: 'home' } }] }],
  };
  const createdReview = await app.request(url('/batches'), {
    method: 'POST', headers: { 'content-type': 'application/json', cookie: reviewCookie, origin: origin.origin }, body: JSON.stringify(reviewBatch),
  });
  assert.equal(createdReview.status, 202);
  const reviewRun = assignmentSchema.parse((await (await run('claim', { hardwareHashes: [reviewDevice], supportsHandoff: true })).json()).assignment);
  const reviewTurn = caseMemory.reserveVisualTurn(reviewRun.job, 'check-home', 1, undefined, null, 'missing-target', 'b'.repeat(64));
  assert.ok(reviewTurn.state === 'reserved');
  assert.ok(caseMemory.finishVisualTurn(reviewRun.job, 'check-home', 1, {
    decision: 'report', disposition: 'assertion-review',
  }, reviewTurn.token, { reason: 'Private observed page', screenshot: 'iVBORw0KGgo=' }));
  const openReview = {
    runId: reviewRun.job.runId, leaseToken: reviewRun.leaseToken, mode: 'open', stepId: 'check-home', challenge: 'assertion-review',
  };
  const controls = { 'X-Harness-Handoff-Decisions': '1' };
  const openedReview = await run('handoff', openReview, controls);
  assert.equal(openedReview.status, 200, await openedReview.clone().text());
  const { handoff: reviewHandoff } = await openedReview.json();
  for (let attempt = 0; privateCards.length < 2 && attempt < 20; attempt++) await delay(10);
  assert.equal(privateCards.length, 2);
  const reviewCard = privateCards[1];
  assert.equal(reviewCard.receive_id, 'ou_review_operator');
  assert.equal(reviewCard.uuid, reviewHandoff.requestId);
  assert.match(reviewCard.content, /确认复核结果.*查看并确认/);
  assert.match(reviewCard.content, new RegExp('handoff=' + reviewHandoff.requestId + '#handoff'));
  assert.doesNotMatch(reviewCard.content, /Private observed page|iVBOR|ou_review_operator|callback/);
  assert.equal((await run('handoff', openReview, controls)).status, 200);
  assert.equal(privateCards.length, 2);
});
