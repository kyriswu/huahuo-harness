import { createHash } from 'node:crypto';
import { feishuHandoffAppCard, feishuHandoffCallbackConfigFromEnv, type FeishuHandoffNotice } from './feishu-handoff.js';

export function feishuHandoffAppConfigFromEnv(env: NodeJS.ProcessEnv = process.env) {
  const appSecret = env.HARNESS_FEISHU_APP_SECRET?.trim();
  const chatId = env.HARNESS_FEISHU_CHAT_ID?.trim();
  if (!appSecret && !chatId) return;
  const callback = feishuHandoffCallbackConfigFromEnv(env);
  const admin = URL.parse(env.HARNESS_FEISHU_ADMIN_URL?.trim() || '');
  if (!appSecret || !chatId || !/^oc_[A-Za-z0-9]{1,120}$/.test(chatId) || !callback
    || admin?.protocol !== 'https:' || admin.username || admin.password || admin.search || admin.hash || admin.pathname !== '/admin') {
    throw new Error('Invalid Feishu app-bot handoff configuration.');
  }
  return { appId: callback.appId, appSecret, chatId, adminUrl: admin.href };
}

export async function notifyFeishuAppHandoff(
  config: NonNullable<ReturnType<typeof feishuHandoffAppConfigFromEnv>>, notice: FeishuHandoffNotice, send: typeof fetch = fetch, current: () => boolean = () => true,
) {
  const post = async (endpoint: string, data: object, token?: string) => {
    const response = await send(new URL('/open-apis/' + endpoint, 'https://open.feishu.cn'), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5_000),
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: JSON.stringify(data),
    });
    if (!response.ok) throw new Error('Feishu app-bot call failed.');
    const result = await response.json();
    if (result?.code !== 0) throw new Error('Feishu app-bot call failed.');
    return result;
  };
  const { tenant_access_token: token } = await post('auth/v3/tenant_access_token/internal', {
    app_id: config.appId, app_secret: config.appSecret,
  });
  if (typeof token !== 'string' || !/^\S{1,4096}$/.test(token)) throw new Error('Feishu app-bot token is unavailable.');
  if (!current()) return;
  // Each reminder has its own delivery UUID. Actions always reference the original handoff.
  let messageId = notice.requestId;
  if (notice.reminder) {
    const hash = createHash('sha256').update(notice.requestId + '/reminder/' + (notice.reminderCount ?? 1)).digest('hex');
    messageId = `${hash.slice(0,8)}-${hash.slice(8,12)}-8${hash.slice(13,16)}-a${hash.slice(17,20)}-${hash.slice(20,32)}`;
  }
  await post('im/v1/messages?receive_id_type=chat_id', {
    receive_id: config.chatId, msg_type: 'interactive',
    content: JSON.stringify(feishuHandoffAppCard(notice, config.adminUrl)), uuid: messageId,
  }, token);
}
