import assert from 'node:assert/strict';
import { createCipheriv, createHash, createHmac } from 'node:crypto';
import test from 'node:test';
import {
  feishuDirectHandoffChoices, feishuHandoffAppCard, feishuHandoffCallbackConfigFromEnv, feishuHandoffConfigFromEnv,
  notifyFeishuHandoff, verifyFeishuHandoffCallback,
} from '../src/cloud/feishu-handoff.js';

const webhookUrl = 'https://open.feishu.cn/open-apis/bot/v2/hook/fixture-webhook';
const adminUrl = 'https://qa.example.test/admin';
const webhookSecret = 'fixture-secret';
const notice = { requestId: '4e5d5370-71ee-42df-bcb3-9eed2b1a1a2b', caseId: 'ready', stepId: 'recheck', deviceId: '1'.repeat(64), deviceModel: 'iPhone 11', expiresAt: 1_800_000_300_000 };

test('a configured group bot sends a signed card with only the Admin URL action', async () => {
  const config = feishuHandoffConfigFromEnv({
    HARNESS_FEISHU_WEBHOOK_URL: webhookUrl, HARNESS_FEISHU_WEBHOOK_SECRET: webhookSecret, HARNESS_FEISHU_ADMIN_URL: adminUrl,
  });
  assert.ok(config);
  let called = false;
  await notifyFeishuHandoff(config, { ...notice, ...{ prompt: 'private operator prompt' } }, {
    now: () => 1_800_000_000_123,
    fetch: async (url, request) => {
      called = true;
      assert.equal(String(url), webhookUrl);
      assert.equal(request?.redirect, 'error');
      assert.equal(request?.method, 'POST');
      const body = JSON.parse(String(request?.body));
      assert.equal(body.msg_type, 'interactive');
      assert.equal(body.timestamp, '1800000000');
      assert.equal(body.sign, createHmac('sha256', '1800000000\n' + webhookSecret).digest('base64'));
      const button = body.card.body.elements.find((element: { tag: string }) => element.tag === 'button');
      assert.deepEqual(button.behaviors, [{ type: 'open_url', default_url: adminUrl + '?handoff=' + notice.requestId + '#handoff' }]);
      assert.doesNotMatch(String(request?.body), /private operator prompt|fixture-secret/);
      return Response.json({ code: 0, msg: 'success' });
    },
  });
  assert.equal(called, true);
});

test('group and app cards identify the assigned phone for simultaneous same-model handoffs and reminders', async () => {
  for (const [index, deviceId] of ['a'.repeat(64), 'b'.repeat(64)].entries()) {
    const requestId = index === 0 ? notice.requestId : '82eb0dde-3886-47d9-8fc2-16cdde4cb1f2';
    for (const reminder of [false, true]) {
      const update = { ...notice, requestId, deviceId, reminder };
      const card = feishuHandoffAppCard(update, adminUrl);
      const text = card.body.elements[0].text.content;
      assert.ok(text.includes('设备 iPhone 11 · ' + deviceId.slice(0, 8)));
      assert.ok(!text.includes(deviceId));
      const action = card.body.elements[2].behaviors?.[0];
      assert.ok(action?.type === 'callback');
      assert.equal(action.value.requestId, requestId);
      await notifyFeishuHandoff({ webhookUrl, adminUrl }, update, { fetch: async (_url, request) => {
        const group = JSON.parse(String(request?.body)).card;
        assert.equal(group.body.elements[0].text.content, text);
        assert.equal(group.body.elements[1].behaviors[0].default_url, adminUrl + '?handoff=' + requestId + '#handoff');
        return Response.json({ code: 0 });
      } });
    }
  }
  const noModel = feishuHandoffAppCard({ ...notice, deviceModel: undefined }, adminUrl);
  assert.ok(noModel.body.elements[0].text.content.startsWith('设备 11111111\n'));
});

