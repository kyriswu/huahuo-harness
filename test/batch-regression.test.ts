import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createHonoServer } from '@mastra/deployer/server';
import { mastra } from '../src/mastra/index.js';
import { apiPrefix, assignmentSchema, protocolVersion } from '../src/shared/protocol.js';

test('regressions reuse the original ordered definitions, choose a build, and retain independent, retryable ancestry', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'huahuo-regression-'));
  const operator = 'operator'.repeat(5), runner = 'runner'.repeat(6);
  const env = {
    HARNESS_PROJECT_ROOT: directory, HARNESS_DB_PATH: join(directory, 'batches.sqlite'),
    HARNESS_REPORT_DIR: join(directory, 'reports'), HARNESS_OPERATOR_TOKEN: operator,
    HARNESS_RUNNER_TOKEN: runner, HARNESS_NODE_ID: 'test-mac', HARNESS_RUNNER_NODES: '', HARNESS_ALLOW_SCREENSHOTS: '0',
    HARNESS_IOS_APP_ID: 'com.keyouxiang.huahuoai',
  };
  const old = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(directory, { recursive: true, force: true });
  });
  const app = await createHonoServer(mastra, { tools: {}, browserStream: false });
  const call = (path: string, body?: object, token = operator) => app.request('http://127.0.0.1:4111' + apiPrefix + path, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const a = 'a'.repeat(64), b = 'b'.repeat(64), c = 'c'.repeat(64), d = '9'.repeat(64);
  const devices = [a, b, c, d].map((id, i) => ({ id, hardwareHash: id, connectionId: 'test-' + i,
    platform: i === 2 ? 'ios' : 'android', model: 'fixture', connection: 'connected', readiness: 'ready' }));
  assert.equal((await call('/runner/heartbeat', { nodeId: 'test-mac', protocolVersion, devices }, runner)).status, 200);
  const build = { installMode: 'android_oss', ossUrl: 'https://builds.example.test/test.apk', fileHash: 'd'.repeat(64),
    expectedVersion: '1.0', delivery: 'phone' };
  const cases = ['phone', 'code'].map((id) => ({ caseId: id, caseVersion: 'v2', policyVersion: 'v1',
    ...(id === 'phone' ? { publicDocumentScreenshot: { startText: '开头', endText: '正文完' } } : {}),
    businessContext: { goal: '核对 ' + id, passCondition: id + ' 可见', rules: [{ source: '登录页说明', text: '应显示 ' + id }] },
    steps: [{ id: 'visible', action: 'assertVisible', target: { using: 'id', value: id } }] }));
  const parent = { batchId: 'root', deviceId: a, platform: 'android', appId: 'com.example.test', title: '登录页', versionConfig: build, cases };
  assert.equal((await call('/batches', parent)).status, 202);
  const regress = (id: string, body: object, token = operator) => call('/batches/' + id + '/regressions', body, token);
  const first = { batchId: 'child', deviceId: b, versionMode: 'original' };
  assert.equal((await regress('root', first, 'unauthorized')).status, 401);
  assert.equal((await regress('root', { ...first, cases: [] })).status, 400);
  assert.equal((await regress('root', { ...first, batchId: 'root' })).status, 400);
  assert.equal((await regress('missing', first)).status, 404);
  assert.equal((await regress('root', { ...first, deviceId: c })).status, 409);
  assert.equal((await regress('root', { ...first, deviceId: 'e'.repeat(64) })).status, 409);
  assert.equal((await regress('root', { ...first, versionMode: 'configured', versionConfig: {
    installMode: 'ios_testflight', expectedVersion: '1.0', expectedBuild: '1', testflightUrl: 'https://testflight.apple.com/join/abcd1234',
  } })).status, 400);
  const [one, duplicate] = await Promise.all([regress('root', first), regress('root', first)]);
  assert.equal(one.status, 202);
  assert.equal(duplicate.status, 202);
  const child = (await one.json()).batch;
  assert.deepEqual(child.runs[0].job.publicDocumentScreenshot, cases[0].publicDocumentScreenshot);
  assert.equal(child.runs[1].job.publicDocumentScreenshot, undefined);
  assert.deepEqual(child, (await duplicate.json()).batch);
  const root = (await (await call('/batches/root')).json()).batch;
  const reportPage = await (await call('/batches/root?view=report')).json();
  assert.deepEqual(reportPage.batch.cases[0].recoveryEvents, []);
  assert.equal(root.cases[0].evidence, undefined);
  assert.deepEqual(reportPage.batch.cases[0].evidence, { fields: [
    { label: '测试目标', value: '核对 phone' }, { label: '通过条件', value: 'phone 可见' },
  ], receipts: {} });
  assert.equal(root.parentBatchId, undefined);
  assert.equal(root.deviceId, a);
  assert.deepEqual(root.children.map((entry: { batchId: string }) => entry.batchId), ['child']);
  assert.deepEqual(child.cases.map((r: { case: object }) => r.case), root.cases.map((r: { case: object }) => r.case));
  assert.equal(child.parentBatchId, 'root');
  assert.equal(child.deviceId, b);
  assert.deepEqual(child.versionConfig, build);
  assert.notEqual(child.runs[0].job.runId, root.runs[0].job.runId);
  assert.equal(child.runs[1].job.buildCheckOnly, true);
  assert.equal((await regress('root', { ...first, versionMode: 'installed' })).status, 409);
  const second = await regress('child', { batchId: 'grandchild', deviceId: d, versionMode: 'installed' });
  assert.equal(second.status, 202);
  const grand = (await second.json()).batch;
  assert.equal(grand.parentBatchId, 'child');
  assert.equal(grand.versionConfig, undefined);
  assert.equal(grand.runs[0].job.versionConfig, undefined);
  for (const [index, verdict] of (['passed', 'failed'] as const).entries()) {
    const assignment = await call('/runner/claim', { nodeId: 'test-mac', protocolVersion, hardwareHashes: [d] }, runner);
    const claim = assignmentSchema.parse((await assignment.json()).assignment);
    assert.equal(claim.job.runId, grand.runs[index].job.runId);
    assert.equal(claim.job.caseId, cases[index].caseId);
    assert.deepEqual(claim.job.businessContext, cases[index].businessContext);
    const picture = index === 0 ? { screenshot: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', screenshotScope: 'document' } : {};
    const recorded = await call('/runner/result', { nodeId: 'test-mac', protocolVersion, runId: claim.job.runId,
      leaseToken: claim.leaseToken, result: { verdict, stepId: 'visible', message: 'test observation', ...picture } }, runner);
    assert.equal(recorded.status, 200);
  }
  const finished = (await (await call('/batches/grandchild?view=report')).json()).batch;
  assert.equal(finished.runs[0].result.screenshotScope, undefined);
  assert.equal((await call('/runs/' + grand.runs[0].job.runId + '/screenshot')).status, 404);
  assert.equal(finished.finished, 2);
  assert.equal(finished.status, 'completed');
  assert.deepEqual(finished.runs.map((r: { result: { verdict: string } }) => r.result.verdict), ['passed', 'failed']);
  assert.equal((await (await call('/batches/child')).json()).batch.finished, 0);
  assert.equal((await (await call('/batches/root')).json()).batch.finished, 0);
  const markdown = await (await call('/batches/grandchild/report')).text();
  assert.match(markdown, /状态 · 通过/);
  assert.match(markdown, /状态 · 失败/);
  assert.equal((await regress('child', { ...first, batchId: 'root', deviceId: a })).status, 409);
  assert.equal((await regress('root', { ...first, batchId: 'missing-apk', versionMode: 'apk', apkId: 'e'.repeat(64) })).status, 404);
  const different = await regress('root', { ...first, batchId: 'other-build', versionMode: 'configured', versionConfig: { ...build, expectedVersion: '2.0' } });
  assert.equal(different.status, 202);
  assert.equal((await different.json()).batch.runs[0].job.versionConfig.expectedVersion, '2.0');
  const reuse = await regress('child', { batchId: 'history-build', deviceId: a, versionMode: 'previous', versionBatchId: 'other-build' });
  assert.equal(reuse.status, 202);
  const replayed = (await reuse.json()).batch;
  assert.equal(replayed.parentBatchId, 'child');
  assert.equal(replayed.versionConfig.expectedVersion, '2.0');
  assert.equal((await regress('root', { ...first, batchId: 'unknown-build', versionMode: 'previous', versionBatchId: 'grandchild' })).status, 400);
  assert.match(await (await call('/batches/grandchild/report')).text(), /回归自批次 \| child/);
  assert.doesNotMatch(await (await call('/batches/root/report')).text(), /回归自批次/);
  const iosParent = { ...parent, batchId: 'ios-parent', platform: 'ios', deviceId: c, versionConfig: undefined };
  assert.equal((await call('/batches', iosParent)).status, 202);
  const tf = { installMode: 'ios_testflight', expectedVersion: '2.0', expectedBuild: '10', testflightUrl: 'https://testflight.apple.com/join/abcd1234' };
  assert.equal((await regress('ios-parent', { batchId: 'wrong-app-build', deviceId: c, versionMode: 'previous', versionBatchId: 'other-build' })).status, 400);
  const ios = await regress('ios-parent', { batchId: 'ios-child', deviceId: c, versionMode: 'configured', versionConfig: tf });
  assert.equal(ios.status, 202);
  const iosChild = (await ios.json()).batch;
  assert.equal(iosChild.runs[0].job.versionConfig.expectedBuild, '10');
  assert.equal(iosChild.appId, iosParent.appId);

  await t.test('historical iOS regressions target the migrated app and only reuse builds from that app', async () => {
    const oldApp = 'com.hangzhouchuda.huahuoai', newApp = env.HARNESS_IOS_APP_ID;
    const legacy = { ...iosParent, batchId: 'legacy-ios', appId: oldApp };
    const legacyBuild = { ...legacy, batchId: 'legacy-ios-build', versionConfig: tf };
    const currentBuild = { ...legacy, batchId: 'current-ios-build', appId: newApp, versionConfig: { ...tf, expectedBuild: '11' } };
    for (const batch of [legacy, legacyBuild, currentBuild]) {
      assert.equal((await call('/batches', batch)).status, 202);
    }
    const current = await regress(legacyBuild.batchId, { batchId: 'migrated-installed', deviceId: c, versionMode: 'installed' });
    assert.equal(current.status, 202);
    const child = (await current.json()).batch;
    assert.equal(child.appId, newApp);
    assert.equal(child.runs[0].job.appId, newApp);
    assert.equal(child.parentBatchId, legacyBuild.batchId);
    assert.equal(child.versionConfig, undefined);
    const savedParent = (await (await call('/batches/' + legacyBuild.batchId)).json()).batch;
    assert.equal(savedParent.appId, oldApp);
    assert.deepEqual(savedParent.versionConfig, tf);
    assert.deepEqual(child.cases.map((entry: { case: object }) => entry.case), savedParent.cases.map((entry: { case: object }) => entry.case));

    const originalInstalled = await regress(legacy.batchId, { batchId: 'migrated-original-installed', deviceId: c, versionMode: 'original' });
    assert.equal(originalInstalled.status, 202);
    assert.equal((await originalInstalled.json()).batch.appId, newApp);

    const versions = await (await call('/batches/' + legacyBuild.batchId + '/versions')).json();
    assert.equal(versions.appId, newApp);
    assert.deepEqual(versions.versions.map((entry: { batchId: string }) => entry.batchId), [currentBuild.batchId]);
    const reuseNew = await regress(legacyBuild.batchId, { batchId: 'migrated-previous', deviceId: c, versionMode: 'previous', versionBatchId: currentBuild.batchId });
    assert.equal(reuseNew.status, 202);
    const previous = (await reuseNew.json()).batch;
    assert.equal(previous.appId, newApp);
    assert.equal(previous.runs[0].job.versionConfig.expectedBuild, '11');

    const reuseOld = await regress(legacyBuild.batchId, { batchId: 'migrated-old-build', deviceId: c, versionMode: 'original' });
    assert.equal(reuseOld.status, 409);
    assert.match((await reuseOld.json()).error, /设备已安装版本/);
    const oldPrevious = await regress(legacyBuild.batchId, { batchId: 'migrated-old-previous', deviceId: c, versionMode: 'previous', versionBatchId: legacyBuild.batchId });
    assert.equal(oldPrevious.status, 400);

    process.env.HARNESS_IOS_APP_ID = oldApp;
    try {
      const retained = await regress(legacyBuild.batchId, { batchId: 'legacy-still-approved', deviceId: c, versionMode: 'original' });
      assert.equal(retained.status, 202);
      assert.equal((await retained.json()).batch.appId, oldApp);
    } finally {
      process.env.HARNESS_IOS_APP_ID = newApp;
    }
  });

  const surfaceCases = [{ caseId: 'permission-and-picker', steps: [
    { id: 'record', action: 'tap', target: { using: 'id', value: 'record' }, after: { using: 'id', value: 'denied' },
      permission: { kind: 'microphone', choice: 'deny', requirePrompt: true } },
    { id: 'import', action: 'tap', target: { using: 'id', value: 'import' }, after: { using: 'id', value: 'preview' },
      picker: { kind: 'file', label: 'test.pdf' } },
  ] }];
  const surfaceParent = await call('/batches', { ...parent, batchId: 'surface-parent', cases: surfaceCases });
  assert.equal(surfaceParent.status, 202);
  const replay = await regress('surface-parent', { batchId: 'surface-replay', deviceId: d, versionMode: 'installed' });
  assert.equal(replay.status, 202);
  const replaySteps = (await replay.json()).batch.runs[0].job.steps;
  assert.deepEqual(replaySteps, surfaceCases[0].steps.map(step => ({ ...step, timeoutMs: 5000, repeatSafe: false })));
});
