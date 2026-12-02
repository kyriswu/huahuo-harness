import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { startAdminSession } from '../src/cloud/admin-auth.js';
import { harnessRoutes } from '../src/cloud/routes.js';
import { apiPrefix, protocolVersion } from '../src/shared/protocol.js';

test('device notifications follow accepted Runner check and screen changes', { timeout: 5000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-device-events-'));
  const nodeId = 'test-mac';
  const runnerToken = 'r'.repeat(32);
  const env = {
    HARNESS_PROJECT_ROOT: dir, HARNESS_DB_PATH: join(dir, 'cloud.sqlite'),
    HARNESS_OPERATOR_TOKEN: 'o'.repeat(32), HARNESS_RUNNER_TOKEN: '',
    HARNESS_RUNNER_NODES: JSON.stringify({ [nodeId]: runnerToken }),
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const origin = new URL('http://127.0.0.1:4111');
  const cookie = startAdminSession(new Request(origin), origin).split(';')[0];
  const controller = new AbortController();
  t.after(() => controller.abort());
  async function call(path: string, init: RequestInit = {}) {
    const route = harnessRoutes.find((entry) => entry.path === apiPrefix + path && entry.method === (init.method ?? 'GET'));
    assert.ok(route && 'handler' in route, path);
    const raw = new Request(new URL(apiPrefix + path, origin), init);
    const response = await route.handler({ req: { raw, param: () => '' } } as never, async () => {});
    assert.ok(response instanceof Response);
    return response;
  }
  function runner(path: string, data: object, inventoryRevision?: number) {
    return call('/runner/' + path, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + runnerToken,
        ...(inventoryRevision === undefined ? {} : { 'X-Harness-Inventory-Revision': String(inventoryRevision) }) },
      body: JSON.stringify({ nodeId, protocolVersion, ...data }),
    });
  }

  assert.equal((await call('/devices/events')).status, 401);
  assert.equal((await call('/devices/events', { headers: { authorization: 'Bearer ' + runnerToken } })).status, 401);
  const stream = await call('/devices/events', { headers: { cookie }, signal: controller.signal });
  assert.match(stream.headers.get('content-type') ?? '', /^text\/event-stream/);
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  assert.match((await reader.read()).value ?? '', /^:/);

  const hardwareHash = 'a'.repeat(64);
  const connectionId = 'test-device';
  const screen = { display: 'on', lock: 'unlocked', keepAwake: 'inactive', observedAt: Date.now() };
  const device = { id: hardwareHash, hardwareHash, connectionId, model: 'Android', platform: 'android',
    connection: 'connected', readiness: 'unverified', verificationPhase: 'checking', screen };
  assert.equal((await runner('heartbeat', { devices: [device] }, 1)).status, 200);
  assert.match((await reader.read()).value ?? '', /^data: \d+\n\n$/);

  const next = reader.read();
  assert.equal((await runner('heartbeat', { devices: [{ ...device, screen: { ...screen, observedAt: screen.observedAt + 1 } }] }, 2)).status, 200);
  const ready = { ...device, readiness: 'ready', verificationPhase: undefined };
  assert.equal((await runner('heartbeat', { devices: [ready] }, 1)).status, 409);
  assert.equal(await Promise.race([next, delay(40, 'silent')]), 'silent');

  assert.equal((await runner('heartbeat', { devices: [ready] }, 3)).status, 200);
  assert.match((await next).value ?? '', /^data: \d+\n\n$/);
  const snapshot = await call('/devices', { headers: { cookie } });
  assert.equal((await snapshot.json()).devices[0].readiness, 'ready');

  const changed = reader.read();
  const locked = { ...screen, display: 'off', lock: 'locked', observedAt: screen.observedAt + 100 };
  assert.deepEqual(await (await runner('device-screen', { hardwareHash, connectionId: 'old-route', screen: locked })).json(), { updated: false });
  assert.equal(await Promise.race([changed, delay(40, 'silent')]), 'silent');
  assert.deepEqual(await (await runner('device-screen', { hardwareHash, connectionId, screen: locked })).json(), { updated: true });
  assert.match((await changed).value ?? '', /^data: \d+\n\n$/);

  controller.abort();
  assert.equal((await reader.read()).done, true);
});
