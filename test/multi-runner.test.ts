import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { harnessRoutes } from '../src/cloud/routes.js';
import '../src/mastra/index.js';
import { apiPrefix, assignmentSchema, preparationRequestSchema, protocolVersion, type DeviceReport } from '../src/shared/protocol.js';

const operator = 'o'.repeat(32);
const tokenA = 'a'.repeat(32);
const tokenB = 'b'.repeat(32);
const hashA = 'a'.repeat(64);
const hashB = 'b'.repeat(64);
const deviceA = {
  id: hashA, hardwareHash: hashA, connectionId: 'iphone-11', model: 'iPhone 11',
  platform: 'ios', connection: 'connected', readiness: 'ready',
} satisfies DeviceReport;
const deviceB = { ...deviceA, id: hashB, hardwareHash: hashB, connectionId: 'iphone-13', model: 'iPhone 13' };
const nodeA = 'mac-a';
const nodeB = 'mac-b';

async function request(method: 'GET' | 'POST', path: string, token?: string, body?: unknown, id?: string) {
  const fullPath = path === '/healthz' ? path : apiPrefix + path;
  const route = harnessRoutes.find((entry) => entry.method === method && entry.path === fullPath);
  assert.ok(route && 'handler' in route);
  const raw = new Request(`http://127.0.0.1:4111${fullPath}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const response = await route.handler({ req: { raw, param: () => id } } as never, async () => {});
  assert.ok(response instanceof Response);
  return response;
}

test('two Mac credentials route preparations, jobs and results to their own iPhones', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'harness-multi-runner-'));
  const env = {
    HARNESS_PROJECT_ROOT: directory,
    HARNESS_DB_PATH: join(directory, 'cloud.sqlite'),
    HARNESS_CHAT_DB_PATH: join(directory, 'chat.sqlite'),
    HARNESS_REPORT_DIR: join(directory, 'reports'),
    HARNESS_OPERATOR_TOKEN: operator,
    HARNESS_RUNNER_TOKEN: '',
    HARNESS_RUNNER_NODES: JSON.stringify({ [nodeA]: tokenA, [nodeB]: tokenB }),
  };
  const previous = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(directory, { recursive: true, force: true });
  });

  const callRunner = (path: string, nodeId: string, token: string, body: object = {}) =>
    request('POST', '/runner/' + path, token, { nodeId, protocolVersion, ...body });
  const claim = (nodeId: string, token: string, hardwareHashes: string[]) =>
    callRunner('claim', nodeId, token, { hardwareHashes });
  const heartbeat = (nodeId: string, token: string, devices: DeviceReport[], preparedRequests: object[] = []) =>
    callRunner('heartbeat', nodeId, token, { devices, preparedRequests });
  const submit = (deviceId: string, batchId: string) => request('POST', '/batches', operator, {
    batchId, title: batchId, deviceId, platform: 'ios', appId: 'com.hangzhouchuda.huahuoai',
    cases: [{ caseId: 'home', steps: [{ id: 'visible', action: 'assertVisible', target: { using: 'accessibility id', value: '首页' } }] }],
  });

  for (const invalid of ['{', '{}', JSON.stringify({ [nodeA]: tokenA, [nodeB]: tokenA }), JSON.stringify({ [nodeA]: operator })]) {
    process.env.HARNESS_RUNNER_NODES = invalid;
    process.env.HARNESS_RUNNER_TOKEN = tokenA;
    assert.equal((await request('GET', '/healthz')).status, 503);
    assert.equal((await callRunner('claim', nodeA, tokenA)).status, 401);
  }
  Object.assign(process.env, env);
  assert.equal((await request('GET', '/healthz')).status, 200);
  for (const [token, id] of [[tokenA, nodeA], [tokenB, nodeB]] as const) {
    const identity = await request('GET', '/runner/identity', token);
    assert.equal(identity.status, 200);
    assert.deepEqual(await identity.json(), { nodeId: id });
  }
  for (const invalid of [undefined, operator, 'invalid-token']) {
    assert.equal((await request('GET', '/runner/identity', invalid)).status, 401);
  }
  assert.equal((await callRunner('claim', nodeA, tokenA)).status, 400);
  assert.equal((await heartbeat(nodeA, tokenB, [deviceA])).status, 403);
  assert.equal((await heartbeat(nodeB, tokenA, [deviceB])).status, 403);
  assert.equal((await heartbeat(nodeA, operator, [deviceA])).status, 401);
  assert.equal((await request('GET', '/devices', tokenB)).status, 401);
  assert.equal((await heartbeat(nodeA, tokenA, [deviceA])).status, 200);
  assert.equal((await heartbeat(nodeB, tokenB, [deviceB])).status, 200);
  const { devices } = await (await request('GET', '/devices', operator)).json();
  assert.deepEqual(devices.map(({ nodeId, id }: { nodeId: string; id: string }) => [nodeId, id]), [[nodeA, deviceA.id], [nodeB, deviceB.id]]);

  const prepare = (id: string) => request('POST', '/devices/:id/prepare', operator, {}, id);
  const checkingA = { ...deviceA, readiness: 'unverified', verificationPhase: 'checking' } as const;
  const checkingB = { ...deviceB, readiness: 'unverified', verificationPhase: 'checking' } as const;
  const checking = await heartbeat(nodeA, tokenA, [checkingA]);
  assert.equal(checking.status, 200);
  assert.equal((await checking.json()).recheckDeviceId, deviceA.id);
  const preparingWhileChecking = await prepare(deviceA.id);
  assert.equal(preparingWhileChecking.status, 409);
  assert.match((await preparingWhileChecking.json()).error, /正在自动检查.*再试/);
  assert.equal((await (await heartbeat(nodeA, tokenA, [checkingA, checkingB])).json()).recheckDeviceId, undefined);
  assert.equal((await (await heartbeat(nodeA, tokenA, [deviceA])).json()).recheckDeviceId, undefined);

  const response = await prepare(deviceB.id);
  assert.equal(response.status, 202);
  const preparation = preparationRequestSchema.parse((await response.json()).preparation);
  assert.equal(preparation.deviceId, deviceB.id);
  assert.deepEqual((await (await heartbeat(nodeA, tokenA, [deviceA], [preparation])).json()).preparations, []);
  assert.deepEqual((await (await heartbeat(nodeB, tokenB, [deviceB])).json()).preparations, [preparation]);
  assert.deepEqual((await (await heartbeat(nodeB, tokenB, [deviceB], [preparation])).json()).preparations, []);

  assert.equal((await submit(deviceB.id, 'batch-b')).status, 202);
  assert.equal((await submit(deviceA.id, 'batch-a')).status, 202);
  const assignments = [
    assignmentSchema.parse((await (await claim(nodeA, tokenA, [hashA])).json()).assignment),
    assignmentSchema.parse((await (await claim(nodeB, tokenB, [hashB])).json()).assignment),
  ];
  assert.deepEqual(assignments.map(({ deviceId }) => deviceId), [deviceA.id, deviceB.id]);
  assert.deepEqual(assignments.map(({ connectionId }) => connectionId), [deviceA.connectionId, deviceB.connectionId]);
  for (const [index, assignment] of assignments.entries()) {
    const body = { runId: assignment.job.runId, leaseToken: assignment.leaseToken, result: { verdict: 'passed', message: 'Test complete.' } };
    const nodeId = index === 0 ? nodeA : nodeB;
    const token = index === 0 ? tokenA : tokenB;
    assert.equal((await callRunner('result', nodeId, index === 0 ? tokenB : tokenA, body)).status, 403);
    assert.equal((await callRunner('result', nodeId, token, body)).status, 200);
    const batchId = index === 0 ? 'batch-a' : 'batch-b';
    const { batch } = await (await request('GET', '/batches/:id', operator, undefined, batchId)).json();
    assert.equal(batch.status, 'completed');
    assert.equal(batch.runs[0]?.nodeId, nodeId);
    assert.equal(batch.runs[0]?.deviceId, assignment.deviceId);
  }

  assert.equal((await submit(deviceA.id, 'ambiguous-phone')).status, 202);
  const alias = { ...deviceA, connectionId: 'iphone-11-other-mac' };
  assert.equal((await heartbeat(nodeB, tokenB, [alias, deviceB])).status, 200);
  const { devices: shared } = await (await request('GET', '/devices', operator)).json();
  assert.equal(shared.filter(({ id }: { id: string }) => id === hashA).length, 1);

  const desktop = (nodeId: string, token = operator) => request('GET', '/desktop/nodes/:id', token, undefined, nodeId);
  assert.equal((await desktop(nodeA, tokenA)).status, 401);
  assert.equal((await desktop('bad id')).status, 400);
  const localB = await (await desktop(nodeB)).json();
  const remoteAlias = localB.devices.find(({ id }: DeviceReport) => id === hashA);
  assert.equal(remoteAlias.connectionId, alias.connectionId);
  assert.equal(remoteAlias.nodeId, nodeB);
  assert.ok(localB.batches.some(({ batchId }: { batchId: string }) => batchId === 'ambiguous-phone'));
  assert.ok(!localB.batches.some(({ batchId }: { batchId: string }) => batchId === 'batch-a'));
  assert.ok(localB.runs.some(({ deviceId, status }: { deviceId?: string; status: string }) =>
    deviceId === hashA || status === 'queued'));
  assert.ok(!localB.runs.some(({ nodeId }: { nodeId?: string }) => nodeId === nodeA));

  const scopedPrepare = await request('POST', '/devices/:id/prepare', operator, { nodeId: nodeB }, hashA);
  assert.equal(scopedPrepare.status, 202);
  const sharedPreparation = preparationRequestSchema.parse((await scopedPrepare.json()).preparation);
  assert.equal((await request('POST', '/devices/:id/prepare', operator, { nodeId: nodeA }, hashA)).status, 409);

  assert.deepEqual((await (await heartbeat(nodeA, tokenA, [deviceA])).json()).preparations, []);
  assert.deepEqual((await (await heartbeat(nodeB, tokenB, [alias, deviceB])).json()).preparations, [sharedPreparation]);
  assert.deepEqual((await (await heartbeat(nodeB, tokenB, [alias, deviceB], [sharedPreparation])).json()).preparations, []);
  const responses = await Promise.all([claim(nodeA, tokenA, [hashA]), claim(nodeB, tokenB, [hashA])]);
  const overlapping = await Promise.all(responses.map((response) => response.json()));
  const [winner] = overlapping.flatMap(({ assignment }) => assignment ? [assignmentSchema.parse(assignment)] : []);
  assert.ok(winner);
  assert.equal(overlapping.filter(({ assignment }) => assignment).length, 1);
  const wonByA = overlapping[0].assignment !== null;
  const ownerId = wonByA ? nodeA : nodeB;
  const ownerToken = wonByA ? tokenA : tokenB;
  const scopedOwner = await (await desktop(ownerId)).json();
  const scopedOther = await (await desktop(wonByA ? nodeB : nodeA)).json();
  assert.ok(scopedOwner.batches.some(({ batchId }: { batchId: string }) => batchId === 'ambiguous-phone'));
  assert.ok(!scopedOther.batches.some(({ batchId }: { batchId: string }) => batchId === 'ambiguous-phone'));
  assert.ok(!scopedOther.runs.some(({ job }: { job: { runId: string } }) => job.runId === winner.job.runId));
  const reconnectBody = { runId: winner.job.runId, leaseToken: winner.leaseToken, hardwareHash: hashA };
  const other = await callRunner('reconnect', wonByA ? nodeB : nodeA, wonByA ? tokenB : tokenA, reconnectBody);
  assert.equal(other.status, 409);
  const updated = { ...deviceA, connectionId: 'iphone-11-changed' };
  await heartbeat(ownerId, ownerToken, wonByA ? [updated] : [updated, deviceB]);
  const reconnect = await callRunner('reconnect', ownerId, ownerToken, reconnectBody);
  assert.equal(reconnect.status, 200);
  assert.equal((await reconnect.json()).connectionId, updated.connectionId);
});
