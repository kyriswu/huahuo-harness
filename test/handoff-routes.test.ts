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
const directEncryptKey = 'mock-direct-callback-encryption-key';
const reviewPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRbkAAAAASUVORK5CYII=';

function signedCallback(body: object, key: string,
  timestamp = String(Math.floor(Date.now() / 1_000)), nonce = 'fixture-nonce') {
  const iv = Buffer.alloc(16, 123);
  const cipher = createCipheriv('aes-256-cbc', createHash('sha256').update(key).digest(), iv);
  const raw = JSON.stringify({ encrypt: Buffer.concat([iv, cipher.update(JSON.stringify(body)), cipher.final()]).toString('base64') });
  return { raw, headers: {
    'x-lark-request-timestamp': timestamp, 'x-lark-request-nonce': nonce,
    'x-lark-signature': createHash('sha256').update(timestamp + nonce + key + raw).digest('hex'),
  } };
}

function signedReply(requestId: string) {
  return signedCallback({
    schema: '2.0',
    header: { app_id: appId, event_type: 'card.action.trigger', event_id: 'mock-event' },
    event: {
      operator: { open_id: 'ou_fixture' },
      action: { tag: 'button', value: { action: 'harness_handoff', requestId, decision: 'blocked' } },
    },
  }, encryptKey);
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
    HARNESS_FEISHU_DIRECT_CALLBACK_ENCRYPT_KEY: '', HARNESS_FEISHU_DIRECT_CALLBACK_TOKEN: '',
    HARNESS_FEISHU_HANDOFF_IMAGES: '', HARNESS_ALLOW_SCREENSHOTS: '',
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
  let reviewAuthorized = true;
  let uploadedImages = 0;
  const privateCards: { receive_id: string; uuid: string; content: string }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: URL, request: RequestInit) => {
    if (String(url) === 'https://auth.example.test/v1/access') {
      const subject = JSON.parse(String(request.body));
      assert.equal(subject.tenantKey, 'fixture-team');
      assert.ok(['ou_batch_operator', 'ou_review_operator'].includes(subject.openId));
      if (subject.openId === 'ou_review_operator' && !reviewAuthorized) return Response.json({}, { status: 403 });
      return Response.json({ roleKey: 'access', environment: 'test' });
    }
    if (String(url).endsWith('/auth/v3/tenant_access_token/internal')) {
      assert.equal(JSON.parse(String(request.body)).app_id, appId);
      return Response.json({ code: 0, tenant_access_token: 'fixture-app-token' });
    }
    if (String(url) === 'https://open.feishu.cn/open-apis/im/v1/images') {
      assert.equal(new Headers(request.headers).get('Authorization'), 'Bearer fixture-app-token');
      assert.ok(request.body instanceof FormData);
      assert.equal(request.body.get('image_type'), 'message');
      const image = request.body.get('image');
      assert.ok(image instanceof Blob);
      assert.equal(image.type, 'image/png');
      assert.deepEqual(Buffer.from(await image.arrayBuffer()), Buffer.from(reviewPng, 'base64'));
      uploadedImages++;
      return Response.json({ code: 0, data: { image_key: 'img_v3_fixture' } });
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
  assert.match(sentCard, /Mock phone · aaaaaaaa/);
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
  assert.match(privateCards[0].content, /请在测试手机上登录/);
  assert.doesNotMatch(privateCards[0].content, /现在请 ·|当前情况 ·/);
  assert.match(privateCards[0].content, /打开测试待办/);
  assert.doesNotMatch(privateCards[0].content, /"type":"callback"/);
  assert.equal((await run('handoff', openPrivate)).status, 200);
  assert.equal(privateCards.length, 1);

  Object.assign(process.env, {
    HARNESS_FEISHU_DIRECT_CALLBACK_ENCRYPT_KEY: directEncryptKey, HARNESS_FEISHU_DIRECT_CALLBACK_TOKEN: 'fixture-direct-token',
    HARNESS_FEISHU_HANDOFF_IMAGES: '1', HARNESS_ALLOW_SCREENSHOTS: '1',
  });
  const reviewDevice = 'c'.repeat(64);
  assert.equal((await run('heartbeat', { devices: [{
    id: reviewDevice, hardwareHash: reviewDevice, connectionId: 'review-phone', model: 'Review phone',
    platform: 'android', connection: 'connected', readiness: 'ready',
  }] })).status, 200);
  const reviewCookie = startAdminSession(new Request(origin), origin, 'Second fixture operator',
    { openId: 'ou_review_operator', tenantKey: 'fixture-team' }).split(';')[0];
  const reviewBatch = {
    ...batch, batchId: 'private-assertion-review', deviceId: reviewDevice,
    cases: [{ caseId: 'review-case', title: '登录后检查首页', steps: [{ id: 'check-home', action: 'assertVisible', target: { using: 'accessibility id', value: '首页' } }] }],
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
  }, reviewTurn.token, { reason: '当前仍在同步。账号：operator@example.test', screenshot: reviewPng }));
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
  assert.match(reviewCard.content, /还没看到预期结果.*当前仍在同步.*请看一下手机现在显示什么.*完成时：页面显示「首页」.*登录后检查首页 · 第 1 步.*打开测试待办/);
  assert.match(reviewCard.content, new RegExp('handoff=' + reviewHandoff.requestId + '#handoff'));
  assert.match(reviewCard.content, /再检查一次.*跳过这一步.*停止这条用例.*提交反馈/);
  assert.doesNotMatch(reviewCard.content, /operator@example\.test|iVBOR|ou_review_operator|这一步已完成|本步预期显示/);
  assert.equal(uploadedImages, 1);
  const reviewCardBody = JSON.parse(reviewCard.content);
  assert.equal(reviewCardBody.config.enable_forward, false);
  assert.equal(reviewCardBody.body.elements.find((element: { tag: string }) => element.tag === 'img').img_key, 'img_v3_fixture');
  assert.equal((await run('handoff', openReview, controls)).status, 200);
  assert.equal(privateCards.length, 2);

  const callbackPath = '/integrations/feishu/direct-handoff';
  const directCallback = (signed: ReturnType<typeof signedCallback>, headers: Record<string, string> = signed.headers) => app.request(url(callbackPath), {
    method: 'POST', body: signed.raw, headers: { 'content-type': 'application/json', ...headers },
  });
  const challenge = signedCallback({ type: 'url_verification', challenge: 'direct-fixture', token: 'fixture-direct-token' }, directEncryptKey);
  assert.deepEqual(await (await directCallback(challenge, {})).json(), { challenge: 'direct-fixture' });
  const press = (eventId: string, value: object, options: { note?: string; openId?: string; tenant?: string; app?: string; headerTenant?: string; omitOperatorTenant?: boolean; timestamp?: string; nonce?: string; eventTime?: string } = {}) =>
    signedCallback({
      schema: '2.0',
      header: { app_id: options.app ?? appId, event_type: 'card.action.trigger', event_id: eventId, tenant_key: options.headerTenant, create_time: options.eventTime },
      event: {
        operator: { open_id: options.openId ?? 'ou_review_operator', tenant_key: options.omitOperatorTenant ? undefined : options.tenant ?? 'fixture-team' },
        action: { tag: 'button', value, ...(options.note === undefined ? {} : { form_value: { feedback: options.note } }) },
      },
    }, directEncryptKey, options.timestamp, options.nonce);
  const value = (label: string) => {
    const button = reviewCardBody.body.elements.find((element: { text?: { content: string } }) => element.text?.content === label);
    return button.behaviors[0].value as { action: string; requestId: string; decision: string };
  };
  const feedbackForm = reviewCardBody.body.elements.find((element: { tag: string }) => element.tag === 'form');
  const submit = feedbackForm.elements.find((element: { tag: string }) => element.tag === 'button');
  assert.equal(submit.form_action_type, 'submit');
  const feedbackValue = submit.behaviors[0].value;
  const feedbackEvent = press('private-feedback', feedbackValue, { note: '首页还没出现，现有页面显示正在同步。', nonce: 'fixture/nonce+=.v1' });
  const skipValue = value('跳过这一步');
  const recheckValue = value('再检查一次');
  const expired = press('expired-recheck', recheckValue, { timestamp: String(Date.now() - 360_000) });
  assert.equal((await directCallback(expired)).status, 403);
  const wireTimestamp = '2026-12-05 20:52:00.099538128 +0800 CST m=+123456.789012345';
  const freshMicros = String(Date.now() * 1_000);
  const staleMicros = String((Date.now() - 360_000) * 1_000);
  for (const eventTime of [undefined, 'invalid-time', staleMicros]) {
    const stale = press('stale-event', recheckValue, { timestamp: wireTimestamp, eventTime });
    assert.equal((await directCallback(stale)).status, 403);
  }
  const callbackWarnings: unknown[] = [];
  const warnings = t.mock.method(console, 'warn', (message: unknown) => callbackWarnings.push(message));
  assert.equal((await directCallback(feedbackEvent, {})).status, 403);
  assert.equal((await directCallback(feedbackEvent, { ...feedbackEvent.headers, 'x-lark-signature': '0'.repeat(64) })).status, 403);
  assert.equal((await directCallback(press('wrong-app', skipValue, { app: 'cli_other' }))).status, 403);
  warnings.mock.restore();
  assert.deepEqual(callbackWarnings, [
    'harness.feishu.direct_callback_rejected missing-signature',
    'harness.feishu.direct_callback_rejected signature-mismatch',
    'harness.feishu.direct_callback_rejected wrong-app',
  ]);
  const unknown = await directCallback(press('unsupported-shape', { requestId: reviewHandoff.requestId }));
  assert.equal(unknown.status, 200);
  assert.match((await unknown.json()).toast.content, /无法识别.*打开测试待办/);
  const missingTenant = await directCallback(press('missing-tenant', skipValue, { omitOperatorTenant: true }));
  assert.equal(missingTenant.status, 200);
  assert.match((await missingTenant.json()).toast.content, /无法识别/);
  for (const actor of [{ openId: 'ou_batch_operator' }, { tenant: 'other-team' }]) {
    assert.match((await (await directCallback(press('wrong-actor', skipValue, actor))).json()).toast.content, /发起人/);
  }
  reviewAuthorized = false;
  assert.match((await (await directCallback(press('revoked', skipValue))).json()).toast.content, /无法处理/);
  reviewAuthorized = true;
  assert.match((await (await directCallback(press('unsupported-choice', { ...skipValue, decision: 'attested' }))).json()).toast.content, /待办已更新/);
  assert.match((await (await directCallback(press('sensitive-feedback', feedbackValue, { note: '验证码是 123456' }))).json()).toast.content, /省略/);
  for (let retry = 0; retry < 2; retry++) {
    assert.equal((await (await directCallback(feedbackEvent)).json()).toast.type, 'success');
    assert.equal((await (await directCallback(press('private-recheck', recheckValue, {
      omitOperatorTenant: true, headerTenant: 'fixture-team', timestamp: wireTimestamp, eventTime: freshMicros,
    }))).json()).toast.type, 'success');
  }
  const fetched = await app.request(url('/handoffs/' + reviewHandoff.requestId + '/observations'), {
    headers: { cookie: reviewCookie },
  });
  assert.equal(fetched.status, 200);
  const saved = await fetched.json();
  assert.equal(saved.observations.length, 1);
  assert.equal(saved.brief.caseTitle, '登录后检查首页');
  assert.equal(saved.brief.stepNumber, 1);
  assert.equal(saved.brief.completion, '页面显示「首页」。');
  assert.equal(saved.observations[0].note, '首页还没出现，现有页面显示正在同步。');
  assert.equal(saved.request.recheckRevision, 2);
  assert.equal((await (await directCallback(press('skip-assertion', skipValue))).json()).toast.type, 'success');
  assert.match((await (await directCallback(press('late-stop', value('停止这条用例')))).json()).toast.content, /已结束/);
  const runnerReply = await (await run('handoff', openReview, controls)).json();
  assert.equal(runnerReply.handoff.state, 'completed');
  assert.deepEqual(runnerReply.handoff.reply, { source: 'admin', decision: 'skipped' });
  assert.equal((await run('events', {
    runId: openReview.runId, leaseToken: openReview.leaseToken,
    event: { sequence: 1, stepId: 'check-home', kind: 'step', message: '测试员跳过本步', completionSource: 'operator-skipped' },
  })).status, 200);
});
