import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { harnessRoutes } from '../src/cloud/routes.js';
import '../src/mastra/index.js';
import { apiPrefix, assignmentSchema, jobEventSchema, protocolVersion } from '../src/shared/protocol.js';

const operator = 'o'.repeat(32);
const runner = 'r'.repeat(32);
const nodeId = 'fixture-mac';
const deviceId = 'a'.repeat(64);
const diagnostic = { component: 'wda', code: 'xctest-exit-74', stage: 'open', observedAt: 1_800_000_000_000,
  evidenceId: 'wda-example', signals: ['runner-started', 'channel-refused', 'mac-vpn-active-after-exit', 'exit-74'],
  timeline: [{ at: 1_799_999_990_000, signal: 'mac-network-change' }, { at: 1_800_000_000_000, signal: 'xctest-launch-usb' }],
  nativeErrors: ['NSPOSIXErrorDomain:61'] };
const event = { kind: 'warning', sequence: 1, stepId: 'home', message: 'XCTest 控制通道被拒绝', diagnostic };

test('diagnostic events accept bounded structured evidence and reject free-form or unrelated fields', () => {
  assert(jobEventSchema.safeParse(event).success);
  assert(jobEventSchema.safeParse({ kind: 'warning', sequence: 1, message: 'legacy' }).success);
  assert(!jobEventSchema.safeParse({ ...event, kind: 'step' }).success);
  for (const delta of [{ timeline: [{ at: 1, signal: 'my wifi' }] }, { timeline: Array(33).fill(diagnostic.timeline[0]) }, { evidenceId: '/private/tmp/log' }, { evidenceId: 'a'.repeat(81) }, { nativeErrors: ['secret=field'] },
    { nativeErrors: ['NSPOSIXErrorDomain:-12345678'] }, { rawLog: 'text' }, { signals: ['unfiltered'] },
    { component: 'adb' }, { component: 'runner', code: 'ui-unavailable' }]) {
    assert(!jobEventSchema.safeParse({ ...event, diagnostic: { ...diagnostic, ...delta } }).success);
  }
  assert(jobEventSchema.safeParse({ ...event, diagnostic: { component: 'uiautomator2', code: 'helper-occupied', stage: 'open', observedAt: 1 } }).success);
});

