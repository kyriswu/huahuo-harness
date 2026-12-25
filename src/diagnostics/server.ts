import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { environment, planInput, reportInput, type Environment } from './protocol.ts';
import { plan, type Classifier } from './planner.ts';
import { answer } from './report.ts';

import { chatInput, reply, searchInput, searchTerms, type LogChat } from './chat.ts';

import { publicWebInput, type PublicWebReader } from './public-web.ts';
import { analyzeEvidence, evidenceInput } from './evidence.ts';
import { investigationInput, imageInput, type Investigator } from './investigation.ts';

const maxBody = 128 * 1024;
const signatureWindowMs = 60_000;
const routes = { evidence: '/v1/diagnostics/evidence', web: '/v1/diagnostics/web', step: '/v1/diagnostics/step', image: '/v1/diagnostics/image', plan: '/v1/diagnostics/plan', report: '/v1/diagnostics/report', chat: '/v1/diagnostics/chat', search: '/v1/diagnostics/search' } as const;
type Keys = Partial<Record<Environment, string>>;

export function loadKeys(env = process.env): Keys {
  const keys = { test: env.DIAGNOSTICS_TEST_SIGNING_KEY, production: env.DIAGNOSTICS_PRODUCTION_SIGNING_KEY };
  const values = Object.values(keys).filter((key): key is string => key !== undefined);
  if (!values.length || values.some(key => !/^\S{32,256}$/.test(key)) || new Set(values).size !== values.length)
    throw new Error('DIAGNOSTICS_SIGNING_KEYS_INVALID');
  return keys;
}

function json(response: ServerResponse, status: number, body: unknown) {
  if (response.destroyed) return;
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  response.end(JSON.stringify(body));
}

async function readBody(request: IncomingMessage, limit: number) {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += data.length;
    if (size > limit) throw new Error('BODY_TOO_LARGE');
    parts.push(data);
  }
  return Buffer.concat(parts, size);
}

function header(request: IncomingMessage, name: string) {
  const value = request.headers[name];
  return typeof value === 'string' ? value : '';
}

interface SignedRequest {
  env: Environment; timestamp: string; nonce: string; signature: string; key: string;
}

function signedRequest(request: IncomingMessage, keys: Keys, now: number): SignedRequest | undefined {
  const env = environment.safeParse(header(request, 'x-diagnostics-environment'));
  const timestamp = header(request, 'x-diagnostics-timestamp');
  const nonce = header(request, 'x-diagnostics-nonce');
  const signature = header(request, 'x-diagnostics-signature');
  if (!env.success || !/^\d{13}$/.test(timestamp) || Math.abs(now - Number(timestamp)) > signatureWindowMs ||
      !/^[a-f0-9]{32}$/.test(nonce) || !/^[a-f0-9]{64}$/.test(signature)) return;
  const key = keys[env.data];
  if (key) return { env: env.data, timestamp, nonce, signature, key };
}

