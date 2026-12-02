import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { harnessRoutes } from '../src/cloud/routes.js';
import { HarnessStore } from '../src/cloud/store.js';
import '../src/mastra/index.js';
import { apiPrefix, assignmentSchema, batchSchema, jobSchema, protocolVersion, type DeviceReport } from '../src/shared/protocol.js';

const primary = 'runner-one';
const spare = 'runner-two';
const hash = 'a'.repeat(64);
const firstRoute = '192.0.2.10:41000';
const secondRoute = '192.0.2.10:42000';
const appId = 'com.hangzhouchuda.huahuoai';
const steps = [{ id: 'submit', action: 'tap', target: { using: 'accessibility id', value: '提交' } }];
const build = {
  installMode: 'android_oss',
  expectedVersion: '1.0.0',
  fileHash: 'ab'.repeat(32),
  ossUrl: 'https://artifacts.example.com/app.apk',
  delivery: 'phone',
} as const;
const testFlight = {
  installMode: 'ios_testflight', testflightUrl: 'https://testflight.apple.com/join/ABCdef12', expectedVersion: '1.0.0', expectedBuild: '42',
} as const;
const device = {
  id: hash, hardwareHash: hash, connectionId: firstRoute, platform: 'android', model: 'Fixture',
  connection: 'connected', readiness: 'ready', supportsBuildInstall: true,
} satisfies DeviceReport;

function setup(t: TestContext, installationConfig: unknown = build) {
  let now = 1_000;
  const store = new HarnessStore(':memory:', { now: () => now, leaseMs: 100, heartbeatMs: 1_000 });
  t.after(() => store.close());
  const batch = batchSchema.parse({
    batchId: 'build-setup', title: '指定构建', deviceId: hash, platform: 'android', appId,
    versionConfig: installationConfig, cases: [{ caseId: 'case-one', steps }],
  });
  store.enqueueBatch(batch);
  store.heartbeat(primary, [device]);
  return { store, batch, advance: (elapsed: number) => { now += elapsed; } };
}

test('an expired managed preparation records an interruption and rechecks the phone without business review', (t) => {
  const { store, batch, advance } = setup(t);
  const claim = store.claim(primary, [hash], [hash], true);
  assert.ok(claim?.buildPhaseManaged);
  assert.ok(store.appendEvent(primary, claim.job.runId, claim.leaseToken, {
    sequence: 1, kind: 'preparation', message: '请在手机完成安装。',
  }));
  store.heartbeat(spare, [{ ...device, connectionId: secondRoute }]);
  store.enqueue(jobSchema.parse({
    runId: 'next-case', platform: 'android', appId, caseId: 'next', caseVersion: '1', policyVersion: '1', steps, recovery: {},
  }));
  assert.equal(store.claim(spare, [hash], [hash], true), null);
  advance(100);

  const run = store.getRun(claim.job.runId);
  assert.equal(run?.status, 'interrupted');
  assert.equal(run.interruptionReason, 'build-preparation-interrupted');
  assert.equal(run.reviewPending, undefined);
  assert.equal(run.result, undefined);
  assert.equal(store.getBatch(batch.batchId)?.status, 'completed');
  assert.equal(store.listDevices()[0]?.businessReviewPending, undefined);
  assert.equal(store.listDevices()[0]?.quarantined, true);
  assert.equal(store.claim(spare, [hash], [hash], true), null);
  assert.equal(store.beginCase(primary, claim.job.runId, claim.leaseToken), null);

  store.heartbeat(spare, [{
    ...device, connectionId: secondRoute, readiness: 'unverified', verificationPhase: 'checking',
  }]);
  assert.equal(store.canRecheckDevice(spare, hash), true);
  store.heartbeat(spare, [{ ...device, connectionId: secondRoute }]);
  assert.equal(store.claim(spare, [hash])?.job.runId, 'next-case');
});

