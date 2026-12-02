import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createHonoServer } from '@mastra/deployer/server';
import { mastra } from '../src/mastra/index.js';
import { apiPrefix, assignmentSchema, protocolVersion } from '../src/shared/protocol.js';

// A stored ZIP with an AndroidManifest.xml entry for transport tests.
const apk = Buffer.from('UEsDBBQAAAAAAAAAIQBntqrgEgAAABIAAAATAAAAQW5kcm9pZE1hbmlmZXN0LnhtbEFQSyB1cGxvYWQgZml4dHVyZVBLAQIUAxQAAAAAAAAAIQBntqrgEgAAABIAAAATAAAAAAAAAAAAAACAAQAAAABBbmRyb2lkTWFuaWZlc3QueG1sUEsFBgAAAAABAAEAQQAAAEMAAAAAAA==', 'base64');
const apkId = createHash('sha256').update(apk).digest('hex');

test('Cloud streams an uploaded APK exclusively to the Runner holding its active task lease', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'harness-task-apk-'));
  const apkDirectory = join(directory, 'apks');
  const operator = 'o'.repeat(32);
  const runnerA = 'a'.repeat(32);
  const runnerB = 'b'.repeat(32);
  const publisher = 'p'.repeat(32);
  const inspector = join(directory, 'inspect-apk');
  const manifest = "package: name='com.example.app' versionCode='17' versionName='1.7'";
  writeFileSync(inspector, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const env = {
    HARNESS_PROJECT_ROOT: directory,
    HARNESS_DB_PATH: join(directory, 'cloud.sqlite'),
    HARNESS_REPORT_DIR: join(directory, 'reports'),
    HARNESS_APK_DIR: apkDirectory,
    HARNESS_OPERATOR_TOKEN: operator, HARNESS_APK_PUBLISH_TOKEN: publisher, HARNESS_AAPT2_PATH: inspector,
    HARNESS_RUNNER_TOKEN: '',
    HARNESS_RUNNER_NODES: JSON.stringify({ 'runner-a': runnerA, 'runner-b': runnerB }),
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

  const app = await createHonoServer(mastra, { tools: {}, browserStream: false });
  const post = (path: string, token: string, body: BodyInit, type = 'application/json', headers: Record<string, string> = {}) => {
    const init = {
      method: 'POST', body, duplex: 'half' as const,
      headers: { authorization: `Bearer ${token}`, 'content-type': type, ...headers },
    };
    return app.request(`http://127.0.0.1:4111${apiPrefix}${path}`, init);
  };
  const runnerPost = (path: string, body: object, token = runnerA, nodeId = 'runner-a') =>
    post(`/runner/${path}`, token, JSON.stringify({ nodeId, protocolVersion, ...body }));
  const upload = (token: string, body: BodyInit, headers?: Record<string, string>) =>
    post('/apk', token, body, 'application/octet-stream', headers);
  const streamedApk = () => new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(apk.subarray(0, 3));
      controller.enqueue(apk.subarray(3));
      controller.close();
    },
  });
  assert.equal((await upload(runnerA, apk)).status, 401);
  assert.equal((await post('/apk', operator, 'wrong content type', 'text/plain')).status, 415);
  assert.equal((await upload(operator, apk, { 'content-length': '536870913' })).status, 413);
  assert.equal((await upload(operator, 'not an APK')).status, 400);
  assert.deepEqual(readdirSync(apkDirectory), []);

  const publish = (token: string) => post('/apk?publish=1', token, streamedApk(), 'application/octet-stream');
  assert.equal((await publish(runnerA)).status, 401);
  assert.equal((await upload(publisher, apk)).status, 401);
  assert.equal((await publish(publisher)).status, 422);
  assert.deepEqual(readdirSync(apkDirectory), []);

  const deviceId = createHash('sha256').update('android-test').digest('hex');
  const batch = {
    batchId: 'apk-batch', title: 'Android APK task', deviceId, platform: 'android', appId: 'com.example.app', apkId,
    cases: [{ caseId: 'home', steps: [{ id: 'home', action: 'assertVisible', target: { using: 'accessibility id', value: 'Home' } }] }],
  };
  assert.equal((await post('/batches', operator, JSON.stringify(batch))).status, 404);
  const uploads = await Promise.all([upload(operator, streamedApk()), upload(operator, streamedApk())]);
  for (const response of uploads) {
    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), { apkId });
  }
  assert.deepEqual(readdirSync(apkDirectory), [`${apkId}.apk`]);

  writeFileSync(inspector, '#!/bin/sh\necho "' + manifest + '"\n');
  const releases = await Promise.all([publish(publisher), publish(operator)]);
  assert.deepEqual(await releases[0]!.json(), await releases[1]!.json());
  const listed = await app.request('http://localhost' + apiPrefix + '/android-builds?appId=com.example.app', {
    headers: { authorization: 'Bearer ' + publisher },
  });
  const { builds } = await listed.json();
  assert.equal(builds.length, 1);
  assert.deepEqual([builds[0].apkId, builds[0].appId, builds[0].versionCode, builds[0].versionName], [apkId, 'com.example.app', 17, '1.7']);
  assert.equal((await post('/batches', publisher, JSON.stringify(batch))).status, 401);
  assert.deepEqual(readdirSync(apkDirectory), [apkId + '.apk']);

  const devices = [{
    id: deviceId, hardwareHash: deviceId, connectionId: 'wireless', platform: 'android', model: 'Test Android',
    connection: 'connected', readiness: 'ready',
  }];
  assert.equal((await runnerPost('heartbeat', { devices })).status, 200);
  assert.equal((await post('/batches', operator, JSON.stringify(batch))).status, 202);
  const visibleDevice = async () => (await (await app.request('http://localhost' + apiPrefix + '/devices', {
    headers: { authorization: 'Bearer ' + operator },
  })).json()).devices[0];
  const installedOnly = await runnerPost('claim', { hardwareHashes: [deviceId], buildScope: 'installed' });
  assert.equal(installedOnly.status, 200);
  assert.equal((await installedOnly.json()).assignment, null);
  assert.equal((await visibleDevice()).canInstallHostedApk, undefined);
  const claimed = await runnerPost('claim', { hardwareHashes: [deviceId], buildScope: 'uploaded-apk' });
  const assignment = assignmentSchema.parse((await claimed.json()).assignment);
  assert.equal(assignment.job.apkId, apkId);
  assert.equal((await visibleDevice()).canInstallHostedApk, true);
  const lease = { runId: assignment.job.runId, leaseToken: assignment.leaseToken };
  assert.equal((await runnerPost('apk', lease, operator)).status, 401);
  assert.equal((await runnerPost('apk', lease, runnerB)).status, 403);
  assert.equal((await runnerPost('apk', lease, runnerB, 'runner-b')).status, 409);
  assert.equal((await runnerPost('apk', { ...lease, leaseToken: randomUUID() })).status, 409);
  assert.equal((await runnerPost('apk', { ...lease, apkId })).status, 400);
  const download = await runnerPost('apk', lease);
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('content-type'), 'application/octet-stream');
  assert.equal(download.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), apk);
  assert.equal((await runnerPost('result', { ...lease, result: { verdict: 'passed', message: 'Home is visible.' } })).status, 200);
  assert.equal((await runnerPost('apk', lease)).status, 409);
  const hosted = { ...batch, batchId: 'from-library', apkId: undefined, androidBuild: 'latest' };
  const saved = await post('/batches', operator, JSON.stringify(hosted));
  assert.equal(saved.status, 202);
  assert.equal((await saved.json()).batch.hostedBuild.apkId, apkId);
  for (const [versionMode, androidBuild, expected] of [
    ['original', undefined, apkId], ['hosted', apkId, apkId], ['hosted', 'latest', apkId], ['installed', undefined, undefined],
  ] as const) {
    const reply = await post('/batches/from-library/regressions', operator, JSON.stringify({
      batchId: randomUUID(), deviceId, versionMode, androidBuild,
    }));
    assert.equal(reply.status, 202);
    assert.equal((await reply.json()).batch.runs[0].job.apkId, expected);
  }
  const next = await runnerPost('claim', { hardwareHashes: [deviceId], buildScope: 'uploaded-apk' });
  assert.equal(assignmentSchema.parse((await next.json()).assignment).job.apkId, apkId);
});