export function diagnosticServer(keys: Keys, classifier?: Classifier, now = Date.now, chat?: LogChat, agent?: Investigator, web?: PublicWebReader) {
  const seen = new Map<string, number>();
  let active = 0;
  const server = createServer({ requestTimeout: 12_000, headersTimeout: 5000 }, async (request, response) => {
    if (request.method === 'GET' && request.url === '/healthz') {
      json(response, 200, { status: 'ready' }); return;
    }
    if (request.method !== 'POST' || (request.url !== routes.evidence && request.url !== routes.plan && request.url !== routes.report && request.url !== routes.chat && request.url !== routes.search && request.url !== routes.step && request.url !== routes.image && request.url !== routes.web)) {
      json(response, 404, { error: 'NOT_FOUND' }); return;
    }
    const signed = signedRequest(request, keys, now());
    if (!signed) { json(response, 401, { error: 'UNAUTHORIZED' }); return; }
    const limit = request.url === routes.image ? 3_010_000 : request.url === routes.evidence ? 384 * 1024 : request.url === routes.step ? 512_000 : maxBody;
    const size = Number(header(request, 'content-length'));
    if (header(request, 'content-type') !== 'application/json' || !Number.isInteger(size) || size < 2 || size > limit) {
      json(response, 400, { error: 'INVALID_BODY' }); return;
    }
    if (active >= 4) { json(response, 429, { error: 'BUSY' }); return; }
    active++;
    try {
      const bytes = await readBody(request, limit);
      const digest = createHash('sha256').update(bytes).digest('hex');
      const expected = createHmac('sha256', signed.key)
        .update(['POST', request.url, signed.env, signed.timestamp, signed.nonce, digest].join('\n')).digest();
      if (!timingSafeEqual(expected, Buffer.from(signed.signature, 'hex')) ||
          Math.abs(now() - Number(signed.timestamp)) > signatureWindowMs) {
        json(response, 401, { error: 'UNAUTHORIZED' }); return;
      }
      for (const [id, expiry] of seen) if (expiry < now()) seen.delete(id);
      const replay = signed.env + '/' + signed.nonce;
      if (seen.has(replay) || seen.size >= 10_000) {
        json(response, 429, { error: 'REQUEST_REJECTED' }); return;
      }
      seen.set(replay, now() + signatureWindowMs * 2);
      const data: unknown = JSON.parse(bytes.toString('utf8'));
      if (request.url === routes.evidence) {
        if (signed.env !== 'test') { json(response, 403, { error: 'FORBIDDEN' }); return; }
        const parsed = evidenceInput.safeParse(data);
        if (!parsed.success) { json(response, 400, { error: 'INVALID_EVIDENCE' }); return; }
        const controller = new AbortController();
        const close = () => controller.abort();
        response.once('close', close);
        try {
          json(response, 200, { result: await analyzeEvidence(parsed.data, controller.signal) });
        } finally { response.off('close', close); }
      } else if (request.url === routes.web) {
        if (signed.env !== 'test' || !web) { json(response, 503, { error: 'PUBLIC_WEB_UNAVAILABLE' }); return; }
        const parsed = publicWebInput.safeParse(data);
        if (!parsed.success) { json(response, 400, { error: 'INVALID_PUBLIC_WEB' }); return; }
        const controller = new AbortController();
        const close = () => controller.abort();
        response.once('close', close);
        try {
          const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(43_000)]);
          json(response, 200, { result: await web.read(parsed.data, signal) });
        } finally { response.off('close', close); }
      } else if (request.url === routes.step || request.url === routes.image) {
        if (signed.env !== 'test' || !agent) { json(response, 503, { error:'INVESTIGATOR_UNAVAILABLE' }); return; }
        const controller = new AbortController();
        const close = () => controller.abort();
        response.once('close',close);
        const signal = AbortSignal.any([controller.signal,AbortSignal.timeout(55_000)]);
        try {
          const result = request.url === routes.image ? await agent.image(imageInput.parse(data),signal) :
            await agent.step(investigationInput.parse(data),signal);
          json(response,200,result);
        } finally { response.off('close',close); }
      } else if (request.url === routes.plan) {
        const parsed = planInput.safeParse(data);
        if (!parsed.success) { json(response, 400, { error: 'INVALID_PLAN' }); return; }
        json(response, 200, await plan(parsed.data, classifier));
      } else if (request.url === routes.chat || request.url === routes.search) {
        const controller = new AbortController();
        const cancel = () => controller.abort();
        response.once('close', cancel);
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(request.url === routes.chat ? 23_000 : 7500)]);
        try {
          if (request.url === routes.chat) {
            const parsed = chatInput.safeParse(data);
            if (!parsed.success) { json(response, 400, { error: 'INVALID_CHAT' }); return; }
            json(response, 200, await reply(parsed.data, chat, signal));
          } else {
            const parsed = searchInput.safeParse(data);
            if (!parsed.success) { json(response, 400, { error: 'INVALID_SEARCH' }); return; }
            const terms = await chat?.search(parsed.data, signal).catch(() => undefined);
            json(response, 200, searchTerms.safeParse(terms).data ?? { groups: [] });
          }
        } finally { response.removeListener('close', cancel); }
      } else {
        const parsed = reportInput.safeParse(data);
        if (!parsed.success) { json(response, 400, { error: 'INVALID_REPORT' }); return; }
        json(response, 200, answer(parsed.data));
      }
    } catch {
      json(response, 400, { error: 'REQUEST_REJECTED' });
    } finally { active--; }
  });
  server.maxConnections = 32;
  server.setTimeout(65_000, socket => socket.destroy());
  return server;
}