test('begin-case is idempotent on the active owned lease, and rejects a stale route and expired lease', (t) => {
  const { store, batch, advance } = setup(t);
  const claim = store.claim(primary, [hash], [hash], true);
  assert.ok(claim?.buildPhaseManaged);
  const { job: { runId }, leaseToken } = claim;
  assert.equal(store.beginCase(spare, runId, leaseToken), null);
  assert.equal(store.beginCase(primary, runId, 'incorrect-token'), null);
  advance(10);
  store.heartbeat(primary, [{ ...device, connectionId: secondRoute }]);
  assert.equal(store.beginCase(primary, runId, leaseToken), null);
  assert.ok(store.reconnect(primary, runId, leaseToken, hash));
  assert.deepEqual(store.beginCase(primary, runId, leaseToken), { leaseExpiresAt: 1110 });
  advance(5);
  assert.deepEqual(store.beginCase(primary, runId, leaseToken), { leaseExpiresAt: 1115 });
  advance(100);
  assert.equal(store.beginCase(primary, runId, leaseToken), null);
  assert.equal(store.getRun(runId)?.interruptionReason, 'lease-expired');
  assert.equal(store.getRun(runId)?.reviewPending, true);
  assert.equal(store.getBatch(batch.batchId)?.status, 'needs-review');
});

test('legacy runners and explicit data clearing retain conservative expiry behavior', (t) => {
  const fixtures = [
    { config: build, supportsBuildPhase: undefined },
    { config: { ...build, delivery: 'runner', clearData: true }, supportsBuildPhase: true },
  ] as const;
  for (const { config, supportsBuildPhase } of fixtures) {
    const { store, batch, advance } = setup(t, config);
    const claim = store.claim(primary, [hash], [hash], supportsBuildPhase);
    assert.ok(claim);
    assert.equal(claim.buildPhaseManaged, undefined);
    assert.equal(store.beginCase(primary, claim.job.runId, claim.leaseToken), null);
    advance(100);
    assert.equal(store.getRun(claim.job.runId)?.interruptionReason, 'lease-expired');
    assert.equal(store.getBatch(batch.batchId)?.status, 'needs-review');
  }
});

test('the Go OSS scope skips phone delivery, clearing data and TestFlight while managing runner APK preparation', (t) => {
  const store = new HarnessStore(':memory:', { now: () => 1_000 });
  t.after(() => store.close());
  const iosHash = 'd'.repeat(64);
  store.heartbeat(primary, [
    device,
    { ...device, id: iosHash, hardwareHash: iosHash, connectionId: 'iphone-fixture', platform: 'ios' },
  ]);
  const fixtures = [
    { runId: 'android-phone', platform: 'android', deviceId: hash, versionConfig: build },
    { runId: 'android-clear', platform: 'android', deviceId: hash, versionConfig: { ...build, delivery: 'runner', clearData: true } },
    {
      runId: 'ios-testflight', platform: 'ios', deviceId: iosHash, versionConfig: testFlight,
    },
    { runId: 'android-runner', platform: 'android', deviceId: hash, versionConfig: { ...build, delivery: 'runner' } },
  ];
  for (const fixture of fixtures) {
    store.enqueue(jobSchema.parse({ ...fixture, appId, caseId: fixture.runId, caseVersion: '1', policyVersion: '1', steps, recovery: {} }));
  }
  const claim = store.claim(primary, [hash, iosHash], [hash, iosHash], true, true, 'android-oss-runner');
  assert.equal(claim?.job.runId, 'android-runner');
  assert.equal(claim.buildPhaseManaged, true);
  assert.equal(store.getRun('android-phone')?.status, 'queued');
  assert.equal(store.getRun('android-clear')?.status, 'queued');
  assert.equal(store.getRun('ios-testflight')?.status, 'queued');
});

