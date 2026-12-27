import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { harnessRoutes } from '../src/cloud/routes.js';
import { apiPrefix } from '../src/shared/protocol.js';

test('Feishu callback requires the initiating browser and enforces binary login access throughout a session', async t => {
  const env = { HUAHUO_AUTH_URL: 'http://huahuo-auth:8080', HUAHUO_AUTH_PUBLIC_ORIGIN: 'https://auth.example',
    HUAHUO_AUTH_CLIENT_SECRET: randomBytes(32).toString('hex'), HUAHUO_AUTH_ENVIRONMENT: 'test', HARNESS_ADMIN_ORIGIN: 'https://harness.example' };
  const previous = new Map(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(() => { for (const [k,v] of previous) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  const ticket = randomBytes(32).toString('base64url');
  let challenge = '', redeemed = false, grant = 'access';
  t.mock.method(globalThis, 'fetch', async (url: string, opts: RequestInit) => {
    const h = new Headers(opts.headers), body = JSON.parse(String(opts.body));
    assert.equal(h.get('x-auth-client'), 'huahuo-harness');
    assert.equal(h.get('x-auth-environment'), 'test');
    assert.equal(h.get('authorization'), 'Bearer ' + env.HUAHUO_AUTH_CLIENT_SECRET);
    if (url.endsWith('/flows')) { challenge = body.challenge; return Response.json({ flow: ticket }); }
    if (url.endsWith('/access')) {
      assert.deepEqual(body, { tenantKey: 'test_org', openId: 'ou_test' });
      return grant ? Response.json({ roleKey: grant, environment: 'test' }) : new Response(null, { status: 403 });
    }
    assert.equal(body.ticket, ticket);
    if (redeemed || createHash('sha256').update(body.verifier).digest('base64url') !== challenge) return new Response(null, { status: 401 });
    redeemed = true;
    return Response.json({ tenantKey: 'test_org', openId: 'ou_test', roleKey: 'access', name: '测试成员', method: 'oauth', environment: 'test' });
  });
  async function route(path: string, cookie = '', method: 'GET' | 'POST' = 'GET', headers: Record<string, string> = {}) {
    const r = harnessRoutes.find(x => x.method === method && x.path === apiPrefix + path.split('?')[0]);
    assert.ok(r && 'handler' in r);
    const raw = new Request('https://harness.example' + apiPrefix + path, { method, headers: { Cookie: cookie, Origin: 'https://harness.example', ...headers } });
    const res = await r.handler({ req: { raw } } as never, async () => {});
    assert.ok(res instanceof Response); return res;
  }
  assert.equal((await route('/session/login', '', 'POST')).status, 403);
  const start = await route('/session/feishu/start');
  assert.equal(start.headers.get('location'), 'https://auth.example/login?flow=' + ticket);
  const proofCookie = start.headers.getSetCookie()[0];
  assert.match(proofCookie, /^hh_feishu_huahuo_harness\.test=/);
  assert.match(proofCookie, /HttpOnly; SameSite=Lax; Max-Age=600; Secure/);
  const callback = '/session/feishu/callback?ticket=' + ticket;
  assert.equal((await route(callback)).headers.get('location'), '/admin?sso=failed');
  assert.equal((await route(callback, proofCookie.split(';')[0].replace('.test=', '.other='))).headers.get('location'), '/admin?sso=failed');
  const signed = await route(callback, proofCookie.split(';')[0]);
  assert.equal(signed.headers.get('location'), '/admin?sso=ok');
  const session = signed.headers.getSetCookie().find(v => v.startsWith('harness_admin_session.test='));
  assert.ok(session); assert.match(session, /SameSite=Strict; Secure/);
  assert.deepEqual(await (await route('/session', session.split(';')[0])).json(), { authenticated: true, promotionsEnabled: true, feishu: true, loginOrigin: 'https://harness.example', ssoSignOutUrl: 'https://auth.example/login/logout', name: '测试成员' });
  assert.equal((await route(callback, proofCookie.split(';')[0])).headers.get('location'), '/admin?sso=failed');
  assert.equal((await route('/runner/claim', session.split(';')[0], 'POST')).status, 401);
  const cookie = session.split(';')[0];
  const catalogHeaders = { 'X-Auth-Client': 'huahuo-harness', 'X-Auth-Environment': 'test',
    Authorization: 'Bearer ' + createHmac('sha256', env.HUAHUO_AUTH_CLIENT_SECRET).update('huahuo-auth/role-catalog/v1').digest('base64url') };
  assert.equal((await route('/roles', cookie)).status, 401);
  const catalog = await route('/roles', '', 'GET', catalogHeaders);
  assert.deepEqual(await catalog.json(), { roles: [{ key: 'access', name: '允许登录' }] });
  for (const invalid of ['', 'viewer', 'operator']) {
    grant = invalid;
    assert.equal((await (await route('/session', cookie)).json()).accessDenied, true);
    assert.equal((await route('/devices', cookie)).status, 403);
    assert.equal((await route('/devices/:id/prepare', cookie, 'POST')).status, 403);
  }
  grant = 'access';
  assert.equal((await (await route('/session', cookie)).json()).authenticated, true);
  const signedOut = await route('/session/logout', session.split(';')[0], 'POST');
  assert.equal(signedOut.status, 200);
  assert.equal((await (await route('/session', session.split(';')[0])).json()).authenticated, false);
});
