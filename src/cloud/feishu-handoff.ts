import { createDecipheriv, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { HandoffState, HumanChallenge } from '../shared/protocol.js';

export type FeishuHandoffConfig = { webhookUrl: string; adminUrl: string; webhookSecret?: string };
export type FeishuHandoffNotice = { requestId: string; caseId: string; stepId: string; deviceId: string; deviceModel?: string; expiresAt: number; challenge?: HumanChallenge; reminder?: boolean; reminderCount?: number };

function webhookDestination(value: string): URL {
  const url = URL.parse(value);
  if (url?.origin !== 'https://open.feishu.cn' || url.username || url.password || url.search || url.hash
    || !/^\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9_-]{1,128}$/.test(url.pathname)) {
    throw new Error('Invalid Feishu handoff webhook URL.');
  }
  return url;
}

function adminDestination(value: string): URL {
  const url = URL.parse(value);
  if (url?.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/admin') {
    throw new Error('Feishu handoff requires an HTTPS Admin URL ending in /admin.');
  }
  return url;
}

export function feishuHandoffConfigFromEnv(env: NodeJS.ProcessEnv = process.env): FeishuHandoffConfig | undefined {
  const webhook = env.HARNESS_FEISHU_WEBHOOK_URL?.trim();
  if (!webhook) return undefined;
  const webhookUrl = webhookDestination(webhook).href;
  const adminUrl = adminDestination(env.HARNESS_FEISHU_ADMIN_URL?.trim() || '').href;
  const webhookSecret = env.HARNESS_FEISHU_WEBHOOK_SECRET || undefined;
  return { webhookUrl, adminUrl, webhookSecret };
}

const time = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
});

function handoffCardText(notice: FeishuHandoffNotice): string {
  const model = notice.deviceModel?.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim();
  const device = [model, notice.deviceId.slice(0, 8)].filter(Boolean).join(' · ');
  return '设备 ' + device + '\n用例 ' + notice.caseId + ' · 步骤 ' + notice.stepId
    + '\n截止 ' + time.format(notice.expiresAt) + '（北京时间）';
}

export async function notifyFeishuHandoff(
  config: FeishuHandoffConfig,
  notice: FeishuHandoffNotice,
  options: { fetch?: typeof fetch; now?: () => number } = {},
): Promise<void> {
  const webhook = webhookDestination(config.webhookUrl);
  const admin = adminDestination(config.adminUrl);
  admin.searchParams.set('handoff', notice.requestId);
  admin.hash = 'handoff';
  const timestamp = String(Math.floor((options.now ?? Date.now)() / 1_000));
  // Feishu custom bots use timestamp + newline + secret as the HMAC key and sign an empty message.
  const signature = config.webhookSecret
    ? { timestamp, sign: createHmac('sha256', timestamp + '\n' + config.webhookSecret).digest('base64') }
    : {};
  const message = {
    ...signature,
    msg_type: 'interactive',
    card: {
      schema: '2.0',
      header: { title: { tag: 'plain_text', content: notice.reminder ? '花火测试仍在等待人工处理' : '花火测试需要人工接管' }, template: 'orange' },
      body: {
        elements: [
          {
            tag: 'div',
            text: { tag: 'plain_text', content: handoffCardText(notice) },
          },
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '打开测试后台' },
            type: 'primary',
            behaviors: [{ type: 'open_url', default_url: admin.href }],
          },
        ],
      },
    },
  };
  try {
    const send = options.fetch ?? fetch;
    const response = await send(webhook, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(message),
      redirect: 'error', signal: AbortSignal.timeout(5_000),
    });
    if (response.ok && (await response.json())?.code === 0) return;
  } catch {
    // Fetch errors can contain the address, which itself authorizes sending to the group.
  }
  throw new Error('Feishu handoff notification failed.');
}

