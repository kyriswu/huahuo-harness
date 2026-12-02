import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { endAdminSession, startAdminSession } from '../src/cloud/admin-auth.js';
import { harnessRoutes } from '../src/cloud/routes.js';
import { HarnessStore } from '../src/cloud/store.js';
import { apiPrefix, assignmentSchema, batchSchema, protocolVersion } from '../src/shared/protocol.js';

const origin = 'https://harness.example';
async function call(path: string, body?: object, headers: Record<string, string> = {}, id = '') {
  const method = body === undefined ? 'GET' : 'POST';
  const routePath = path === '/healthz' ? path : apiPrefix + path;
  const route = harnessRoutes.find(entry => entry.path === routePath && entry.method === method);
  assert.ok(route && 'handler' in route);
  const request = new Request(origin + routePath.replace(':id', id), { method, headers, body: JSON.stringify(body) });
  const response = await route.handler({ req: { raw: request, param: () => id } } as never, async () => {});
  assert.ok(response instanceof Response);
  return response;
}

test('team approval enrolls two same-named Macs independently and a repeat signup reuses its machine identity', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'harness-enrollment-'));
  const env = {
    HARNESS_DB_PATH: join(directory, 'cloud.sqlite'),
    HARNESS_CHAT_DB_PATH: join(directory, 'chat.sqlite'),
    HARNESS_REPORT_DIR: join(directory, 'reports'),
    HARNESS_OPERATOR_TOKEN: 'o'.repeat(32),
    HARNESS_RUNNER_NODES: '', HARNESS_RUNNER_TOKEN: '',
    HUAHUO_AUTH_URL: 'https://auth.example', HUAHUO_AUTH_PUBLIC_ORIGIN: 'https://auth.example',
    HUAHUO_AUTH_CLIENT_SECRET: 'c'.repeat(32), HUAHUO_AUTH_ENVIRONMENT: 'test',
    HARNESS_ADMIN_ORIGIN: origin,
  };
  const before = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(directory, { recursive: true, force: true });
  });
  let granted = true;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.equal(url, env.HUAHUO_AUTH_URL + '/v1/access');
    return Response.json({ roleKey: granted ? 'access' : '', environment: 'test' });
  });
  const session = startAdminSession(new Request(origin), new URL(origin), '同事',
    { tenantKey: 'test-team', openId: 'test-account' }).split(';')[0]!;
  const headers = { Cookie: session, Origin: origin };
  const bearer = (token: string) => ({ Authorization: 'Bearer ' + token });
  const start = '/runner/enroll/start', details = '/runner/enroll/:id', approve = details + '/approve';
  const signup = async (installationSecret: string) => (await call(start, { installationSecret, name: '研发 Mac' })).json();
  const secretA = randomBytes(32).toString('hex');
  const secretB = randomBytes(32).toString('hex');
  assert.equal((await call('/healthz')).status, 200);
  const [pendingA, repeatedA, pendingB] = await Promise.all([signup(secretA), signup(secretA), signup(secretB)]);
  assert.equal(pendingA.status, 'pending');
  assert.notEqual(pendingB.requestId, pendingA.requestId);
  assert.deepEqual(repeatedA, pendingA);
  assert.equal((await call(start, { installationSecret: secretA, name: '   ' })).status, 400);
  assert.equal((await call(start, { installationSecret: 'bad key', name: 'Mac' })).status, 400);
  assert.equal((await call(start, { installationSecret: secretA, name: 'Mac' }, headers)).status, 403);
  assert.equal((await call(details, undefined, {}, pendingA.requestId)).status, 401);
  assert.equal((await call(approve, {}, bearer(env.HARNESS_OPERATOR_TOKEN), pendingA.requestId)).status, 401);
  const localSession = startAdminSession(new Request(origin), new URL(origin), '本地账号').split(';')[0]!;
  assert.equal((await call(approve, {}, { ...headers, Cookie: localSession }, pendingA.requestId)).status, 401);
  assert.equal((await call(approve, {}, { ...headers, Origin: 'https://another.example' }, pendingA.requestId)).status, 403);
  granted = false;
  assert.equal((await call(approve, {}, headers, pendingA.requestId)).status, 403);
  granted = true;
  const view = await (await call(details, undefined, headers, pendingA.requestId)).json();
  assert.deepEqual(view, { ...pendingA, name: '研发 Mac' });
  assert.equal((await call(approve, {}, headers, 'nonexistent')).status, 410);
  for (const pending of [pendingA, pendingA, pendingB]) {
    const approved = await (await call(approve, {}, headers, pending.requestId)).json();
    assert.deepEqual(approved, { ...pending, name: '研发 Mac', status: 'approved' });
  }
  endAdminSession(new Request(origin, { headers }), new URL(origin));
  assert.equal((await call(approve, {}, headers, pendingA.requestId)).status, 401);
  const a = await signup(secretA), b = await signup(secretB);
  assert.equal(a.status, 'approved');
  assert.equal(b.status, 'approved');
  assert.notEqual(a.nodeId, b.nodeId);
  assert.notEqual(a.token, b.token);
  assert.deepEqual(await signup(secretA), a);
  assert.deepEqual(await (await call('/runner/identity', undefined, bearer(a.token))).json(), { nodeId: a.nodeId });
  assert.equal((await call('/runner/identity', undefined, bearer(secretA))).status, 401);
  const id = 'f'.repeat(64);
  const device = { id, hardwareHash: id, connectionId: 'iphone11', model: 'iPhone 11', platform: 'ios', connection: 'connected', readiness: 'ready' };
  const heartbeat = (nodeId: string, token: string) => call('/runner/heartbeat', { nodeId, protocolVersion, devices: [device] }, bearer(token));
  assert.equal((await heartbeat(a.nodeId, a.token)).status, 200);
  assert.equal((await heartbeat(b.nodeId, a.token)).status, 403);
  const queue = new HarnessStore(env.HARNESS_DB_PATH);
  try {
    queue.enqueueBatch(batchSchema.parse({
      batchId: 'enrolled-mac', title: '绑定后领任务', deviceId: id, platform: 'ios', appId: 'com.example.app',
      cases: [{ caseId: 'home', steps: [{ id: 'home', action: 'assertVisible', target: { using: 'accessibility id', value: '首页' } }] }],
    }));
  } finally { queue.close(); }
  const claim = async (mac: { nodeId: string; token: string }) => (await call('/runner/claim',
    { nodeId: mac.nodeId, protocolVersion, hardwareHashes: [id] }, bearer(mac.token))).json();
  assert.equal((await claim(b)).assignment, null);
  assert.equal(assignmentSchema.parse((await claim(a)).assignment).deviceId, id);

  // A conflicting static configuration must never give a second credential access to an existing runner.
  const legacyToken = 'l'.repeat(32);
  process.env.HARNESS_RUNNER_NODES = JSON.stringify({ [a.nodeId]: legacyToken });
  assert.equal((await call('/runner/identity', undefined, bearer(a.token))).status, 401);
  assert.deepEqual(await (await call('/runner/identity', undefined, bearer(legacyToken))).json(), { nodeId: a.nodeId });
});

