import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { TaskError } from '../../dev/store.js';
import { apiPrefix } from '../../shared/protocol.js';
import { adminSession } from '../admin-auth.js';
import { verifyOwner } from './github.js';

type Session = NonNullable<ReturnType<typeof adminSession>>;
const pending = new WeakMap<Session, { verifier: string; state: string; expires: number }>();
const owners = new WeakMap<Session, { token: string; expires: number }>();
const attempts = new Map<string, number>();
const opaque = () => randomBytes(32).toString('base64url');
const denial = () => new TaskError(403, '请在当前 Harness 会话中验证仓库 Owner 身份。');
const callback = (origin: string) => origin + apiPrefix + '/promotions/callback';

export function configured() {
  return Boolean(process.env.HARNESS_PROMOTION_CLIENT_ID && process.env.HARNESS_PROMOTION_CLIENT_SECRET);
}
export function ownerToken(session: Session) {
  const item = owners.get(session);
  if (item && Date.now() < item.expires && Date.now() < session.expires) return item.token;
  owners.delete(session);
}
export function requireOwner(session: Session) {
  const token = ownerToken(session);
  if (!token) throw denial();
  return token;
}
export function revoke(session: Session) {
  pending.delete(session);
  owners.delete(session);
}

export function authorize(session: Session, origin: string) {
  if (!configured()) throw new TaskError(503, '尚未配置 GitHub 用户授权。');
  const now = Date.now();
  for (const [actor, deadline] of attempts) if (deadline < now) attempts.delete(actor);
  if (!session.subject) throw denial();
  const actor = JSON.stringify([session.subject.tenantKey, session.subject.openId]);
  if (attempts.has(actor) || attempts.size > 256) throw new TaskError(429, '请稍后重新验证。');
  attempts.set(actor, now + 5000);
  revoke(session);
  const verifier = opaque(), state = opaque();
  pending.set(session, { verifier, state, expires: now + 5 * 60_000 });
  const params = new URLSearchParams({ client_id: process.env.HARNESS_PROMOTION_CLIENT_ID!,
    redirect_uri: callback(origin), state, allow_signup: 'false', code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url') });
  return { url: 'https://github.com/login/oauth/authorize?' + params };
}

export const codeSchema = z.strictObject({
  code: z.string().regex(/^[a-zA-Z0-9_-]{8,256}$/), state: z.string().regex(/^[a-zA-Z0-9_-]{43}$/),
});
export async function connect(session: Session, origin: string, input: z.infer<typeof codeSchema>) {
  const entry = pending.get(session);
  if (!configured() || !entry || entry.expires < Date.now() || input.state !== entry.state) throw denial();
  pending.delete(session);
  const response = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: process.env.HARNESS_PROMOTION_CLIENT_ID,
      client_secret: process.env.HARNESS_PROMOTION_CLIENT_SECRET, redirect_uri: callback(origin),
      code: input.code, code_verifier: entry.verifier }),
    redirect: 'error', signal: AbortSignal.timeout(12_000),
  }).catch(() => null);
  if (!response?.ok) throw new TaskError(503, 'GitHub 授权服务暂不可用，请稍后重试。');
  const grant = z.object({ access_token: z.string().min(16).max(512), expires_in: z.number().positive().optional() })
    .safeParse(await response.json());
  if (!grant.success) throw denial();
  await verifyOwner(grant.data.access_token);
  // No refresh tokens, browser storage, shared operator tokens or persisted GitHub sessions.
  owners.set(session, { token: grant.data.access_token,
    expires: Math.min(session.expires, Date.now() + Math.min(1800, grant.data.expires_in ?? 1800) * 1000) });
}

// The existing Strict session cookie is not sent on a cross-site redirect.
// Finish on a same-origin POST, with the original browser session and single-use PKCE state.
export function callbackPage() {
  const nonce = opaque();
  return new Response(`<!doctype html><html lang="zh-CN"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>验证仓库 Owner · 花火 Harness</title><p role="status">正在核对 GitHub 身份…</p>
    <a href="/admin#releases/merges">返回发布管理</a>
    <script nonce="${nonce}">
      const params = new URLSearchParams(location.search);
      history.replaceState(null, '', location.pathname);
      async function finish() {
        if (!params.get('code') || !params.get('state')) return 'GitHub 授权已取消。';
        const result = await fetch('${apiPrefix}/promotions/connect', { method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({code: params.get('code'), state: params.get('state')}) });
        if (result.ok) { location.replace('/admin#releases/merges'); return '验证成功。'; }
        if (result.status === 401) return '请先登录 Harness，再重新验证 GitHub。';
        return (await result.json()).error || '验证失败，请返回重试。';
      }
      finish().catch(() => '验证未完成，请返回重试。').then(message => {
        document.querySelector('p').textContent = message;
      });
    </script></html>`, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': `default-src 'none'; base-uri 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'` } });
}