const appIdPattern = /^cli_[A-Za-z0-9_-]{1,120}$/;
const actorIdPattern = /^ou_[A-Za-z0-9_-]{1,120}$/;
type FeishuCallbackKeys = { appId: string; encryptKey: string; verificationToken: string };
type FeishuCallbackConfig = FeishuCallbackKeys & { operators: ReadonlySet<string> };

export function feishuHandoffCallbackConfigFromEnv(env: NodeJS.ProcessEnv = process.env): FeishuCallbackConfig | undefined {
  const appId = env.HARNESS_FEISHU_APP_ID?.trim();
  const encryptKey = env.HARNESS_FEISHU_CALLBACK_ENCRYPT_KEY;
  const verificationToken = env.HARNESS_FEISHU_CALLBACK_TOKEN;
  const operators = (env.HARNESS_FEISHU_OPERATOR_OPEN_IDS || '').split(',').map((value) => value.trim()).filter(Boolean);
  if (!appId && !encryptKey && !verificationToken && operators.length === 0) return undefined;
  if (!appId || !appIdPattern.test(appId) || !encryptKey || !verificationToken
    || operators.length === 0 || !operators.every((value) => actorIdPattern.test(value))) {
    throw new Error('Invalid Feishu callback configuration.');
  }
  return { appId, encryptKey, verificationToken, operators: new Set(operators) };
}

export function feishuDirectHandoffCallbackConfigFromEnv(env: NodeJS.ProcessEnv = process.env): FeishuCallbackKeys | undefined {
  const appId = env.HARNESS_FEISHU_LOGIN_APP_ID?.trim();
  const encryptKey = env.HARNESS_FEISHU_DIRECT_CALLBACK_ENCRYPT_KEY;
  const verificationToken = env.HARNESS_FEISHU_DIRECT_CALLBACK_TOKEN;
  if (appId && appIdPattern.test(appId) && encryptKey && verificationToken) return { appId, encryptKey, verificationToken };
}

const wrapperSchema = z.strictObject({ encrypt: z.string().min(44).max(65_536).regex(/^[A-Za-z0-9+/]+={0,2}$/) });
const challengeSchema = z.object({ type: z.literal('url_verification'), challenge: z.string().min(1).max(512), token: z.string().max(1024) });
const cardEventHeader = z.object({ app_id: z.string(), event_type: z.literal('card.action.trigger'), event_id: z.string().min(1).max(180) });
const cardEventSchema = z.object({
  schema: z.literal('2.0'),
  header: cardEventHeader,
  event: z.object({
    operator: z.object({ open_id: z.string() }),
    action: z.object({
      tag: z.literal('button'),
      value: z.strictObject({ action: z.literal('harness_handoff'), requestId: z.uuid(), decision: z.enum(['recheck', 'blocked']) }),
    }),
  }),
});

function readFeishuCallback(config: FeishuCallbackKeys, headers: Headers, rawBody: string, now: number) {
  const timestamp = headers.get('x-lark-request-timestamp') || '';
  const nonce = headers.get('x-lark-request-nonce') || '';
  const signature = headers.get('x-lark-signature') || '';
  const signed = /^\d{10}$/.test(timestamp) && Math.abs(now - Number(timestamp) * 1000) <= 300_000
    && /^[A-Za-z0-9_-]{1,128}$/.test(nonce) && /^[a-f0-9]{64}$/i.test(signature)
    && timingSafeEqual(Buffer.from(signature, 'hex'),
      createHash('sha256').update(timestamp + nonce + config.encryptKey).update(rawBody).digest());
  if (!signed && (timestamp || nonce || signature)) return undefined;
  try {
    const envelope = wrapperSchema.parse(JSON.parse(rawBody));
    const cipher = Buffer.from(envelope.encrypt, 'base64');
    if (cipher.length < 32 || cipher.length % 16 !== 0) return undefined;
    const key = createHash('sha256').update(config.encryptKey).digest();
    const decipher = createDecipheriv('aes-256-cbc', key, cipher.subarray(0, 16));
    const body = JSON.parse(Buffer.concat([decipher.update(cipher.subarray(16)), decipher.final()]).toString('utf8'));
    const challenge = challengeSchema.safeParse(body);
    if (challenge.success) {
      return timingSafeEqual(createHash('sha256').update(challenge.data.token).digest(), createHash('sha256').update(config.verificationToken).digest())
        ? { kind: 'challenge' as const, challenge: challenge.data.challenge } : undefined;
    }
    if (signed) return { kind: 'event' as const, body: body as unknown };
  } catch {
    return undefined;
  }
}

