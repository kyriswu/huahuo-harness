import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HarnessStore } from '../src/cloud/store.js';
import { batchSchema, type DeviceReport } from '../src/shared/protocol.js';

test('an unattended 15-minute text handoff blocks only its case and releases the same phone to the next case', (t) => {
  let now = 1_000;
  const store = new HarnessStore(':memory:', { now: () => now, leaseMs: 30_000, heartbeatMs: 45_000 });
  t.after(() => store.close());
  const nodeId = 'mac-fixture';
  const hardwareHash = 'b'.repeat(64);
  const device: DeviceReport = {
    id: hardwareHash, hardwareHash, platform: 'android', connectionId: 'test-phone', model: 'Android fixture',
    connection: 'connected', readiness: 'ready',
  };
  const waitMs = 15 * 60_000;
  const stepId = 'confirm-import';
  const batch = batchSchema.parse({
    batchId: 'unattended-import', title: '文件导入与登录页', platform: device.platform,
    deviceId: hardwareHash, appId: 'com.hangzhouchuda.huahuoai',
    cases: [
      { caseId: 'import', steps: [{
        action: 'handoff', id: stepId, target: { using: 'id', value: 'import_status' }, expectedText: '导入完成',
        prompt: '请在手机上确认文件导入。', completionDescription: '导入状态显示「导入完成」。', waitMs,
      }] },
      { caseId: 'login', steps: [{
        action: 'assertVisible', id: 'title', target: { using: 'accessibility id', value: '验证码登录' },
      }] },
    ],
  });
  store.heartbeat(nodeId, [device]);
  store.enqueueBatch(batch);
  const claim = () => store.claim(nodeId, [hardwareHash], [], false, true);
  const first = claim();
  assert.ok(first);
  assert.equal(first.job.caseId, 'import');
  assert.equal(first.deviceId, hardwareHash);
  const waiting = store.handoff(nodeId, first.job.runId, first.leaseToken, stepId, 'open')?.handoff;
  assert.ok(waiting);
  const deadline = now + waitMs;
  assert.equal(waiting.expiresAt, deadline);

  // The phone stays connected. No matching UI observation or operator reply arrives.
  while (now + 10_000 < deadline) {
    now += 10_000;
    store.heartbeat(nodeId, [device]);
    assert.ok(store.renew(nodeId, first.job.runId, first.leaseToken));
    assert.deepEqual(store.listHandoffs(nodeId), [waiting]);
  }
  now = deadline - 1;
  assert.deepEqual(store.listHandoffs(nodeId), [waiting]);
  assert.equal(claim(), null);

  now = deadline;
  const expired = store.listHandoffs(nodeId);
  assert.deepEqual(expired, [{ ...waiting, state: 'expired' }]);
  const runnerView = store.handoff(nodeId, first.job.runId, first.leaseToken, stepId, 'expire');
  assert.deepEqual(runnerView?.handoff, expired[0]);
  assert.equal(store.complete(nodeId, first.job.runId, first.leaseToken, {
    verdict: 'blocked', stepId, message: '等待 15 分钟后仍未看到「导入完成」。',
  }), true);

  const second = claim();
  assert.ok(second);
  assert.equal(second.job.caseId, 'login');
  assert.equal(second.deviceId, first.deviceId);
  assert.equal(store.complete(nodeId, second.job.runId, second.leaseToken, {
    verdict: 'passed', message: '登录页标题可见。',
  }), true);
  const result = store.getBatch(batch.batchId);
  assert.equal(result?.status, 'completed');
  assert.deepEqual(result?.runs.map(({ job, result }) => [job.caseId, result?.verdict]), [
    ['import', 'blocked'], ['login', 'passed'],
  ]);
});