test('notification is opt-in, validates destination exactly, and sanitizes delivery failures', async () => {
  assert.equal(feishuHandoffConfigFromEnv({}), undefined);
  assert.throws(() => feishuHandoffConfigFromEnv({ HARNESS_FEISHU_WEBHOOK_URL: 'https://open.feishu.cn.evil.test/open-apis/bot/v2/hook/no' }), /webhook/i);
  assert.throws(() => feishuHandoffConfigFromEnv({ HARNESS_FEISHU_WEBHOOK_URL: webhookUrl, HARNESS_FEISHU_ADMIN_URL: 'http://qa.example.test/admin' }), /Admin/);
  await assert.rejects(notifyFeishuHandoff({ webhookUrl, adminUrl }, notice, {
    fetch: async (_, request) => {
      const body = JSON.parse(String(request?.body));
      assert.equal(body.timestamp, undefined);
      assert.equal(body.sign, undefined);
      return Response.json({ code: 19021, msg: 'private error' });
    },
  }), (error: Error) => /Feishu/.test(error.message) && !/private error|fixture-webhook/.test(error.message));
});

const appId = 'cli_fixture';
const encryptKey = 'fixture-callback-key';
const verificationToken = 'fixture-verification-token';
const operator = 'ou_fixture';
const callbackNow = 1_800_000_000_000;
const callbackConfig = () => feishuHandoffCallbackConfigFromEnv({
  HARNESS_FEISHU_APP_ID: appId,
  HARNESS_FEISHU_CALLBACK_ENCRYPT_KEY: encryptKey,
  HARNESS_FEISHU_CALLBACK_TOKEN: verificationToken,
  HARNESS_FEISHU_OPERATOR_OPEN_IDS: operator,
});

function encrypted(value: object): string {
  const iv = Buffer.alloc(16, 42);
  const key = createHash('sha256').update(encryptKey).digest();
  const cipher = createCipheriv('aes-256-cbc', key, iv);
  return JSON.stringify({ encrypt: Buffer.concat([iv, cipher.update(JSON.stringify(value)), cipher.final()]).toString('base64') });
}

function signed(rawBody: string): Headers {
  const timestamp = String(callbackNow / 1_000);
  const nonce = 'fixture12345';
  return new Headers({
    'x-lark-request-timestamp': timestamp,
    'x-lark-request-nonce': nonce,
    'x-lark-signature': createHash('sha256').update(timestamp + nonce + encryptKey).update(rawBody).digest('hex'),
  });
}

test('existing Feishu app can use exact card actions and encrypted URL verification', () => {
  const card = feishuHandoffAppCard(notice, adminUrl);
  const callbacks = card.body.elements.flatMap(({ behaviors }) => behaviors ?? []);
  assert.deepEqual(callbacks.filter(({ type }) => type === 'callback').map((action) => 'value' in action && action.value), [
    { action: 'harness_handoff', requestId: notice.requestId, decision: 'recheck' },
    { action: 'harness_handoff', requestId: notice.requestId, decision: 'blocked' },
  ]);
  const config = callbackConfig();
  assert.ok(config);
  const challenge = encrypted({ type: 'url_verification', challenge: 'feishu-fixture-challenge', token: verificationToken });
  assert.deepEqual(verifyFeishuHandoffCallback(config, new Headers(), challenge, callbackNow), {
    kind: 'challenge', challenge: 'feishu-fixture-challenge',
  });
  assert.equal(verifyFeishuHandoffCallback(config, new Headers(), encrypted({
    type: 'url_verification', challenge: 'other', token: 'wrong',
  }), callbackNow), undefined);
});