async function request(method: 'GET' | 'POST', path: string, token: string, body?: unknown, query = '', id = '') {
  const route = harnessRoutes.find(entry => entry.path === apiPrefix + path && entry.method === method);
  assert.ok(route && 'handler' in route);
  const raw = new Request('http://localhost' + apiPrefix + path + query, {
    method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json',
      ...(path === '/runner/heartbeat' ? { 'X-Harness-Mac-Build': '0.1.27/arm64' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const response = await route.handler({ req: { raw, param: () => id } } as never, async () => {});
  assert.ok(response instanceof Response);
  return response;
}

test('operator can find only structured diagnostics with stable device metadata after retries and OS changes', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'runner-diagnostics-'));
  const env = { HARNESS_PROJECT_ROOT: dir, HARNESS_DB_PATH: join(dir, 'cloud.sqlite'), HARNESS_REPORT_DIR: join(dir, 'reports'),
    HARNESS_OPERATOR_TOKEN: operator, HARNESS_RUNNER_NODES: '', HARNESS_RUNNER_TOKEN: runner, HARNESS_NODE_ID: nodeId };
  const previous = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    rmSync(dir, {recursive: true, force: true});
  });
  const send = (path: string, payload: object) => request('POST', '/runner/' + path, runner, {nodeId, protocolVersion, ...payload});
  const lookup = (query = '', token = operator) => request('GET', '/diagnostics', token, undefined, query);
  assert.equal((await lookup('', runner)).status, 401);
  assert.equal((await lookup('', '')).status, 401);
  for (const query of ['?limit=101', '?limit=0', '?limit=1&limit=2', '?deviceId=bad', '?component=other', '?raw=true']) {
    assert.equal((await lookup(query)).status, 400);
  }
  const device = {id: deviceId, hardwareHash: deviceId, platform: 'ios', connectionId: 'fixture-wifi', model: 'iPhone 11',
    connection: 'connected', readiness: 'ready', osVersion: '18.3.1'};
  assert.equal((await send('heartbeat', {devices: [device]})).status, 200);
  const batch = {batchId: 'wireless', title: '无线真机', platform: 'ios', deviceId, appId: 'com.example.app', cases: [{caseId: 'home',
    steps: [{id: 'home', action: 'assertVisible', target: {using: 'accessibility id', value: 'Home'}}]}]};
  assert.equal((await request('POST', '/batches', operator, batch)).status, 202);
  const claim = assignmentSchema.parse((await (await send('claim', {hardwareHashes: [deviceId]})).json()).assignment);
  const { job: { runId }, leaseToken } = claim;
  const record = (value: object) => send('events', {runId, leaseToken, event: value});
  assert.equal((await record(event)).status, 200);
  assert.equal((await send('heartbeat', {devices: [{...device, osVersion: '18.4'}]})).status, 200);
  assert.equal((await record(event)).status, 200);
  assert.equal((await record({...event, message: 'conflicting repeat'})).status, 409);
  assert.equal((await record({kind: 'warning', sequence: 2, message: 'ordinary warning'})).status, 200);
  assert.equal((await record({...event, sequence: 3, diagnostic: {...diagnostic, observedAt: diagnostic.observedAt - 1000}})).status, 200);
  const first = { runId, batchId: batch.batchId, nodeId, deviceId, platform: 'ios', model: 'iPhone 11', osVersion: '18.3.1',
    runnerArch: 'arm64', runnerVersion: '0.1.27', caseId: claim.job.caseId, caseVersion: claim.job.caseVersion,
    sequence: 1, stepId: 'home', message: event.message, ...diagnostic };
  const result = await (await lookup()).json();
  assert.deepEqual(result.diagnostics.map((d: {sequence: number}) => d.sequence), [1, 3]);
  assert.deepEqual(result.diagnostics[0], first);
  assert.equal(result.diagnostics[1].osVersion, '18.4');
  const filters = new URLSearchParams({runId, deviceId, platform:'ios', model:'iPhone 11', osVersion: '18.3.1',
    component: 'wda', code: 'xctest-exit-74', runnerVersion: '0.1.27', limit: '1'});
  assert.deepEqual(await (await lookup('?' + filters)).json(), {diagnostics: [first]});
  assert.deepEqual(await (await lookup('?runnerVersion=0.1.1')).json(), {diagnostics: []});
  assert.deepEqual(await (await lookup('?platform=android')).json(), {diagnostics: []});
  assert.equal((await send('result', {runId, leaseToken, result: {verdict: 'blocked', stepId:'home', message:'WDA unavailable'}})).status, 200);
  const devices = await (await request('GET','/devices',operator)).json();
  assert.equal(devices.devices[0].testConnection.sourceRunId, runId);
  assert.equal(devices.devices[0].testConnection.reason, 'handshake');
  assert.equal(typeof devices.devices[0].testConnection.checkedAt, 'number');
  assert.deepEqual(devices.devices[0].testConnection.diagnostic, { ...diagnostic, observedAt: diagnostic.observedAt - 1000 });
  const retry = (body: object, token: string) => request('POST','/devices/:id/retry-test-connection',token,body,'',deviceId);
  assert.equal((await retry({sourceRunId:runId}, runner)).status,401);
  assert.equal((await retry({sourceRunId:runId, appId:'com.example.other'},operator)).status,400);
  const accepted = await retry({sourceRunId:runId},operator);
  assert.equal(accepted.status,202);
  const ref = await accepted.json();
  assert.deepEqual(await (await retry({sourceRunId:runId},operator)).json(),ref);
  const report = await (await request('GET', '/batches/:id/report', operator, undefined, '', batch.batchId)).text();
  for (const s of ['状态 · 受阻', '执行器诊断', '控制通道被拒绝', '通过 USB 启动 XCTest', 'Mac 检测到网络配置变化', '退出后 Mac 有已连接 VPN', 'NSPOSIXErrorDomain:61', 'wda-example']) assert(report.includes(s), s);
});
