import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { batchCaseSchema, batchSchema, handoffWaitMs, jobSchema, maxHandoffWaitMs, type DeviceReport } from '../src/shared/protocol.js';
import { executionDurationMs } from '../src/cloud/execution-summary.js';
import { HarnessStore } from '../src/cloud/store.js';

const minute = 60_000;
const node = 'mac', deviceId = 'c'.repeat(64), otherId = 'd'.repeat(64);
const target = { using: 'id', value: 'result' };
const manual = { id: 'human', action: 'handoff', prompt: '请完成选择。', target };
const read = { id: 'verify', action: 'assertVisible', target };
const job = { runId: 'waiting', caseId: 'example', deviceId, appId: 'com.example.app', platform: 'android',
  caseVersion: '1', policyVersion: '1', recovery: {}, steps: [manual] };
const phone: DeviceReport = { id: deviceId, hardwareHash: deviceId, connectionId: 'original',
  platform: 'android', model: 'Test phone', connection: 'connected', readiness: 'ready' };

test('the case wait fills only omitted handoff limits; approved snapshots and old 15/30-minute limits round trip', () => {
  const steps = [manual, { ...manual, id: 'short', waitMs: 15 * minute }, { ...manual, id: 'half-hour', waitMs: handoffWaitMs }];
  const input = { ...job, steps, humanWaitMs: maxHandoffWaitMs };
  const entry = batchCaseSchema.parse({ caseId: job.caseId, steps, humanWaitMs: maxHandoffWaitMs });
  const parsed = jobSchema.parse(input);
  assert.deepEqual(parsed.steps.map(s => s.action === 'handoff' && s.waitMs), [maxHandoffWaitMs, 15 * minute, handoffWaitMs]);
  assert.deepEqual(entry.steps, parsed.steps);
  assert.deepEqual(batchCaseSchema.parse(entry), entry);
  assert.deepEqual(jobSchema.parse(parsed), parsed);
  const old = jobSchema.parse(job);
  assert.equal(old.humanWaitMs, undefined);
  assert.equal(old.steps[0].action === 'handoff' && old.steps[0].waitMs, handoffWaitMs);
  assert.throws(() => jobSchema.parse({ ...job, humanWaitMs: maxHandoffWaitMs + 1 }));
  assert.throws(() => jobSchema.parse({ ...job, humanWaitMs: 249 }));
  assert.throws(() => batchCaseSchema.parse({ caseId: 'bad', humanWaitMs: '2 hours', steps }));
});

test('old Runners cannot obtain a new long-wait job or reuse its outstanding offer to accept it', t => {
  for (const input of [{ ...job, humanWaitMs: maxHandoffWaitMs }, { ...job, steps: [{ ...manual, waitMs: maxHandoffWaitMs }] }]) {
    const store = new HarnessStore(':memory:');
    t.after(() => store.close());
    store.heartbeat(node, [phone]);
    store.enqueue(jobSchema.parse(input));
    const keys = { [deviceId]: randomUUID() };
    const claim = (long: boolean) => store.claim(node, [deviceId], [], false, true, undefined, false, false, false, keys, false, false, long);
    assert.equal(claim(false), null);
    const offer = claim(true)!;
    assert.ok(offer);
    assert.equal(claim(false), null);
    assert.equal(store.acceptClaim(node, job.runId, deviceId, phone.connectionId, offer.leaseToken), null);
    assert.deepEqual(claim(true)?.job, offer.job);
    assert.ok(store.acceptClaim(node, job.runId, deviceId, phone.connectionId, offer.leaseToken, false, true));
  }
});

test('a planned or unexpected handoff survives 65 minutes, keeps one request, and excludes its wait from execution', t => {
  for (const challenge of [undefined, 'permission', 'picker'] as const) {
    let now = 1_000;
    const store = new HarnessStore(':memory:', { now: () => now });
    t.after(() => store.close());
    const peer = { ...phone, id: otherId, hardwareHash: otherId, connectionId: 'peer' };
    store.heartbeat(node, [phone, peer]);
    const targetStep = challenge ? { id: 'human', action: 'tap', target: {using: 'id', value: 'open'}, after: target,
      ...(challenge === 'picker' ? { picker: {kind: 'file', label: 'sample.pdf'} } : { permission: {kind: 'camera', choice: 'allow'} }) } : manual;
    const batch = batchSchema.parse({ batchId: 'batch', title: '测试流程', platform: job.platform, deviceId, appId: job.appId,
      cases: [{ caseId: job.caseId, humanWaitMs: maxHandoffWaitMs, steps: [targetStep, read] }] });
    store.enqueueBatch(batch);
    const active = store.claim(node, [deviceId], [], false, true, undefined, false, false, false, undefined, 'scoped', false, true)!;
    assert.equal(active.job.humanWaitMs, maxHandoffWaitMs);
    const { runId } = active.job, token = active.leaseToken;
    now += 1_000;
    const open = () => store.handoff(node, runId, token, 'human', 'open', challenge)!.handoff;
    const original = open();
    assert.equal(original.expiresAt, now + maxHandoffWaitMs);

    // While this phone is reserved, ordinary jobs on the other phone can finish.
    store.enqueue(jobSchema.parse({ ...job, runId: 'peer', deviceId: otherId, steps: [read] }));
    const parallel = store.claim(node, [deviceId, otherId])!;
    assert.equal(parallel.hardwareHash, otherId);
    assert.ok(store.complete(node, 'peer', parallel.leaseToken, { verdict: 'passed', message: 'checked' }));

    // Missed leases and a new port preserve the original deadline and request.
    now += 5 * minute;
    store.heartbeat(node, [{ ...phone, connectionId: 'returned' }, peer]);
    assert.equal(store.reconnect(node, runId, token, otherId), null);
    assert.ok(store.reconnect(node, runId, token, deviceId));
    const reminder = open();
    assert.equal(reminder.reminderCount, 1);
    assert.equal(reminder.expiresAt, original.expiresAt);
    assert.equal(store.replyToHandoff(original.requestId, { decision: 'recheck' }, 'admin')?.state, 'waiting');
    now += 60 * minute;
    store.heartbeat(node, [{ ...phone, connectionId: 'returned' }, peer]);
    assert.ok(store.reconnect(node, runId, token, deviceId));
    assert.equal(open().requestId, original.requestId);
    assert.equal(store.complete(node, runId, token, { verdict: 'passed', message: 'too soon' }), false);
    const proof = { requestId: original.requestId, observedAt: now };
    const observe = () => store.handoff(node, runId, token, 'human', 'observe', challenge, undefined, proof)?.handoff;
    assert.equal(observe()?.state, 'completed');
    assert.equal(observe()?.requestId, original.requestId);
    const receipt = { kind: 'step' as const, stepId: 'human', sequence: 1, message: '原步骤已核实' };
    assert.ok(store.appendEvent(node, runId, token, receipt));
    assert.ok(store.appendEvent(node, runId, token, receipt)); // retransmission
    now += 2_000;
    assert.ok(store.appendEvent(node, runId, token, { kind: 'step', stepId: 'verify', sequence: 2, message: '后续检查已通过' }));
    assert.ok(store.complete(node, runId, token, { verdict: 'passed', message: 'done' }));
    const result = store.getRun(runId)!;
    assert.equal(result.humanRequests, 1);
    assert.equal(result.humanWaitMs, 65 * minute);
    assert.equal(executionDurationMs(result), 3_000);
    assert.deepEqual(result.events.map(e => e.stepId), ['human', 'verify']);
  }
});