test('abandoned approvals expire, refreshed links replace them, and approved credentials survive a server restart', t => {
  const directory = mkdtempSync(join(tmpdir(), 'harness-enrollment-expiry-'));
  const file = join(directory, 'database.sqlite');
  let now = 100;
  let store = new HarnessStore(file, { now: () => now });
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const start = () => store.startRunnerEnrollment('a'.repeat(64), 'Mac');
  const old = start();
  assert.ok(old?.status === 'pending');
  now = old.expiresAt;
  assert.equal(store.approveRunnerEnrollment(old.requestId, 'member'), undefined);
  const next = start();
  assert.ok(next?.status === 'pending');
  assert.notEqual(next.requestId, old.requestId);
  assert.equal(store.runnerEnrollment(old.requestId), undefined);
  assert.equal(store.approveRunnerEnrollment(next.requestId, 'member')?.status, 'approved');
  const approved = start();
  assert.ok(approved?.status === 'approved');
  now += 86_400_000;
  store.close();
  store = new HarnessStore(file, { now: () => now });
  assert.equal(store.runnerEnrollment(next.requestId), undefined);
  assert.deepEqual(start(), approved);
  assert.equal(store.enrolledRunnerNode(approved.token), approved.nodeId);
});

test('unapproved requests are bounded without preventing existing Macs from polling', t => {
  let now = 100;
  const store = new HarnessStore(':memory:', { now: () => now });
  t.after(() => store.close());
  for (let i = 0; i < 256; i++) {
    assert.equal(store.startRunnerEnrollment(i.toString(16).padStart(64, '0'), 'Mac')?.status, 'pending');
  }
  const freshSecret = 'f'.repeat(64);
  assert.equal(store.startRunnerEnrollment(freshSecret, 'Mac'), null);
  const pending = store.startRunnerEnrollment('0'.repeat(64), 'Mac');
  assert.ok(pending?.status === 'pending');
  now = pending.expiresAt;
  assert.equal(store.startRunnerEnrollment(freshSecret, 'Mac')?.status, 'pending');
});