test('the Android OSS scope manages both delivery modes and leaves clear-data to the legacy Runner', (t) => {
  const store = new HarnessStore(':memory:', { now: () => 1_000 });
  t.after(() => store.close());
  const iosHash = 'd'.repeat(64);
  store.heartbeat(primary, [
    device,
    { ...device, id: iosHash, hardwareHash: iosHash, platform: 'ios', connectionId: 'iphone-fixture' },
  ]);
  for (const fixture of [
    { runId: 'android-clear', platform: 'android', deviceId: hash, versionConfig: { ...build, delivery: 'runner', clearData: true } },
    { runId: 'ios-testflight', platform: 'ios', deviceId: iosHash, versionConfig: testFlight },
    { runId: 'android-phone', platform: 'android', deviceId: hash, versionConfig: build },
    { runId: 'android-runner', platform: 'android', deviceId: hash, versionConfig: { ...build, delivery: 'runner' } },
  ]) {
    store.enqueue(jobSchema.parse({ ...fixture, appId, caseId: fixture.runId, caseVersion: '1', policyVersion: '1', steps, recovery: {} }));
  }
  for (const runId of ['android-phone', 'android-runner']) {
    const claim = store.claim(primary, [hash, iosHash], [hash, iosHash], true, true, 'android-oss');
    assert.equal(claim?.job.runId, runId);
    assert.equal(claim.buildPhaseManaged, true);
    assert.equal(store.complete(primary, runId, claim.leaseToken, { verdict: 'blocked', message: 'fixture ended' }), true);
  }
  assert.equal(store.claim(primary, [hash, iosHash], [hash, iosHash], true, true, 'android-oss'), null);
  assert.equal(store.getRun('android-clear')?.status, 'queued');
  const apple = store.claim(primary, [hash, iosHash], [hash, iosHash], true, true, 'android-oss', true);
  assert.equal(apple?.job.runId, 'ios-testflight');
  assert.equal(apple.buildPhaseManaged, true);
  const legacy = store.claim(primary, [hash], [hash]);
  assert.equal(legacy?.job.runId, 'android-clear');
  assert.equal(legacy.buildPhaseManaged, undefined);
});

test('the Android phone-only scope claims phone delivery and installed builds without accepting APK files', (t) => {
  const store = new HarnessStore(':memory:', { now: () => 1_000 });
  t.after(() => store.close());
  const iosHash = 'd'.repeat(64);
  store.heartbeat(primary, [
    device,
    { ...device, id: iosHash, hardwareHash: iosHash, platform: 'ios', connectionId: 'iphone-fixture' },
  ]);
  for (const fixture of [
    { runId: 'android-uploaded', apkId: 'c'.repeat(64) },
    { runId: 'android-clear', versionConfig: { ...build, delivery: 'runner', clearData: true } },
    { runId: 'android-runner', versionConfig: { ...build, delivery: 'runner' } },
    { runId: 'android-phone', versionConfig: build },
    { runId: 'android-installed' },
    { runId: 'ios-testflight', platform: 'ios', deviceId: iosHash, versionConfig: testFlight },
  ]) {
    store.enqueue(jobSchema.parse({ platform: 'android', deviceId: hash, ...fixture,
      appId, caseId: fixture.runId, caseVersion: '1', policyVersion: '1', steps, recovery: {} }));
  }
  for (const [runId, managed] of [['android-phone', true], ['android-installed', undefined]] as const) {
    const claim = store.claim(primary, [hash], [hash, iosHash], true, true, 'android-oss-phone');
    assert.equal(claim?.job.runId, runId);
    assert.equal(claim.buildPhaseManaged, managed);
    assert.equal(store.complete(primary, runId, claim.leaseToken, { verdict: 'blocked', message: 'fixture ended' }), true);
  }
  assert.equal(store.claim(primary, [hash], [hash, iosHash], true, true, 'android-oss-phone'), null);
  const apple = store.claim(primary, [hash, iosHash], [hash, iosHash], true, true, 'android-oss-phone', true);
  assert.equal(apple?.job.runId, 'ios-testflight');
  assert.equal(apple.buildPhaseManaged, true);
  const full = store.claim(primary, [hash], [hash], true, true, 'android-oss');
  assert.equal(full?.job.runId, 'android-uploaded');
  assert.equal(full.buildPhaseManaged, undefined);
});

