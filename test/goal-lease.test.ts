import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { HarnessStore } from '../src/cloud/store.js';
import { goalAssignmentSchema, jobSchema } from '../src/shared/protocol.js';

test('only a capable Runner can claim a goal and the case queue shares its lease', t => {
  const store = new HarnessStore(':memory:');
  t.after(() => store.close());
  const device = 'a'.repeat(64), app = 'com.example.app', id = randomUUID();
  const phone = { id: device, hardwareHash: device, connectionId: 'usb', platform: 'android', model: 'Lab',
    connection: 'connected', readiness: 'ready' } as const;
  store.heartbeat('mac', [phone]);
  store.enqueueGoal({ id, conversation: randomUUID(), device, app, platform: 'android', goal: '测试' });
  assert.equal(store.claim('mac'), null);
  const keys = { [device]: randomUUID() };
  const claim = () => store.claim('mac', [device], [], false, false, undefined, false, false, false,
    keys, false, false, false, false, false, false, device);
  const offer = goalAssignmentSchema.parse(claim());
  assert.equal(claim()?.leaseToken, offer.leaseToken);
  assert.equal(store.goalLease('mac', id, offer.leaseToken, device, 'usb'), undefined);
  const lease = store.acceptClaim('mac', id, device, 'usb', offer.leaseToken);
  assert.ok(lease && typeof lease === 'object');
  store.enqueue(jobSchema.parse({ runId: 'old', platform: 'android', appId: app, deviceId: device, caseId: 'old',
    caseVersion: '1', policyVersion: '1', steps: [{ id: 'wait', action: 'wait', target: { using: 'id', value: 'test' } }], recovery: {} }));
  assert.equal(store.claim('mac'), null);
  assert.equal(store.goalLease('mac', id, lease.leaseToken, device, 'stale'), undefined);
  assert.equal(store.goalLease('mac', id, lease.leaseToken, device, 'usb')?.runId, id);
  assert.ok(store.finishGoal('mac', id, lease.leaseToken, false));
  assert.equal(store.claim('mac')?.job.runId, 'old');
});
