import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HarnessStore } from '../src/cloud/store.js';
import { harnessRoutes } from '../src/cloud/routes.js';
import { apiPrefix, protocolVersion } from '../src/shared/protocol.js';

test('a node survives without a phone, expires at its heartbeat deadline and reconnects independently', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'harness-node-heartbeat-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let now = 100;
  const path = join(directory, 'cloud.sqlite');
  const options = { now: () => now, heartbeatMs: 50 };
  const first = new HarnessStore(path, options);
  first.heartbeat('mac-a', [], [], '研发 Mac');
  first.close();
  const store = new HarnessStore(path, options);
  t.after(() => store.close());
  assert.deepEqual(store.listNodes('mac-a'), [{ id: 'mac-a', name: '研发 Mac', online: true, lastSeenAt: 100, connectedDevices: 0 }]);
  now = 149;
  const report = { id: 'e'.repeat(64), hardwareHash: 'e'.repeat(64), connectionId: 'phone', platform: 'ios', model: 'iPhone', connection: 'connected', readiness: 'unverified', nodeName: 'Second Mac' } as const;
  store.heartbeat('mac-b', [report]);
  assert.equal(store.listNodes('mac-b')[0].connectedDevices, 1);
  now = 150;
  assert.equal(store.listNodes('mac-a')[0].online, false);
  store.heartbeat('mac-b', []);
  assert.equal(store.listNodes('mac-b')[0].connectedDevices, 0);
  assert.equal(store.listNodes('mac-b')[0].name, 'Second Mac');
  store.heartbeat('mac-a', []);
  assert.deepEqual(store.listNodes('mac-a'), [{ id: 'mac-a', name: '研发 Mac', online: true, lastSeenAt: 150, connectedDevices: 0 }]);
});

test('only authenticated heartbeats update nodes and the desktop snapshot is scoped', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-node-route-'));
  const operator = 'o'.repeat(32);
  const tokenA = 'a'.repeat(32);
  const tokenB = 'b'.repeat(32);
  const env = {
    HARNESS_PROJECT_ROOT: dir, HARNESS_DB_PATH: join(dir, 'cloud.sqlite'),
    HARNESS_OPERATOR_TOKEN: operator, HARNESS_RUNNER_TOKEN: '',
    HARNESS_RUNNER_NODES: JSON.stringify({ 'mac-a': tokenA, 'mac-b': tokenB }),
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
  async function call(path: string, token: string, id?: string, header?: string) {
    const heartbeat = path === '/runner/heartbeat';
    const method = heartbeat ? 'POST' : 'GET';
    const route = harnessRoutes.find((entry) => entry.path === apiPrefix + path && entry.method === method);
    assert.ok(route && 'handler' in route);
    const raw = new Request('https://harness.test' + apiPrefix + path, { method,
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...(header ? { 'X-Harness-Runner-Name': header } : {}) },
      ...(heartbeat ? { body: JSON.stringify({ nodeId: id, protocolVersion, devices: [] }) } : {}),
    });
    const res = await route.handler({ req: { raw, param: () => id } } as never, async () => {});
    assert.ok(res instanceof Response);
    return res;
  }
  assert.equal((await call('/runner/heartbeat', tokenA, 'mac-b', 'spoof')).status, 403);
  assert.equal((await call('/runner/heartbeat', 'invalid', 'mac-a', 'spoof')).status, 401);
  assert.deepEqual((await (await call('/devices', operator)).json()).nodes, []);
  assert.equal((await call('/runner/heartbeat', tokenA, 'mac-a', encodeURIComponent('研发 Mac + 1'))).status, 200);
  assert.equal((await call('/runner/heartbeat', tokenB, 'mac-b', '%E0%')).status, 200);
  assert.equal((await call('/runner/heartbeat', tokenA, 'mac-a', '%00bad')).status, 200);
  assert.equal((await call('/runner/heartbeat', tokenA, 'mac-a', 'x'.repeat(129))).status, 200);
  assert.equal((await call('/desktop/nodes/:id', 'invalid', 'mac-a')).status, 401);
  const global = await (await call('/devices', operator)).json();
  assert.deepEqual(global.nodes.map((n: { name: string }) => n.name), ['研发 Mac + 1', 'mac-b']);
  const snapshot = await (await call('/desktop/nodes/:id', operator, 'mac-a')).json();
  assert.deepEqual(snapshot.devices, []);
  assert.deepEqual(snapshot.nodes, [global.nodes[0]]);
});