test('native TestFlight capability independently opts the selected iPhone into managed preparation', (t) => {
  const store = new HarnessStore(':memory:', { now: () => 1_000 });
  t.after(() => store.close());
  const iosHash = 'd'.repeat(64);
  const iphone = {
    ...device, id: iosHash, hardwareHash: iosHash, connectionId: 'iphone-fixture', platform: 'ios', readiness: 'unverified',
  } satisfies DeviceReport;
  store.heartbeat(primary, [device, iphone]);
  store.enqueue(jobSchema.parse({
    runId: 'ios-native-testflight', platform: 'ios', deviceId: iosHash, appId, versionConfig: testFlight,
    caseId: 'native', caseVersion: '1', policyVersion: '1', steps, recovery: {},
  }));
  store.heartbeat(spare, [{ ...iphone, connectionId: 'spare-iphone', readiness: 'ready' }]);
  assert.equal(store.listDevices(iosHash, primary)[0]?.canInstallBuild, undefined);
  assert.equal(store.claim(primary, [iosHash], [iosHash], false, true, 'installed', true), null,
    'another node preparing the same iPhone does not accept the local connection');
  store.heartbeat(primary, [device, { ...iphone, readiness: 'ready' }]);
  assert.equal(store.listDevices(iosHash, primary)[0]?.canInstallBuild, true);
  assert.equal(store.claim(primary, [iosHash], [iosHash], false, true, 'installed'), null);
  assert.equal(store.claim(primary, [iosHash], [hash], false, true, 'installed', true), null);
  const claim = store.claim(primary, [iosHash], [iosHash], false, true, 'installed', true);
  assert.ok(claim?.buildPhaseManaged);
  assert.equal(claim.hardwareHash, iosHash);
  assert.equal(claim.job.runId, 'ios-native-testflight');
  const timeout = { verdict: 'blocked', preparationIssue: 'install-confirmation-timeout', message: '等待手机确认安装超时。' } as const;
  assert.equal(store.complete(primary, claim.job.runId, claim.leaseToken, timeout), true);
  assert.deepEqual(store.getRun(claim.job.runId)?.result, timeout);
  assert.equal(store.getRun(claim.job.runId)?.reviewPending, undefined);
  const released = store.listDevices().find((item) => item.id === iosHash);
  assert.equal(released?.businessReviewPending, undefined);
  assert.equal(released?.status, 'ready');
});

test('an authoritative late review result is accepted after a preparation interruption', (t) => {
  const { store, batch, advance } = setup(t);
  const claim = store.claim(primary, [hash], [hash], true);
  assert.ok(claim?.buildPhaseManaged);
  advance(100);
  assert.equal(store.getRun(claim.job.runId)?.reviewPending, undefined);
  const late = { verdict: 'needs-review', message: '收到了实际操作结果未确认的报告。' } as const;
  assert.equal(store.complete(primary, claim.job.runId, claim.leaseToken, late), true);
  assert.deepEqual(store.getRun(claim.job.runId)?.result, late);
  assert.equal(store.getRun(claim.job.runId)?.reviewPending, true);
  assert.equal(store.getBatch(batch.batchId)?.status, 'needs-review');
});

test('opening a database without the additive table preserves existing active leases', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'harness-build-phase-upgrade-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const path = join(folder, 'cloud.sqlite');
  let now = 1_000;
  const options = { now: () => now, leaseMs: 100, heartbeatMs: 1_000 };
  const previous = new HarnessStore(path, options);
  previous.enqueue(jobSchema.parse({
    runId: 'existing', platform: 'android', appId, caseId: 'old', caseVersion: '1', policyVersion: '1', steps, recovery: {},
  }));
  previous.heartbeat(primary, [device]);
  const claim = previous.claim(primary, [hash]);
  assert.ok(claim);
  previous.close();
  const file = new DatabaseSync(path);
  file.exec('DROP TABLE harness_build_preparations');
  file.close();

  const reopened = new HarnessStore(path, options);
  t.after(() => reopened.close());
  assert.equal(reopened.getRun('existing')?.status, 'running');
  assert.equal(reopened.beginCase(primary, 'existing', claim.leaseToken), null);
  now += 100;
  assert.equal(reopened.getRun('existing')?.interruptionReason, 'lease-expired');
  assert.equal(reopened.getRun('existing')?.reviewPending, true);
});

