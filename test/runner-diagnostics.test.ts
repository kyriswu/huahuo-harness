import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Agent } from '@mastra/core/agent';
import { createCaseSupervisor, setCaseSupervisor } from '../src/cloud/case-supervisor.js';
import { diagnoseExecution, failureGuidance } from '../src/cloud/failure-diagnosis.js';
import { harnessRoutes } from '../src/cloud/routes.js';
import { HarnessStore, type RunSummary } from '../src/cloud/store.js';
import '../src/mastra/index.js';
import { apiPrefix, assignmentSchema, jobEventSchema, jobSchema, protocolVersion } from '../src/shared/protocol.js';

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
  const supervisor = createCaseSupervisor({ model: 'openai/gpt-5.4-mini', dbPath: ':memory:' });
  setCaseSupervisor(supervisor);
  const analysis = { summary: '记录 3 显示控制通道被拒绝，启动前曾观察到 Mac 网络变化。', nextCheck: '核对同一时段的 CoreDevice 记录。' };
  const generate = t.mock.method(Agent.prototype, 'generate', async function(this: Agent, input: string, options: {activeTools: string[]; toolChoice: string}) {
    assert.equal(this.id,'huahuo-step-reviewer');
    assert.deepEqual(options.activeTools, []);
    assert.equal(options.toolChoice,'none');
    const { records } = JSON.parse(input);
    assert.equal(records.at(-1).sequence, 3);
    assert.deepEqual(records.at(-1).timeline, diagnostic.timeline);
    assert.deepEqual(records.at(-1).nativeErrors, diagnostic.nativeErrors);
    assert.equal(records.at(-1).message, undefined);
    assert.equal(records.at(-1).evidenceId, undefined);
    return { object: analysis };
  });
  t.after(() => {
    setCaseSupervisor();
    supervisor.close();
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
  const analyze = (token = operator, body: object = {}) => request('POST','/runs/:id/analyze-diagnostics',token,body,'',runId);
  assert.equal((await record(event)).status, 200);
  assert.equal((await analyze()).status, 409);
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
  const details = await (await request('GET','/runs/:id',operator,undefined,'',runId)).json();
  const flow = await (await request('GET','/runs/:id',operator,undefined,'?view=flow',runId)).json();
  const batchReport = await (await request('GET','/batches/:id',operator,undefined,'?view=report',batch.batchId)).json();
  assert.deepEqual(details.run.diagnosis, { code:'xctest-exit-74', stepId:'home', ...failureGuidance['xctest-exit-74'] });
  assert.deepEqual(flow.run.diagnosis, details.run.diagnosis);
  assert.deepEqual(batchReport.batch.cases[0].evidence.diagnosis, details.run.diagnosis);
  assert.equal(details.run.canAnalyzeDiagnostics, true);
  assert.equal(flow.run.canAnalyzeDiagnostics, undefined);
  assert.equal((await analyze(runner)).status, 401);
  assert.equal((await analyze(operator, { logs: 'untrusted' })).status, 400);
  assert.equal(generate.mock.callCount(), 0);
  assert.deepEqual(await (await analyze()).json(), { analysis });
  assert.equal(generate.mock.callCount(), 1);
  const retry = (body: object, token: string) => request('POST','/devices/:id/retry-test-connection',token,body,'',deviceId);
  assert.equal((await retry({sourceRunId:runId}, runner)).status,401);
  assert.equal((await retry({sourceRunId:runId, appId:'com.example.other'},operator)).status,400);
  const accepted = await retry({sourceRunId:runId},operator);
  assert.equal(accepted.status,202);
  const ref = await accepted.json();
  assert.deepEqual(await (await retry({sourceRunId:runId},operator)).json(),ref);
  const report = await (await request('GET', '/batches/:id/report', operator, undefined, '', batch.batchId)).text();
  for (const s of ['状态 · 受阻', '执行器诊断', '控制通道被拒绝', '通过 USB 启动 XCTest', 'Mac 检测到网络配置变化', '退出后 Mac 有已连接 VPN', 'NSPOSIXErrorDomain:61', 'wda-example',
    failureGuidance['xctest-exit-74'].title, failureGuidance['xctest-exit-74'].next]) assert(report.includes(s), s);
});