export function verifyFeishuHandoffCallback(config: FeishuCallbackConfig, headers: Headers, rawBody: string, now = Date.now()) {
  const callback = readFeishuCallback(config, headers, rawBody, now);
  if (!callback || callback.kind === 'challenge') return callback;
  const parsed = cardEventSchema.safeParse(callback.body);
  if (!parsed.success || parsed.data.header.app_id !== config.appId || !config.operators.has(parsed.data.event.operator.open_id)) return;
  const { requestId, decision } = parsed.data.event.action.value;
  return { kind: 'reply' as const, requestId, decision, operatorOpenId: parsed.data.event.operator.open_id, eventId: parsed.data.header.event_id };
}

const directDecisions = z.enum(['recheck', 'blocked', 'attested', 'skipped', 'stopped']);
const directAction = z.strictObject({
  action: z.literal('harness_private_handoff'),
  requestId: z.uuid(),
  decision: z.union([directDecisions, z.literal('feedback')]),
});
const directCardEventSchema = z.object({
  schema: z.literal('2.0'),
  header: cardEventHeader,
  event: z.object({
    operator: z.object({ open_id: z.string().regex(actorIdPattern), tenant_key: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/) }),
    action: z.object({ tag: z.literal('button'), value: directAction, form_value: z.object({ feedback: z.unknown() }).nullish() }),
  }),
});

export function verifyFeishuDirectHandoffCallback(config: FeishuCallbackKeys, headers: Headers, rawBody: string, now = Date.now()) {
  const callback = readFeishuCallback(config, headers, rawBody, now);
  if (!callback || callback.kind === 'challenge') return callback;
  const parsed = directCardEventSchema.safeParse(callback.body);
  if (!parsed.success || parsed.data.header.app_id !== config.appId) return;
  const { operator, action } = parsed.data.event;
  return {
    kind: 'reply' as const, ...action.value, feedback: action.form_value?.feedback,
    operatorOpenId: operator.open_id, tenantKey: operator.tenant_key, eventId: parsed.data.header.event_id,
  };
}

type DirectHandoffState = Pick<HandoffState, 'challenge' | 'operatorControls' | 'reply'>;
type DirectChoice = { decision: z.infer<typeof directDecisions>; label: string };

export function feishuDirectHandoffChoices(handoff: DirectHandoffState): DirectChoice[] {
  if (handoff.challenge === 'manual-verification' || handoff.reply?.decision === 'blocked') return [];
  const review = handoff.challenge === 'assertion-review';
  const choices: DirectChoice[] = [{ decision: 'recheck', label: review ? '继续等' : '重新检查' }];
  if (handoff.reply) return choices;
  if (handoff.operatorControls) {
    if (!review) choices.push({ decision: 'attested', label: '人工确认本步完成' });
    choices.push({ decision: 'skipped', label: '跳过本步' }, { decision: 'stopped', label: '终止本条用例' });
  } else if (!review) choices.push({ decision: 'blocked', label: '无法处理' });
  return choices;
}

type CardBehavior =
  | { type: 'callback'; value: { action: 'harness_handoff'; requestId: string; decision: 'recheck' | 'blocked' } }
  | { type: 'open_url'; default_url: string };