test('runner HTTP phase adoption and begin-case require the active authenticated lease', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'harness-build-phase-route-'));
  const database = join(directory, 'cloud.sqlite');
  const operatorToken = 'o'.repeat(32);
  const primaryToken = 'a'.repeat(32);
  const spareToken = 'b'.repeat(32);
  const env = {
    HARNESS_PROJECT_ROOT: directory, HARNESS_DB_PATH: database, HARNESS_REPORT_DIR: join(directory, 'reports'),
    HARNESS_OPERATOR_TOKEN: operatorToken, HARNESS_RUNNER_TOKEN: '',
    HARNESS_RUNNER_NODES: JSON.stringify({ [primary]: primaryToken, [spare]: spareToken }),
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

  async function post(path: string, token: string, payload: object) {
    const fullPath = apiPrefix + path;
    const route = harnessRoutes.find((entry) => entry.method === 'POST' && entry.path === fullPath);
    assert.ok(route && 'handler' in route);
    const raw = new Request('http://127.0.0.1:4111' + fullPath, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify(payload),
    });
    const result = await route.handler({ req: { raw, param: () => undefined } } as never, async () => {});
    assert.ok(result instanceof Response);
    return result;
  }

  assert.equal((await post('/runner/heartbeat', primaryToken, { nodeId: primary, protocolVersion, devices: [device] })).status, 200);
  assert.equal((await post('/batches', operatorToken, {
    batchId: 'http-build', title: '指定构建', platform: 'android', deviceId: hash, appId, versionConfig: build,
    cases: [{ caseId: 'case-one', steps }],
  })).status, 202);
  const buildClaim = { nodeId: primary, protocolVersion, hardwareHashes: [hash], buildHardwareHashes: [hash], buildScope: 'android-oss-phone' };
  assert.equal((await post('/runner/claim', primaryToken, buildClaim)).status, 400);
  const claimed = await post('/runner/claim', primaryToken, { ...buildClaim, supportsBuildPhase: true });
  assert.equal(claimed.status, 200);
  const assignment = assignmentSchema.parse((await claimed.json()).assignment);
  assert.equal(assignment.buildPhaseManaged, true);
  const lease = { nodeId: primary, protocolVersion, runId: assignment.job.runId, leaseToken: assignment.leaseToken };
  assert.equal((await post('/runner/begin-case', operatorToken, lease)).status, 401);
  assert.equal((await post('/runner/begin-case', spareToken, { ...lease, nodeId: spare })).status, 409);
  for (let n = 0; n < 2; n++) {
    const begin = await post('/runner/begin-case', primaryToken, lease);
    assert.equal(begin.status, 200);
    const timing = await begin.json();
    assert.ok(timing.leaseExpiresAt > timing.serverTime);
  }
  const file = new DatabaseSync(database, { readOnly: true });
  try {
    assert.equal(file.prepare('SELECT execution_started FROM harness_build_preparations WHERE run_id = ?')
      .get(assignment.job.runId)?.execution_started, 1);
  } finally {
    file.close();
  }

  const iosHash = 'd'.repeat(64);
  const iphone = { ...device, id: iosHash, hardwareHash: iosHash, platform: 'ios', connectionId: 'iphone-fixture' };
  const heartbeat = await post('/runner/heartbeat', primaryToken, { nodeId: primary, protocolVersion, devices: [device, iphone] });
  assert.equal(heartbeat.status, 200);
  assert.equal((await heartbeat.json()).supportsClaimReceipts, true);
  assert.equal((await post('/batches', operatorToken, {
    batchId: 'http-testflight', title: '指定 TestFlight 构建', platform: 'ios', deviceId: iosHash, appId, versionConfig: testFlight,
    cases: [{ caseId: 'case-one', steps }],
  })).status, 202);
  const requestId = '1d3d6387-a317-4ebf-8f8c-a5ce69cb6300';
  const input = { nodeId: primary, protocolVersion, hardwareHashes: [iosHash], buildHardwareHashes: [iosHash],
    buildScope: 'installed', supportsTestFlight: true, claimRequests: { [iosHash]: requestId } };
  assert.equal((await post('/runner/claim', primaryToken, { ...input, claimRequests: {} })).status, 400);
  const nativeClaim = await post('/runner/claim', primaryToken, input);
  assert.equal(nativeClaim.status, 200);
  const native = assignmentSchema.parse((await nativeClaim.json()).assignment);
  assert.equal(native.buildPhaseManaged, true);
  assert.equal(native.hardwareHash, iosHash);
  assert.equal(native.job.versionConfig?.installMode, 'ios_testflight');
  assert.equal(native.claimRequestId, requestId);
  const repeated = await post('/runner/claim', primaryToken, input);
  assert.equal((await repeated.json()).assignment.leaseToken, native.leaseToken);
  const accept = {nodeId: primary, protocolVersion, runId: native.job.runId, leaseToken: native.leaseToken,
    hardwareHash: iosHash, connectionId: iphone.connectionId};
  assert.equal((await post('/runner/accept-claim', spareToken, accept)).status, 403);
  const accepted = await post('/runner/accept-claim', primaryToken, accept);
  assert.equal(accepted.status, 200);
  assert.notEqual((await accepted.json()).leaseToken, native.leaseToken);
});

