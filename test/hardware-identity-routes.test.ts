import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { harnessRoutes } from '../src/cloud/routes.js';
import '../src/mastra/index.js';
import { apiPrefix, assignmentSchema, protocolVersion } from '../src/shared/protocol.js';

const operator = 'o'.repeat(32);
const tokenA = 'a'.repeat(32);
const tokenB = 'b'.repeat(32);
const macA = 'fixture-mac-a';
const macB = 'fixture-mac-b';
const hardwareHash = createHash('sha256').update('fixture-android-serial').digest('hex');
const oldRoute = 'fixture-usb';
const firstWifi = '192.0.2.23:45122';
const newWifi = 'adb-test-fixture (2)._adb-tls-connect._tcp';

async function request(method: 'GET' | 'POST', path: string, token: string, body?: unknown, id?: string, headers?: Record<string, string>) {
  const fullPath = apiPrefix + path;
  const route = harnessRoutes.find((entry) => entry.method === method && entry.path === fullPath);
  assert.ok(route && 'handler' in route);
  const raw = new Request(`http://127.0.0.1:4111${fullPath}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const response = await route.handler({ req: { raw, param: () => id } } as never, async () => {});
  assert.ok(response instanceof Response);
  return response;
}

test('Runner HTTP claim and reconnect keep the hardware binding, route, and lease owner distinct', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'harness-hardware-routes-'));
  const env = {
    HARNESS_PROJECT_ROOT: directory,
    HARNESS_DB_PATH: join(directory, 'cloud.sqlite'),
    HARNESS_CHAT_DB_PATH: join(directory, 'chat.sqlite'),
    HARNESS_REPORT_DIR: join(directory, 'reports'),
    HARNESS_OPERATOR_TOKEN: operator,
    HARNESS_RUNNER_TOKEN: '',
    HARNESS_RUNNER_NODES: JSON.stringify({ [macA]: tokenA, [macB]: tokenB }),
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(directory, { recursive: true, force: true });
  });

  const runner = (path: string, nodeId: string, token: string, body: object) =>
    request('POST', `/runner/${path}`, token, { nodeId, protocolVersion, ...body });
  const device = (connectionId: string) => ({
    id: hardwareHash, hardwareHash, connectionId, platform: 'android', model: 'Fixture Android',
    connection: 'connected', readiness: 'ready',
  });
  assert.equal((await runner('heartbeat', macA, tokenA, { devices: [{ ...device(oldRoute), id: oldRoute }] })).status, 400);
  assert.equal((await runner('heartbeat', macA, tokenA, { devices: [device(oldRoute)] })).status, 200);
  const inventory = (revision: string, connectionId: string) => request('POST', '/runner/heartbeat', tokenA,
    { nodeId: macA, protocolVersion, devices: [device(connectionId)] }, undefined, { 'X-Harness-Inventory-Revision': revision });
  assert.equal((await inventory('12', oldRoute)).status, 200);
  const late = await inventory('11', newWifi);
  assert.equal(late.status, 409);
  assert.equal(late.headers.get('X-Harness-Inventory-Revision'), '12');
  assert.equal((await inventory('invalid', newWifi)).status, 400);
  const batchId = 'android-identity-http';
  const batch = {
    batchId, title: 'Android identity', deviceId: hardwareHash, platform: 'android', appId: 'com.example.app',
    cases: [{ caseId: 'home', steps: [{ id: 'home', action: 'assertVisible', target: { using: 'accessibility id', value: 'Home' } }] }],
  };
  assert.equal((await request('POST', '/batches', operator, { ...batch, deviceId: oldRoute })).status, 400);
  const submitted = await request('POST', '/batches', operator, batch);
  assert.equal(submitted.status, 202);
  const checking = await runner('heartbeat', macA, tokenA, {
    devices: [{ ...device(firstWifi), readiness: 'unverified', verificationPhase: 'checking' }],
  });
  assert.equal(checking.status, 200);
  assert.equal((await checking.json()).recheckDeviceId, hardwareHash);
  assert.equal((await runner('heartbeat', macA, tokenA, { devices: [device(firstWifi)] })).status, 200);
  assert.equal((await runner('claim', macA, tokenA, { hardwareHashes: [oldRoute] })).status, 400);
  const claiming = await runner('claim', macA, tokenA, { hardwareHashes: [hardwareHash] });
  assert.equal(claiming.status, 200);
  const assignment = assignmentSchema.parse((await claiming.json()).assignment);
  assert.equal(assignment.deviceId, hardwareHash);
  assert.equal(assignment.hardwareHash, hardwareHash);
  assert.equal(assignment.connectionId, firstWifi);

  const hint = { ...device(firstWifi), hardwareHash: undefined, readiness: 'unverified' };
  assert.equal((await request('POST', '/runner/heartbeat', tokenA, { nodeId: macA, protocolVersion, devices: [hint] },
    undefined, { 'X-Harness-Unconfirmed-Hardware': hardwareHash })).status, 200);
  assert.equal((await runner('renew', macA, tokenA, { runId: assignment.job.runId, leaseToken: assignment.leaseToken })).status, 200);

  const incomplete = await request('POST', '/runner/heartbeat', tokenA, { nodeId: macA, protocolVersion, devices: [] },
    undefined, { 'X-Harness-Incomplete-Platforms': 'android' });
  assert.equal(incomplete.status, 200);
  assert.equal((await runner('renew', macA, tokenA, { runId: assignment.job.runId, leaseToken: assignment.leaseToken })).status, 200);

  assert.equal((await runner('heartbeat', macA, tokenA, { devices: [device(newWifi)] })).status, 200);
  const reconnectBody = { runId: assignment.job.runId, leaseToken: assignment.leaseToken, hardwareHash };
  assert.equal((await runner('reconnect', macB, tokenB, reconnectBody)).status, 409);
  const reconnecting = await runner('reconnect', macA, tokenA, reconnectBody);
  assert.equal(reconnecting.status, 200);
  assert.equal((await reconnecting.json()).connectionId, newWifi);
  const pending = { id: 'new-route', platform: 'android', model: 'Fixture', connectionId: 'new-route', connection: 'unauthorized', readiness: 'unverified' };
  assert.equal((await runner('heartbeat', macB, tokenB, { devices: [pending] })).status, 200);
  const { devices, pendingConnections } = await (await request('GET', '/devices', operator)).json();
  assert.deepEqual(pendingConnections.map((p: { nodeId: string }) => p.nodeId), [macB]);
  const scoped = await (await request('GET', '/desktop/nodes/:id', operator, undefined, macA)).json();
  assert.deepEqual(scoped.pendingConnections, []);
  assert.deepEqual(devices.map(({ id }: { id: string }) => id), [hardwareHash]);

  const db = new DatabaseSync(env.HARNESS_DB_PATH);
  try { db.prepare('UPDATE harness_runs SET lease_expires_at=? WHERE run_id=?').run(Date.now() - 1, assignment.job.runId); }
  finally { db.close(); }
  const resume = { ...reconnectBody, checkpoint: 0, stepId: 'home', resumeId: randomUUID() };
  assert.equal((await runner('heartbeat', macA, tokenA, { devices: [device(newWifi)] })).status, 200);
  assert.equal((await runner('resume-checkpoint', macB, tokenB, resume)).status, 409);
  assert.equal((await runner('resume-checkpoint', macA, tokenB, resume)).status, 403);
  const rotated = await runner('resume-checkpoint', macA, tokenA, resume);
  assert.equal(rotated.status, 200);
  const recovered = await rotated.json();
  assert.equal(recovered.connectionId, newWifi);
  assert.notEqual(recovered.leaseToken, assignment.leaseToken);
  assert.ok(recovered.leaseExpiresAt > recovered.serverTime);
  const settlement = { ...resume, settlementOnly: true };
  assert.equal((await runner('resume-checkpoint', macA, tokenA, settlement)).status, 409);
  const { hardwareHash: _, ...lease } = reconnectBody;
  assert.equal((await runner('result', macA, tokenA, { ...lease, result: { verdict: 'passed', message: 'Home is visible.' } })).status, 409);
  assert.equal((await runner('result', macA, tokenA, { ...lease, leaseToken: recovered.leaseToken, result: { verdict: 'passed', message: 'Home is visible.' } })).status, 200);
  assert.equal((await runner('resume-checkpoint', macB, tokenB, settlement)).status, 409);
  const closure = await runner('resume-checkpoint', macA, tokenA, settlement);
  assert.equal(closure.status, 200);
  assert.deepEqual(await closure.json(), { settled: true });
  const { batch: completed } = await (await request('GET', '/batches/:id', operator, undefined, batchId)).json();
  assert.equal(completed.status, 'completed');
  assert.equal(completed.runs[0]?.job.runId, assignment.job.runId);
});