test('rules bypass the Agent for a known cause and ignore older issues that recovered', () => {
  const run: RunSummary = { job:jobSchema.parse({ runId:'android', platform:'android', deviceId, appId:'com.example.app', caseId:'home',
    caseVersion:'1', policyVersion:'1', recovery:{}, steps:[{id:'home', action:'assertVisible', target:{using:'id', value:'home'}}] }),
    status:'completed', createdAt:1, updatedAt:5,
    result:{verdict:'blocked', stepId:'home', message:'Read failed'} };
  const adb = jobEventSchema.parse({ ...event, diagnostic:{component:'adb', code:'command-failed', stage:'execute', observedAt:2} });
  const helper = jobEventSchema.parse({ ...event, sequence:2, diagnostic:{component:'uiautomator2', code:'helper-occupied', stage:'execute', observedAt:3} });
  const close = jobEventSchema.parse({ ...event, sequence:3, diagnostic:{component:'runner', code:'session-close-failed', stage:'close', observedAt:4} });
  assert.deepEqual(diagnoseExecution(run,[adb,helper,close]), {advice:{ code:'helper-occupied', stepId:'home', ...failureGuidance['helper-occupied'] }});
  const receipt = jobEventSchema.parse({kind:'step', sequence:3, stepId:'home', message:'Verified'});
  assert.equal(diagnoseExecution(run,[adb,helper,receipt]).advice,undefined);
  assert.deepEqual(diagnoseExecution({...run,result:{verdict:'passed',message:'Verified'}},[adb,helper,receipt]), {});
  assert.equal(diagnoseExecution(run,[adb,adb]).analysisEvidence,undefined);
  const lostSession = jobEventSchema.parse({...helper, diagnostic:{...helper.diagnostic,code:'session-lost'}});
  assert.equal(diagnoseExecution(run,[adb,lostSession]).analysisEvidence?.length,2);

  const ios = {...run,job:{...run.job,platform:'ios' as const}};
  const wda = jobEventSchema.parse({...event, diagnostic:{...diagnostic,timeline:[],signals:['exit-74','channel-refused','mac-vpn-active-after-exit']}});
  const wdaDiagnosis = diagnoseExecution(ios,[wda,{...wda,sequence:2}]);
  assert.equal(wdaDiagnosis.advice?.code,'xctest-exit-74');
  assert.equal(wdaDiagnosis.analysisEvidence,undefined);
  assert.equal(diagnoseExecution(ios,[wda, {kind:'started', sequence:2, message:'Started executing the case.'}]).advice,undefined);
});

test('a confirmed phone disconnection gets a reconnect action while lease expiry alone stays undiagnosed', t => {
  let now = 5_000;
  const store = new HarnessStore(':memory:', { now: () => now });
  t.after(() => store.close());
  const device = { id:deviceId, hardwareHash:deviceId, platform:'android', model:'Android',
    connectionId:'wifi', connection:'connected', readiness:'ready' } as const;
  store.heartbeat(nodeId, [device]);
  store.enqueue(jobSchema.parse({runId:'reconnect', platform:'android', deviceId, appId:'com.example.app', caseId:'home',
    caseVersion:'1', policyVersion:'1', recovery:{}, steps:[{id:'home', action:'assertVisible', target:{using:'id', value:'home'}}]}));
  assert.ok(store.claim(nodeId,[deviceId]));
  store.heartbeat(nodeId, [device]);
  now += 1_000;
  store.heartbeat(nodeId, [{...device,connection:'offline'}]);
  now += 600_000;
  const run = store.getRun('reconnect');
  assert.equal(run?.status,'interrupted');
  assert.equal(diagnoseExecution(run).advice,undefined);
  assert.deepEqual(diagnoseExecution(run,[],store.lastRunConnection('reconnect')), {advice:{ code:'device-disconnected', stepId:'home',
    title:failureGuidance['device-disconnected'].title, next:failureGuidance['device-disconnected'].next.android }});
});