test('an opted-in Go Runner owns the leased reset for a pinned runner-delivered build', (t) => {
  const { store } = setup(t, { ...build, delivery: 'runner', clearData: true });
  assert.equal(store.claim(primary, [hash], [hash], true, true, 'android-oss', false), null);
  const claim = store.claim(primary, [hash], [hash], true, true, 'android-oss', false, true);
  assert.ok(claim?.buildPhaseManaged);
});

test('a saved managed build offer can be fetched and accepted on its verified build-only route', t => {
  const { store } = setup(t);
  const keys = { [hash]: 'd0d5453a-9bc1-49f9-84f0-1a4b9c037073' };
  const first = store.claim(primary, [hash], [hash], true, true, 'android-oss', false, false, false, keys);
  assert.ok(first?.buildPhaseManaged);
  store.heartbeat(primary, [{...device, readiness: 'unverified', connectionId: secondRoute}]);
  const hint = { ...device, connectionId: secondRoute, hardwareHash: undefined, readiness: 'unverified' as const, identityUnconfirmed: true };
  store.heartbeat(primary, [hint]);
  assert.equal(store.claim(primary, [], [hash], true, true, 'android-oss', false, false, false, keys), null);
  assert.equal(store.acceptClaim(primary, first.job.runId, hash, secondRoute, first.leaseToken), 'device-unavailable');
  store.heartbeat(primary, [{...device, readiness: 'unverified', connectionId: secondRoute}]);
  const replay = store.claim(primary, [], [hash], true, true, 'android-oss', false, false, false, keys);
  assert.ok(replay?.buildPhaseManaged);
  assert.equal(replay.job.runId,first.job.runId);
  assert.equal(replay.leaseToken,first.leaseToken);
  assert.equal(replay.connectionId,secondRoute);
  const grant = store.acceptClaim(primary, replay.job.runId, hash, secondRoute, replay.leaseToken);
  assert.ok(grant && typeof grant === 'object');
  store.heartbeat(primary, [hint]);
  assert.ok(store.renew(primary, replay.job.runId, grant.leaseToken));
  assert.equal(store.beginCase(primary, replay.job.runId, grant.leaseToken), null);
  store.heartbeat(primary, [{...device, readiness: 'unverified', connectionId: secondRoute}]);
  assert.ok(store.beginCase(primary, replay.job.runId, grant.leaseToken));
  assert.equal(store.acceptClaim(primary, replay.job.runId, hash, secondRoute, replay.leaseToken), null);
});

test('installation prompts describe only waiting builds and a refusal ends before the case', t => {
  const {store, batch} = setup(t);
  const claim = assignmentSchema.parse(store.claim(primary, [hash], [hash], true));
  const key = [primary, claim.job.runId, claim.leaseToken] as const;
  const instruction = '请在手机上下载测试 APK 并点「安装」。';
  assert.equal(store.appendEvent(...key, {sequence: 1, kind: 'preparation', installPrompt: 'testflight', message: instruction}), false);
  assert.ok(store.appendEvent(...key, {sequence: 1, kind: 'preparation', installPrompt: 'android-download', message: instruction}));
  assert.deepEqual(store.overview().runs[0]?.installPrompt, {kind:'android-download', instruction});
  assert.ok(store.appendEvent(...key, {sequence: 2, kind: 'preparation', message: '已核对指定版本。'}));
  assert.equal(store.overview().runs[0]?.installPrompt, undefined);
  assert.ok(store.complete(...key, {verdict:'blocked', preparationIssue:'install-cancelled', message:'手机已取消安装，本次用例未开始。'}));
  const row = store.getBatch(batch.batchId, {includeRecoveryEvents: true})?.cases[0].run;
  assert.equal(row?.result?.preparationIssue, 'install-cancelled');
  assert.equal(row?.caseStartedAt, undefined);
  assert.equal(row?.reviewPending, undefined);
});
