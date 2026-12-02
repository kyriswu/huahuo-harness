import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { apiPrefix } from '../shared/protocol.js';

import type { FeishuSubject } from './feishu-login.js';

const deriveKey = promisify<string, Buffer, number, Buffer>(scrypt);
const passwordHashFormat = /^((?:[0-9a-f]{2}){16,64}):([0-9a-f]{128})$/i;
function cookieName() {
  const environment = process.env.HUAHUO_AUTH_ENVIRONMENT;
  return environment && /^[A-Za-z0-9_-]{1,128}$/.test(environment)
    ? 'harness_admin_session.' + environment : 'harness_admin_session';
}
const sessionTokenFormat = /^[A-Za-z0-9_-]{43}$/;
const sessionSeconds = 8 * 60 * 60;
const sessionLimit = 128;
const sessions = new Map<string, { expires: number; name?: string; subject?: FeishuSubject }>();
const attemptWindowMs = 60_000;
const attemptLimit = 10;
const attempts: number[] = [];
let activeVerifications = 0;

export function browserMutationOrigin(request: Request): URL | null {
  const value = request.headers.get('origin');
  const origin = value && URL.parse(value);
  if (!origin || origin.origin !== value) return null;
  const isHttps = origin.protocol === 'https:';
  const isLoopbackHttp = origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname);
  if (!isHttps && !isLoopbackHttp) return null;

  const site = request.headers.get('sec-fetch-site');
  if (site !== null && site !== 'same-origin') return null;
  const target = new URL(request.url);
  if (target.origin === origin.origin) return origin;
  if (!isHttps || target.protocol !== 'http:') return null;

  // Fetch Metadata reflects the public URL even when a TLS proxy rewrites Host.
  if (site === 'same-origin') return origin;
  // Clients without Fetch Metadata can use a TLS proxy that preserves Host.
  if (target.host === origin.host && request.headers.get('x-forwarded-proto') === 'https') return origin;
  return null;
}

type Verification =
  | { status: 'accepted' | 'invalid' | 'unavailable' }
  | { status: 'limited'; retryAfter: number };

export async function verifyAdminCredentials(username: string, password: string): Promise<Verification> {
  const settings = passwordHashFormat.exec(process.env.HARNESS_ADMIN_PASSWORD_HASH ?? '');
  if (!settings) return { status: 'unavailable' };

  // There is one account. Throttle all attempts without trusting client IP headers.
  const now = performance.now();
  while (attempts.length && attempts[0] <= now - attemptWindowMs) attempts.shift();
  if (attempts.length === attemptLimit) {
    return { status: 'limited', retryAfter: Math.ceil((attempts[0] + attemptWindowMs - now) / 1_000) };
  }
  if (activeVerifications >= 2) return { status: 'limited', retryAfter: 1 };
  attempts.push(now);
  activeVerifications += 1;

  try {
    const [, salt, expectedKey] = settings;
    const key = await deriveKey(password, Buffer.from(salt, 'hex'), 64);
    const usernameDigest = (value: string) => createHash('sha256').update(value).digest();
    const usernameMatches = timingSafeEqual(usernameDigest(username), usernameDigest(process.env.HARNESS_ADMIN_USERNAME || 'admin'));
    const passwordMatches = timingSafeEqual(key, Buffer.from(expectedKey, 'hex'));
    return { status: usernameMatches && passwordMatches ? 'accepted' : 'invalid' };
  } finally {
    activeVerifications -= 1;
  }
}

function readSessionToken(request: Request) {
  const cookies = request.headers.get('cookie')?.split(';') ?? [];
  const prefix = cookieName() + '=';
  let token: string | undefined;
  for (const cookie of cookies) {
    const entry = cookie.trim();
    if (!entry.startsWith(prefix)) continue;
    const value = entry.slice(prefix.length);
    if (token || !sessionTokenFormat.test(value)) return undefined;
    token = value;
  }
  return token;
}

export function adminSession(request: Request) {
  const token = readSessionToken(request);
  if (!token) return;
  const session = sessions.get(token);
  if (!session) return;
  if (session.expires > Date.now()) return session;
  sessions.delete(token);
}

export function hasAdminSession(request: Request) {
  return Boolean(adminSession(request));
}

function sessionCookie(token: string, maxAge: number, origin: URL) {
  const secure = origin.protocol === 'https:' ? '; Secure' : '';
  return `${cookieName()}=${token}; Path=${apiPrefix}; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${secure}`;
}

function revokeSession(request: Request) {
  const token = readSessionToken(request);
  if (token) sessions.delete(token);
}

export function startAdminSession(request: Request, origin: URL, name?: string, subject?: FeishuSubject) {
  revokeSession(request);
  const now = Date.now();
  for (const [token, { expires }] of sessions) {
    if (expires <= now) sessions.delete(token);
  }
  if (sessions.size === sessionLimit) {
    const oldest = sessions.keys().next().value;
    if (oldest !== undefined) sessions.delete(oldest);
  }
  const token = randomBytes(32).toString('base64url');
  sessions.set(token, { expires: now + sessionSeconds * 1_000, name, subject });
  return sessionCookie(token, sessionSeconds, origin);
}

export function endAdminSession(request: Request, origin: URL) {
  revokeSession(request);
  return sessionCookie('', 0, origin);
}
