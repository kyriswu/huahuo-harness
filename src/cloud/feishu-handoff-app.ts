import { createHash } from 'node:crypto';
import { feishuHandoffAppCard, feishuHandoffCallbackConfigFromEnv, type FeishuHandoffNotice } from './feishu-handoff.js';

function adminDestination(value: string | undefined) {
  const admin = URL.parse(value?.trim() || '');
  if (admin?.protocol === 'https:' && !admin.username && !admin.password && !admin.search && !admin.hash && admin.pathname === '/admin') return admin.href;
}

export function feishuHandoffDirectConfigFromEnv(env: NodeJS.ProcessEnv = process.env) {
  const loginAppId = env.HARNESS_FEISHU_LOGIN_APP_ID?.trim();
  const directSecret = env.HARNESS_FEISHU_DIRECT_APP_SECRET?.trim();
  const appId = directSecret ? loginAppId : env.HARNESS_FEISHU_APP_ID?.trim();
  const appSecret = directSecret || env.HARNESS_FEISHU_APP_SECRET?.trim();
  const directAdmin = env.HARNESS_ADMIN_ORIGIN?.replace(/\/$/, '') + '/admin';
  const adminUrl = adminDestination(directSecret ? directAdmin : env.HARNESS_FEISHU_ADMIN_URL);
  if (appId && /^cli_[A-Za-z0-9]{1,120}$/.test(appId) && appId === loginAppId && appSecret && adminUrl) {
    return { appId, appSecret, adminUrl };
  }
}

export function feishuHandoffAppConfigFromEnv(env: NodeJS.ProcessEnv = process.env) {
  const appSecret = env.HARNESS_FEISHU_APP_SECRET?.trim();
  const chatId = env.HARNESS_FEISHU_CHAT_ID?.trim();
  if (!chatId && (!appSecret || feishuHandoffDirectConfigFromEnv(env))) return;
  const callback = feishuHandoffCallbackConfigFromEnv(env);
  const adminUrl = adminDestination(env.HARNESS_FEISHU_ADMIN_URL);
  if (!appSecret || !chatId || !/^oc_[A-Za-z0-9]{1,120}$/.test(chatId) || !callback || !adminUrl) {
    throw new Error('Invalid Feishu app-bot handoff configuration.');
  }
  return { appId: callback.appId, appSecret, chatId, adminUrl };
}

export async function notifyFeishuAppHandoff(
  config: { appId: string; appSecret: string; adminUrl: string; chatId?: string }, notice: FeishuHandoffNotice,
  send: typeof fetch = fetch, current: () => boolean = () => true, openId?: string,
) {
  const receiveId = openId ?? config.chatId;
  if (!receiveId) throw new Error('Feishu app-bot recipient is unavailable.');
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
  if (!current()) return false;
  // Each reminder has its own delivery UUID. Actions always reference the original handoff.
  let messageId = notice.requestId;
  if (notice.reminder) {
    const hash = createHash('sha256').update(notice.requestId + '/reminder/' + (notice.reminderCount ?? 1)).digest('hex');
    messageId = `${hash.slice(0,8)}-${hash.slice(8,12)}-8${hash.slice(13,16)}-a${hash.slice(17,20)}-${hash.slice(20,32)}`;
  }
  await post('im/v1/messages?receive_id_type=' + (openId ? 'open_id' : 'chat_id'), {
    receive_id: receiveId, msg_type: 'interactive',
    content: JSON.stringify(feishuHandoffAppCard(notice, config.adminUrl, Boolean(openId))), uuid: messageId,
  }, token);
  return true;
}
