import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startAdminSession } from '../src/cloud/admin-auth.js';
import { harnessRoutes } from '../src/cloud/routes.js';
import { ownerId } from '../src/dev/contracts.js';
import { apiPrefix } from '../src/shared/protocol.js';

const origin = 'http://127.0.0.1:4111';
const path = apiPrefix + '/dev/diagnostics';
const key = 'test-only-signing-key-for-development-tasks';
const payload = JSON.stringify({
  title: '同步异常', summary: '重启后暂停状态丢失', acceptance: ['保持暂停'],
  repositories: ['app'], owner: ownerId('tenant/ou_alice'), source: 'a'.repeat(64), environment: 'test',
});
function sign(body: string, timestamp = String(Date.now())) {
  const hash = createHash('sha256').update(body).digest('hex');
  const signature = createHmac('sha256', key).update(['POST', path, timestamp, hash].join('\n')).digest('hex');
  return { 'x-dev-signature': signature, 'x-dev-timestamp': timestamp };
}
async function call(routePath: string, headers: Record<string, string>, body?: string, id?: string) {
  const route = harnessRoutes.find(r => r.path === apiPrefix + routePath && r.method === (body ? 'POST' : 'GET'));
  assert.ok(route && 'handler' in route);
  const raw = new Request(origin + apiPrefix + routePath.replace(':id', id ?? ''), { headers, method: body ? 'POST' : 'GET', body });
  const response = await route.handler({ req: { raw, param: () => id } } as never, async () => {});
  assert.ok(response instanceof Response);
  return response;
}

test('signed diagnostic import is idempotent and only the authenticated owner can approve', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dev-routes-'));
  t.after(() => rmSync(dir, { recursive: true }));
  Object.assign(process.env, {
    HARNESS_DB_PATH: join(dir, 'test.sqlite'), HARNESS_DEV_ENABLED: 'true', HARNESS_DEV_SIGNING_KEY: key,
    HUAHUO_AUTH_URL: origin, HUAHUO_AUTH_PUBLIC_ORIGIN: origin, HARNESS_ADMIN_ORIGIN: origin,
    HUAHUO_AUTH_CLIENT_SECRET: 'local-test-auth-client-secret-0123456789', HUAHUO_AUTH_ENVIRONMENT: 'test',
  });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ roleKey: 'access', environment: 'test' }));
  function headers(openId: string) {
    const cookie = startAdminSession(new Request(origin), new URL(origin), 'test', { tenantKey: 'tenant', openId });
    return { cookie: cookie.split(';')[0], origin };
  }
  const submit = (auth: Record<string, string>, body = payload) => call('/dev/diagnostics', auth, body);
  assert.equal((await submit({})).status, 401);
  assert.equal((await submit(sign(payload, String(Date.now() - 61_000)))).status, 401);
  assert.equal((await submit(sign(payload), payload + ' ')).status, 401);
  const result = await submit(sign(payload));
  assert.equal(result.status, 200);
  const { taskId } = await result.json();
  assert.equal((await (await submit(sign(payload))).json()).taskId, taskId);
  const approve = (auth: Record<string, string>) => call('/dev/tasks/:id/approve', auth, '{}', taskId);
  assert.equal((await approve(headers('ou_bob'))).status, 404);
  const alice = headers('ou_alice');
  assert.equal((await approve({ ...alice, origin: 'https://untrusted.invalid' })).status, 403);
  const before = await (await call('/dev/tasks/:id', alice, undefined, taskId)).json();
  assert.equal(before.task.status, 'awaiting-approval');
  assert.equal(before.task.report, undefined);
  const approved = await approve(alice);
  assert.equal(approved.status, 200);
  assert.equal((await approved.json()).task.status, 'completed');
  assert.equal((await approve(alice)).status, 409);
});
