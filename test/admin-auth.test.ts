import assert from 'node:assert/strict';
import { randomBytes, scryptSync } from 'node:crypto';
import { test } from 'node:test';
import { harnessRoutes } from '../src/cloud/routes.js';
import { apiPrefix } from '../src/shared/protocol.js';

const localOrigin = 'http://127.0.0.1:4111';
const publicOrigin = 'https://harness.example';

async function request(
  method: 'GET' | 'POST', path: string,
  options: { base?: string; headers?: Record<string, string>; body?: unknown; id?: string } = {},
) {
  const route = harnessRoutes.find((entry) => entry.method === method && entry.path === apiPrefix + path);
  assert.ok(route && 'handler' in route, method + ' ' + path);
  const raw = new Request((options.base ?? localOrigin) + apiPrefix + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...options.headers },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const response = await route.handler({ req: { raw, param: () => options.id } } as never, async () => {});
  assert.ok(response instanceof Response);
  return response;
}

function cookieFrom(response: Response) {
  const cookie = response.headers.get('set-cookie');
  assert.ok(cookie);
  return { attributes: cookie, value: cookie.split(';')[0] };
}

test('admin login creates a revocable operator session and runner routes still require their own bearer', async (t) => {
  const password = randomBytes(24).toString('base64url');
  const salt = randomBytes(16);
  const operator = randomBytes(32).toString('hex');
  const runner = randomBytes(32).toString('hex');
  const env = {
    HARNESS_ADMIN_USERNAME: 'test-operator',
    HARNESS_ADMIN_PASSWORD_HASH: salt.toString('hex') + ':' + scryptSync(password, salt, 64).toString('hex'),
    HARNESS_OPERATOR_TOKEN: operator,
    HARNESS_RUNNER_TOKEN: runner,
  };
  const previous = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  const body = { username: env.HARNESS_ADMIN_USERNAME, password };
  const origin = { Origin: localOrigin };
  const untrusted = { Origin: 'http://localhost:4111' };
  assert.deepEqual(await (await request('GET', '/session')).json(), { authenticated: false });
  assert.equal((await request('POST', '/session/login', { headers: untrusted, body })).status, 403);
  assert.equal((await request('POST', '/session/login', {
    headers: origin, body: { ...body, password: 'incorrect-test-password' },
  })).status, 401);
  assert.equal((await request('POST', '/session/login', {
    headers: origin, body: { ...body, username: 'unknown-test-user' },
  })).status, 401);

  const signIn = await request('POST', '/session/login', { headers: origin, body });
  assert.equal(signIn.status, 200);
  assert.deepEqual(await signIn.json(), { authenticated: true });
  assert.equal(signIn.headers.get('cache-control'), 'no-store');
  const { attributes, value } = cookieFrom(signIn);
  assert.match(attributes, /; HttpOnly/);
  assert.match(attributes, /; SameSite=Strict/);
  assert.doesNotMatch(attributes, /; Secure/);
  const cookie = { Cookie: value };
  assert.deepEqual(await (await request('GET', '/session', { headers: cookie })).json(), { authenticated: true });
  assert.equal((await request('GET', '/runs/:id', { id: '!' })).status, 401);
  assert.equal((await request('GET', '/runs/:id', { headers: cookie, id: '!' })).status, 400);
  assert.equal((await request('POST', '/devices/:id/prepare', { headers: cookie, body: {}, id: '!' })).status, 403);
  assert.equal((await request('POST', '/devices/:id/prepare', {
    headers: { ...cookie, ...untrusted }, body: {}, id: '!',
  })).status, 403);
  assert.equal((await request('POST', '/devices/:id/prepare', {
    headers: { ...cookie, ...origin }, body: {}, id: '!',
  })).status, 400);
  assert.equal((await request('POST', '/devices/:id/prepare', {
    headers: { Authorization: 'Bearer ' + operator }, body: {}, id: '!',
  })).status, 400);
  assert.equal((await request('POST', '/runner/claim', { headers: { ...cookie, ...origin }, body: {} })).status, 401);
  assert.equal((await request('POST', '/runner/claim', {
    headers: { Authorization: 'Bearer ' + runner }, body: {},
  })).status, 400);

  assert.equal((await request('POST', '/session/logout', { headers: { ...cookie, ...untrusted }, body: {} })).status, 403);
  const signOut = await request('POST', '/session/logout', { headers: { ...cookie, ...origin }, body: {} });
  assert.deepEqual(await signOut.json(), { authenticated: false });
  assert.match(cookieFrom(signOut).attributes, /; Max-Age=0/);
  assert.deepEqual(await (await request('GET', '/session', { headers: cookie })).json(), { authenticated: false });
  assert.equal((await request('GET', '/runs/:id', { headers: cookie, id: '!' })).status, 401);

  const proxy = 'http://cloud:4111';
  delete process.env.HARNESS_ADMIN_USERNAME;
  const defaultAccount = { ...body, username: 'admin' };
  assert.equal((await request('POST', '/session/login', {
    base: proxy, headers: { Origin: publicOrigin, 'Sec-Fetch-Site': 'same-site' }, body: defaultAccount,
  })).status, 403);
  const proxiedSignIn = await request('POST', '/session/login', {
    base: proxy, headers: { Origin: publicOrigin, 'Sec-Fetch-Site': 'same-origin' }, body: defaultAccount,
  });
  assert.equal(proxiedSignIn.status, 200);
  const proxiedCookie = cookieFrom(proxiedSignIn);
  assert.match(proxiedCookie.attributes, /; Secure/);

  let throttled: Response | undefined;
  for (let i = 0; i < 10; i += 1) {
    const failed = await request('POST', '/session/login', {
      headers: origin, body: { ...defaultAccount, password: 'incorrect-test-password' },
    });
    if (failed.status === 429) {
      throttled = failed;
      break;
    }
    assert.equal(failed.status, 401);
  }
  assert.ok(throttled);
  assert.ok(Number(throttled.headers.get('retry-after')) > 0);

  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.timers.tick(8 * 60 * 60 * 1000);
  assert.deepEqual(await (await request('GET', '/session', {
    headers: { Cookie: proxiedCookie.value },
  })).json(), { authenticated: false });
});