test('reauthorization requires a fresh approval and preserves only a proven installation identity', t => {
  let now = 100;
  const store = new HarnessStore(':memory:', { now: () => now });
  t.after(() => store.close());
  const installation = randomBytes(32).toString('hex'), invalid = 'c'.repeat(64);
  const first = store.startRunnerEnrollment(installation, 'Mac');
  assert.ok(first?.status === 'pending');
  store.approveRunnerEnrollment(first.requestId, 'member');
  const before = store.startRunnerEnrollment(installation, 'Mac');
  assert.ok(before?.status === 'approved');
  const fresh = store.startRunnerEnrollment(installation, 'Mac', invalid);
  assert.ok(fresh?.status === 'pending');
  assert.notEqual(fresh.requestId, first.requestId);
  assert.equal(store.approveRunnerEnrollment(first.requestId, 'member'), undefined);
  assert.equal(store.enrolledRunnerNode(before.token), undefined);
  assert.deepEqual(store.startRunnerEnrollment(installation, 'Mac'), fresh);
  now = fresh.expiresAt;
  const later = store.startRunnerEnrollment(installation, 'Mac', invalid);
  assert.ok(later?.status === 'pending');
  assert.notEqual(later.requestId, fresh.requestId);
  store.approveRunnerEnrollment(later.requestId, 'member');
  const after = store.startRunnerEnrollment(installation, 'Mac', invalid);
  assert.ok(after?.status === 'approved');
  assert.equal(after.nodeId, before.nodeId);
  assert.notEqual(after.token, before.token);
  assert.equal(store.enrolledRunnerNode(after.token), before.nodeId);
  assert.deepEqual(store.startRunnerEnrollment(installation, 'Mac', invalid), after);
  assert.deepEqual(store.startRunnerEnrollment(installation, 'Mac'), after);
  const other = store.startRunnerEnrollment(randomBytes(32).toString('hex'), 'Mac', invalid);
  assert.ok(other?.status === 'pending');
  store.approveRunnerEnrollment(other.requestId, 'member');
  assert.notEqual('mac-' + other.requestId, after.nodeId);
});

test('restarting an unapproved enrollment never preserves a prior node identity', t => {
  let now = 100;
  const store = new HarnessStore(':memory:', { now: () => now });
  t.after(() => store.close());
  const secret = '9'.repeat(64);
  const first = store.startRunnerEnrollment(secret, 'Mac');
  assert.ok(first?.status === 'pending');
  const retried = store.startRunnerEnrollment(secret, 'Mac', '1'.repeat(64));
  assert.ok(retried?.status === 'pending');
  now = retried.expiresAt;
  const next = store.startRunnerEnrollment(secret, 'Mac', '1'.repeat(64));
  assert.ok(next?.status === 'pending');
  assert.notEqual(next.requestId, first.requestId);
  store.approveRunnerEnrollment(next.requestId, 'member');
  const approved = store.startRunnerEnrollment(secret, 'Mac');
  assert.ok(approved?.status === 'approved');
  assert.equal(approved.nodeId, 'mac-' + next.requestId);
});