test('card reply requires authentic raw bytes, approved app and operator, and validated exact choice', () => {
  const config = callbackConfig();
  assert.ok(config);
  const body = {
    schema: '2.0',
    header: { app_id: appId, event_type: 'card.action.trigger', event_id: 'fixture-event' },
    event: {
      operator: { open_id: operator },
      action: { tag: 'button', value: { action: 'harness_handoff', requestId: notice.requestId, decision: 'recheck' } },
    },
  };
  const raw = encrypted(body);
  assert.deepEqual(verifyFeishuHandoffCallback(config, signed(raw), raw, callbackNow), {
    kind: 'reply', requestId: notice.requestId, decision: 'recheck', operatorOpenId: operator, eventId: 'fixture-event',
  });
  assert.equal(verifyFeishuHandoffCallback(config, new Headers(), raw, callbackNow), undefined);
  assert.equal(verifyFeishuHandoffCallback(config, signed(raw), raw + ' ', callbackNow), undefined);
  assert.equal(verifyFeishuHandoffCallback(config, signed(raw), raw, callbackNow + 301_000), undefined);
  const plaintext = JSON.stringify(body);
  assert.equal(verifyFeishuHandoffCallback(config, signed(plaintext), plaintext, callbackNow), undefined);
  for (const change of [
    (candidate: typeof body) => { candidate.header.app_id = 'cli_other'; },
    (candidate: typeof body) => { candidate.event.operator.open_id = 'ou_other'; },
    (candidate: typeof body) => { candidate.event.action.value.requestId = 'unvalidated'; },
    (candidate: typeof body) => { candidate.event.action.value.decision = 'execute'; },
  ]) {
    const candidate = structuredClone(body);
    change(candidate);
    const invalid = encrypted(candidate);
    assert.equal(verifyFeishuHandoffCallback(config, signed(invalid), invalid, callbackNow), undefined);
  }
});

test('an existing app sender uses an idempotent message ID and carries no private prompt to Feishu', async () => {
  const { feishuHandoffAppConfigFromEnv, notifyFeishuAppHandoff } = await import('../src/cloud/feishu-handoff-app.js');
  const config = feishuHandoffAppConfigFromEnv({
    HARNESS_FEISHU_APP_ID: appId, HARNESS_FEISHU_APP_SECRET: 'fixture-app-secret', HARNESS_FEISHU_CHAT_ID: 'oc_fixture',
    HARNESS_FEISHU_ADMIN_URL: adminUrl, HARNESS_FEISHU_CALLBACK_ENCRYPT_KEY: encryptKey,
    HARNESS_FEISHU_CALLBACK_TOKEN: verificationToken, HARNESS_FEISHU_OPERATOR_OPEN_IDS: operator,
  });
  assert.ok(config);
  let calls = 0;
  await notifyFeishuAppHandoff(config, { ...notice, ...{ prompt: 'private operator prompt' } }, async (url, request) => {
    calls++;
    assert.equal(request?.redirect, 'error');
    const body = JSON.parse(String(request?.body));
    if (calls === 1) {
      assert.equal(String(url), 'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal');
      assert.equal(body.app_id, appId);
      return Response.json({ code: 0, tenant_access_token: 'test-token' });
    }
    assert.equal(String(url), 'https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id');
    assert.equal(new Headers(request?.headers).get('Authorization'), 'Bearer test-token');
    assert.equal(body.uuid, notice.requestId);
    assert.equal(body.receive_id, 'oc_fixture');
    assert.equal(body.msg_type, 'interactive');
    assert.doesNotMatch(String(request?.body), /private operator prompt|fixture-app-secret/);
    return Response.json({ code: 0 });
  });
  assert.equal(calls, 2);
});

test('private cards require the same Feishu application as the login OpenID', async () => {
  const { feishuHandoffDirectConfigFromEnv, feishuHandoffAppConfigFromEnv } = await import('../src/cloud/feishu-handoff-app.js');
  const env = { HARNESS_FEISHU_APP_ID: appId, HARNESS_FEISHU_APP_SECRET: 'fixture-secret', HARNESS_FEISHU_ADMIN_URL: adminUrl };
  assert.equal(feishuHandoffDirectConfigFromEnv(env), undefined);
  assert.equal(feishuHandoffDirectConfigFromEnv({ ...env, HARNESS_FEISHU_LOGIN_APP_ID: 'cli_other' }), undefined);
  const sameApp = { ...env, HARNESS_FEISHU_LOGIN_APP_ID: appId };
  assert.equal(feishuHandoffDirectConfigFromEnv(sameApp)?.appId, appId);
  assert.equal(feishuHandoffAppConfigFromEnv(sameApp), undefined);
  assert.deepEqual(feishuHandoffDirectConfigFromEnv({
    ...env, HARNESS_FEISHU_LOGIN_APP_ID: 'cli_login', HARNESS_FEISHU_DIRECT_APP_SECRET: 'login-credential',
    HARNESS_ADMIN_ORIGIN: 'https://harness.example.test/',
  }), { appId: 'cli_login', appSecret: 'login-credential', adminUrl: 'https://harness.example.test/admin' });
});