type CardElement = {
  tag: 'div' | 'button';
  text: { tag: 'plain_text'; content: string };
  type?: 'primary' | 'default';
  behaviors?: CardBehavior[];
};

export function feishuHandoffAppCard(notice: FeishuHandoffNotice, adminUrl: string, linkOnly = false) {
  const admin = adminDestination(adminUrl);
  admin.searchParams.set('handoff', notice.requestId);
  admin.hash = 'handoff';
  const review = notice.challenge === 'assertion-review';
  const title = review ? '花火测试需要你确认复核结果' : notice.reminder ? '花火测试仍在等待人工处理' : '花火测试等待人工处理';
  const content = handoffCardText(notice) + (review ? '\n复核后仍未匹配原断言。打开待办并选择继续等、跳过本步或终止本条用例。' : '');
  const button = (label: string, decision: 'recheck' | 'blocked'): CardElement => ({
    tag: 'button', text: { tag: 'plain_text', content: label }, type: decision === 'recheck' ? 'primary' : 'default',
    behaviors: [{ type: 'callback', value: { action: 'harness_handoff', requestId: notice.requestId, decision } }],
  });
  return {
    schema: '2.0',
    header: { title: { tag: 'plain_text', content: title }, template: 'orange' },
    body: {
      elements: [
        { tag: 'div', text: { tag: 'plain_text', content } },
        ...(linkOnly || review ? [] : [button('我已处理，请核对', 'recheck'), button('标记受阻', 'blocked')]),
        { tag: 'button', text: { tag: 'plain_text', content: review ? '查看并确认' : '打开测试后台' },
          type: review ? 'primary' : 'default', behaviors: [{ type: 'open_url', default_url: admin.href }] },
      ] as CardElement[],
    },
  };
}

export function feishuDirectHandoffCard(
  notice: FeishuHandoffNotice, adminUrl: string, controls?: DirectHandoffState, imageKey?: string,
) {
  const card = feishuHandoffAppCard(notice, adminUrl, true);
  const [summary, link] = card.body.elements;
  const plainText = (content: string) => ({ tag: 'plain_text', content });
  const callback = (decision: z.infer<typeof directAction>['decision']) => ({
    type: 'callback', value: { action: 'harness_private_handoff', requestId: notice.requestId, decision },
  });
  const choices = controls ? feishuDirectHandoffChoices(controls) : [];
  const summaryText = choices.length && notice.challenge === 'assertion-review'
    ? plainText(handoffCardText(notice) + '\n复核后仍未匹配原断言。') : summary.text;
  const buttons = choices.map(({ decision, label }, index) => ({
    tag: 'button', text: plainText(String.fromCharCode(65 + index) + ' · ' + label),
    type: decision === 'recheck' ? 'primary' : decision === 'stopped' ? 'danger' : 'default',
    behaviors: [callback(decision)],
    ...(['attested', 'skipped', 'stopped', 'blocked'].includes(decision) ? {
      confirm: { title: plainText(label), text: plainText('确定将此操作应用到当前测试待办？') },
    } : {}),
  }));
  // https://open.feishu.cn/document/feishu-cards/card-json-v2-components/containers/form-container
  const feedback = {
    tag: 'form', name: 'harness_feedback',
    elements: [
      { tag: 'input', name: 'feedback', required: true, max_length: 400, placeholder: plainText('描述手机上的现象，勿填写密码或验证码') },
      { tag: 'button', name: 'submit_feedback', form_action_type: 'submit', type: 'default',
        text: plainText('提交反馈'), behaviors: [callback('feedback')] },
    ],
  };
  return {
    ...card,
    config: { enable_forward: false },
    body: { elements: [
      { ...summary, text: summaryText },
      ...(imageKey ? [{ tag: 'img', img_key: imageKey, alt: plainText('本次复核截图'), preview: true }] : []),
      ...buttons,
      ...(choices.length ? [feedback] : []),
      link,
    ] },
  };
}
