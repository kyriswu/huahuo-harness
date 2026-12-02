import type { Job } from '../shared/protocol.js';

// Keep product copy and fixture labels such as “03 号硬件”. Omit contact details,
// credentials and private document URLs from text sent to the runtime model.
export function modelSafeText(value: string): string {
  return value
    .replace(/https?:\/\/[^\s，。；）<>]+/gi, '［链接已隐藏］')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '［邮箱已隐藏］')
    .replace(/(?:\+?86[ -]?)?1[3-9]\d{9}|(?<!\d)\+\d[\d(). -]{6,}\d|\b\d{10,}\b/g, '［号码已隐藏］')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+|\bsk-[A-Za-z0-9_-]{8,}/gi, '［凭据已隐藏］')
    .replace(/((?:验证码|密码|口令|密钥|令牌|账号|账户|OTP|passcode|password|token|api[ _-]?key|account(?:[ _-]?id)?)\s*[:：=]\s*)[^\s；，。;,]+/gi, '$1［已隐藏］')
    .replace(/((?:密码|口令|密钥|令牌|password|passcode|token|api[ _-]?key)\s*(?:为|是|\bis\b)\s*)[A-Za-z0-9][^\s；，。;,]*/gi, '$1［已隐藏］')
    .replace(/((?:验证码|密码|口令|OTP|passcode)\s*(?:为|是|is)?\s*)\d{4,8}(?!\d)/gi, '$1［已隐藏］');
}

export function modelBusinessContext(context?: Job['businessContext']) {
  if (!context) return;
  return {
    goal: modelSafeText(context.goal), passCondition: modelSafeText(context.passCondition),
    rules: context.rules.map(({ source, text }) => ({ source: modelSafeText(source), text: modelSafeText(text) })),
  };
}
