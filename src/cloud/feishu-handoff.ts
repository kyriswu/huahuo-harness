import { createDecipheriv, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { HandoffState, HumanChallenge } from '../shared/protocol.js';
import { handoffPresentation } from './handoff-presentation.js';
import { modelSafeText } from './model-context.js';

export type FeishuHandoffConfig = { webhookUrl: string; adminUrl: string; webhookSecret?: string };
export type FeishuHandoffNotice = { requestId: string; caseId: string; stepId: string; deviceId: string; deviceModel?: string; expiresAt: number; challenge?: HumanChallenge; reminder?: boolean; reminderCount?: number };
export type FeishuHandoffDetails = { prompt: string; completion?: string; caseTitle?: string; stepNumber?: number; deviceName?: string };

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

function cardLine(value: string | undefined, limit: number) {
  return value && modelSafeText(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').trim().slice(0, limit);
}

function handoffCardText(notice: FeishuHandoffNotice, details?: FeishuHandoffDetails): string {
  const model = cardLine(details?.deviceName || notice.deviceModel, 72);
  const device = cardLine(details?.deviceName, 72) || [model, notice.deviceId.slice(0, 8)].filter(Boolean).join(' · ');
  const presentation = handoffPresentation({
    challenge: notice.challenge, prompt: cardLine(details?.prompt, 540),
  }, cardLine(details?.completion, 220), cardLine(details?.caseTitle, 100) || notice.caseId);
  const step = details?.stepNumber ? '第 ' + details.stepNumber + ' 步' : '步骤 ' + notice.stepId;
  return [
    presentation.instruction,
    ...(presentation.completion ? ['完成时：' + presentation.completion] : []),
    [presentation.caseName, step, device].filter(Boolean).join(' · '),
    '请在 ' + time.format(notice.expiresAt) + ' 前处理（北京时间）',
  ].join('\n');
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

type CallbackRejection =
  'invalid-signature-headers' | 'expired-signature' | 'signature-mismatch' | 'invalid-encrypted-envelope'
  | 'decryption-failed' | 'challenge-token-mismatch' | 'missing-signature' | 'invalid-event-header' | 'invalid-event-time' | 'wrong-app';

const callbackMaxAgeMs = 300_000;

function callbackTimeMs(value: string | undefined) {
  if (!value || !/^(?:\d{10}|\d{13}|\d{16})$/.test(value)) return;
  return Number(value) * 10 ** (13 - value.length);
}

function readFeishuCallback(config: FeishuCallbackKeys, headers: Headers, rawBody: string, now: number,
  report?: (stage: CallbackRejection) => void) {
  const reject = (stage: CallbackRejection) => { report?.(stage); return undefined; };
  const timestamp = headers.get('x-lark-request-timestamp') || '';
  const nonce = headers.get('x-lark-request-nonce') || '';
  const signature = headers.get('x-lark-signature') || '';
  const signed = Boolean(timestamp || nonce || signature);
  const sentAt = callbackTimeMs(timestamp);
  if (signed) {
    if (!/^[\x20-\x7e]{1,512}$/.test(timestamp) || !/^[\x21-\x7e]{1,512}$/.test(nonce) || !/^[a-f0-9]{64}$/i.test(signature)) {
      return reject('invalid-signature-headers');
    }
    if (sentAt !== undefined && Math.abs(now - sentAt) > callbackMaxAgeMs) return reject('expired-signature');
    const digest = createHash('sha256').update(timestamp + nonce + config.encryptKey).update(rawBody).digest();
    if (!timingSafeEqual(Buffer.from(signature, 'hex'), digest)) return reject('signature-mismatch');
  }
  let body: unknown;
  let encryptedBody: unknown;
  try { encryptedBody = JSON.parse(rawBody); }
  catch { return reject('invalid-encrypted-envelope'); }
  const envelope = wrapperSchema.safeParse(encryptedBody);
  if (!envelope.success) return reject('invalid-encrypted-envelope');
  const cipher = Buffer.from(envelope.data.encrypt, 'base64');
  if (cipher.length < 32 || cipher.length % 16 !== 0) return reject('invalid-encrypted-envelope');
  try {
    const key = createHash('sha256').update(config.encryptKey).digest();
    const decipher = createDecipheriv('aes-256-cbc', key, cipher.subarray(0, 16));
    body = JSON.parse(Buffer.concat([decipher.update(cipher.subarray(16)), decipher.final()]).toString('utf8'));
  } catch {
    return reject('decryption-failed');
  }
  const challenge = challengeSchema.safeParse(body);
  if (challenge.success) {
    return timingSafeEqual(createHash('sha256').update(challenge.data.token).digest(), createHash('sha256').update(config.verificationToken).digest())
      ? { kind: 'challenge' as const, challenge: challenge.data.challenge } : reject('challenge-token-mismatch');
  }
  return signed ? { kind: 'event' as const, body, sentAt } : reject('missing-signature');
}

export function verifyFeishuHandoffCallback(config: FeishuCallbackConfig, headers: Headers, rawBody: string, now = Date.now()) {
  const callback = readFeishuCallback(config, headers, rawBody, now);
  if (!callback || callback.kind === 'challenge') return callback;
  if (callback.sentAt === undefined) return;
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
const tenantKey = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const directCardEventSchema = z.object({
  schema: z.literal('2.0'),
  header: cardEventHeader.extend({ tenant_key: tenantKey.nullish(), create_time: z.string().optional() }),
  event: z.unknown(),
});
const directCardActionEvent = z.object({
  operator: z.object({ open_id: z.string().regex(actorIdPattern), tenant_key: tenantKey.nullish() }),
  action: z.object({ tag: z.literal('button'), value: directAction, form_value: z.object({ feedback: z.unknown() }).nullish() }),
});

export function verifyFeishuDirectHandoffCallback(config: FeishuCallbackKeys, headers: Headers, rawBody: string, now = Date.now(),
  report?: (stage: CallbackRejection) => void) {
  const callback = readFeishuCallback(config, headers, rawBody, now, report);
  if (!callback || callback.kind === 'challenge') return callback;
  const parsed = directCardEventSchema.safeParse(callback.body);
  if (!parsed.success) { report?.('invalid-event-header'); return; }
  if (parsed.data.header.app_id !== config.appId) { report?.('wrong-app'); return; }
  // Feishu signs the exact timestamp header as text. Card v2 also includes a
  // signed create_time in microseconds, which keeps the replay window enforced
  // when the transport timestamp is not a numeric epoch.
  const { create_time: created } = parsed.data.header;
  const eventTime = created === undefined ? callback.sentAt : callbackTimeMs(created);
  if (eventTime === undefined) { report?.('invalid-event-time'); return; }
  if (Math.abs(now - eventTime) > callbackMaxAgeMs) { report?.('expired-signature'); return; }
  const data = directCardActionEvent.safeParse(parsed.data.event);
  if (!data.success) return { kind: 'unsupported' as const };
  const { operator, action } = data.data;
  // The SDK marks operator.tenant_key optional. The authenticated event header
  // identifies the tenant when the card callback omits the operator's copy.
  const tenant = operator.tenant_key ?? parsed.data.header.tenant_key;
  if (!tenant) return { kind: 'unsupported' as const };
  return {
    kind: 'reply' as const, ...action.value, feedback: action.form_value?.feedback,
    operatorOpenId: operator.open_id, tenantKey: tenant, eventId: parsed.data.header.event_id,
  };
}

type DirectHandoffState = Pick<HandoffState, 'challenge' | 'operatorControls' | 'reply'>;
type DirectChoice = { decision: z.infer<typeof directDecisions>; label: string };

export function feishuDirectHandoffChoices(handoff: DirectHandoffState): DirectChoice[] {
  return handoffPresentation(handoff).choices.filter(
    (choice): choice is DirectChoice => choice.decision !== 'confirmed',
  );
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
  const content = handoffCardText(notice);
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
  notice: FeishuHandoffNotice, adminUrl: string, controls?: DirectHandoffState, imageKey?: string, details?: FeishuHandoffDetails,
) {
  const card = feishuHandoffAppCard(notice, adminUrl, true);
  const [summary, link] = card.body.elements;
  const plainText = (content: string) => ({ tag: 'plain_text', content });
  const callback = (decision: z.infer<typeof directAction>['decision']) => ({
    type: 'callback', value: { action: 'harness_private_handoff', requestId: notice.requestId, decision },
  });
  const choices = controls ? feishuDirectHandoffChoices(controls) : [];
  const presentation = handoffPresentation(controls ?? { challenge: notice.challenge });
  const buttons = choices.map(({ decision, label }) => ({
    tag: 'button', text: plainText(label),
    type: decision === 'stopped' ? 'danger' : 'default',
    behaviors: [callback(decision)],
    ...(['attested', 'skipped', 'stopped', 'blocked'].includes(decision) ? {
      confirm: { title: plainText(label), text: plainText('确定将此操作应用到当前测试待办？') },
    } : {}),
  }));
  // https://open.feishu.cn/document/feishu-cards/card-json-v2-components/containers/form-container
  const feedback = presentation.feedback && {
    tag: 'form', name: 'harness_feedback',
    elements: [
      { tag: 'div', text: plainText(presentation.feedback.label + ' · ' + presentation.feedback.help) },
      { tag: 'input', name: 'feedback', required: true, max_length: 400, placeholder: plainText(presentation.feedback.placeholder) },
      { tag: 'button', name: 'submit_feedback', form_action_type: 'submit', type: 'default',
        text: plainText('提交反馈'), behaviors: [callback('feedback')] },
    ],
  };
  return {
    ...card,
    header: { ...card.header, title: plainText(notice.reminder ? '仍在等待 · ' + presentation.title : presentation.title) },
    config: { enable_forward: false },
    body: { elements: [
      { ...summary, text: plainText(handoffCardText(notice, details)) },
      ...(imageKey ? [{ tag: 'img', img_key: imageKey, alt: plainText('本次复核截图'), preview: true }] : []),
      { ...link, type: 'primary', text: plainText('打开测试待办') },
      ...buttons,
      ...(choices.length && feedback ? [feedback] : []),
    ] },
  };
}