test('mock reminder deliveries preserve original request actions and use a distinct stable app message UUID', async () => {
  const { notifyFeishuAppHandoff } = await import('../src/cloud/feishu-handoff-app.js');
  const followup = { ...notice, reminder: true };
  await notifyFeishuHandoff({ webhookUrl, adminUrl }, followup, { fetch: async (_url, request) => {
    const card = JSON.parse(String(request?.body)).card;
    assert.match(card.header.title.content, /仍在等待/);
    assert.equal(card.body.elements[1].behaviors[0].default_url, adminUrl + '?handoff=' + notice.requestId + '#handoff');
    return Response.json({ code: 0 });
  } });
  const ids: string[] = [];
  for (const reminderCount of [1,1,2]) {
    await notifyFeishuAppHandoff({ appId, appSecret: 'test-secret', chatId: 'oc_fixture', adminUrl }, { ...followup, reminderCount }, async (url, request) => {
      if (String(url).includes('/auth/')) return Response.json({ code: 0, tenant_access_token: 'test-token' });
      const message = JSON.parse(String(request?.body));
      ids.push(message.uuid);
      const serializedCard = message.content;
      assert.match(serializedCard, /仍在等待/);
      assert.ok(serializedCard.includes('"requestId":"' + notice.requestId + '"'));
      assert.ok(!serializedCard.includes(message.uuid));
      return Response.json({ code: 0 });
    });
  }
  assert.notEqual(ids[0], notice.requestId);
  assert.equal(ids[1], ids[0]);
  assert.notEqual(ids[2],ids[0]);
});

test('a handoff closed while fetching the bot token sends no card', async () => {
  const { notifyFeishuAppHandoff } = await import('../src/cloud/feishu-handoff-app.js');
  let calls=0;
  await notifyFeishuAppHandoff({appId, appSecret:'fixture',chatId:'oc_fixture',adminUrl},notice,async () => {
    calls++; return Response.json({code:0, tenant_access_token:'test-token'});
  },() => false);
  assert.equal(calls,1);
});

test('private handoff choices follow the current type and Runner capabilities', () => {
  assert.deepEqual(feishuDirectHandoffChoices({ operatorControls: true }).map(({ decision }) => decision),
    ['recheck', 'attested', 'skipped', 'stopped']);
  assert.deepEqual(feishuDirectHandoffChoices({}).map(({ decision }) => decision), ['recheck', 'blocked']);
  assert.deepEqual(feishuDirectHandoffChoices({ challenge: 'assertion-review', operatorControls: true }).map(({ decision }) => decision),
    ['recheck', 'skipped', 'stopped']);
  assert.deepEqual(feishuDirectHandoffChoices({ challenge: 'manual-verification' }), []);
});

test('a rejected Feishu review image leaves the decision and feedback card usable', async () => {
  const { notifyFeishuAppHandoff } = await import('../src/cloud/feishu-handoff-app.js');
  const requests: { uuid: string; content: string }[] = [];
  await notifyFeishuAppHandoff({ appId, appSecret: 'fixture', adminUrl }, { ...notice, challenge: 'assertion-review' },
    async (url, request) => {
      if (String(url).endsWith('/tenant_access_token/internal')) return Response.json({ code: 0, tenant_access_token: 'test-token' });
      if (String(url).endsWith('/im/v1/images')) return Response.json({ code: 0, data: { image_key: 'img_v3_fixture' } });
      requests.push(JSON.parse(String(request?.body)));
      return requests.length === 1
        ? Response.json({ code: 230099, msg: 'Failed to create card content, ext=ErrCode: 200570' }, { status: 400 })
        : Response.json({ code: 0 });
    }, () => true, operator, {
      controls: { challenge: 'assertion-review', operatorControls: true }, screenshot: 'iVBORw0KGgo=',
    });
  assert.equal(requests.length, 2);
  assert.equal(requests[0].uuid, requests[1].uuid);
  assert.match(requests[0].content, /img_v3_fixture/);
  assert.doesNotMatch(requests[1].content, /img_v3_fixture/);
  assert.match(requests[1].content, /打开测试待办.*继续等待复核.*补充现场情况.*提交反馈/);
});
