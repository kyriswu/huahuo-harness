import { createHash } from 'node:crypto';
import { feishuDirectHandoffCard, feishuHandoffAppCard, feishuHandoffCallbackConfigFromEnv, type FeishuHandoffDetails, type FeishuHandoffNotice } from './feishu-handoff.js';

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

class FeishuAppError extends Error {
  constructor(readonly imageRejected: boolean) {
    super('Feishu app-bot call failed.');
  }
}

export async function notifyFeishuAppHandoff(
  config: { appId: string; appSecret: string; adminUrl: string; chatId?: string }, notice: FeishuHandoffNotice,
  send: typeof fetch = fetch, current: () => boolean = () => true, openId?: string,
  direct?: { controls?: Parameters<typeof feishuDirectHandoffCard>[2]; screenshot?: string; details?: FeishuHandoffDetails },
) {
  const receiveId = openId ?? config.chatId;
  if (!receiveId) throw new Error('Feishu app-bot recipient is unavailable.');
  const post = async (endpoint: string, data: object, token?: string) => {
    const multipart = data instanceof FormData;
    const response = await send(new URL('/open-apis/' + endpoint, 'https://open.feishu.cn'), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5_000),
      headers: { ...(multipart ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: multipart ? data : JSON.stringify(data),
    });
    const result = await response.json();
    if (!response.ok || result?.code !== 0) {
      const imageRejected = result?.code === 200570
        || (result?.code === 230099 && typeof result.msg === 'string' && /\bErrCode:\s*200570\b/.test(result.msg));
      throw new FeishuAppError(imageRejected);
    }
    return result;
  };
  const { tenant_access_token: token } = await post('auth/v3/tenant_access_token/internal', {
    app_id: config.appId, app_secret: config.appSecret,
  });
  if (typeof token !== 'string' || !/^\S{1,4096}$/.test(token)) throw new Error('Feishu app-bot token is unavailable.');
  if (!current()) return false;
  let imageKey: string | undefined;
  const screenshot = openId && notice.challenge === 'assertion-review' ? direct?.screenshot : undefined;
  if (screenshot && screenshot.length <= 5_500_000) {
    const png = Buffer.from(screenshot, 'base64');
    if (png.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
      const form = new FormData();
      form.set('image_type', 'message');
      form.set('image', new Blob([png], { type: 'image/png' }), 'assertion-review.png');
      try {
        const { data } = await post('im/v1/images', form, token);
        const key = data?.image_key;
        if (typeof key === 'string' && /^img_[A-Za-z0-9_-]{1,160}$/.test(key)) imageKey = key;
      } catch {
        console.warn('Feishu could not upload the assertion-review screenshot.');
      }
    }
  }
  if (!current()) return false;
  // Each reminder has its own delivery UUID. Actions always reference the original handoff.
  let messageId = notice.requestId;
  if (notice.reminder) {
    const hash = createHash('sha256').update(notice.requestId + '/reminder/' + (notice.reminderCount ?? 1)).digest('hex');
    messageId = `${hash.slice(0,8)}-${hash.slice(8,12)}-8${hash.slice(13,16)}-a${hash.slice(17,20)}-${hash.slice(20,32)}`;
  }
  const sendCard = (key?: string) => {
    const card = openId
      ? feishuDirectHandoffCard(notice, config.adminUrl, direct?.controls, key, direct?.details)
      : feishuHandoffAppCard(notice, config.adminUrl);
    return post('im/v1/messages?receive_id_type=' + (openId ? 'open_id' : 'chat_id'), {
      receive_id: receiveId, msg_type: 'interactive', content: JSON.stringify(card), uuid: messageId,
    }, token);
  };
  try {
    await sendCard(imageKey);
  } catch (error) {
    // Feishu rejected the image key before creating a message. Retry the same notice without it.
    if (!imageKey || !(error instanceof FeishuAppError) || !error.imageRejected) throw error;
    if (!current()) return false;
    await sendCard();
  }
  return true;
}
