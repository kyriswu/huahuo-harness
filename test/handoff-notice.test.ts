import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { HarnessCaseMemory } from '../src/cloud/case-memory.js';
import { HarnessStore } from '../src/cloud/store.js';
import { jobSchema } from '../src/shared/protocol.js';

const minute = 60_000;
function noticeFixture(t: TestContext, waitMs = 15 * minute) {
  const directory = mkdtempSync(join(tmpdir(), 'harness-notice-'));
  const file = join(directory, 'cloud.sqlite');
  let now = 10_000;
  const store = new HarnessStore(file, { now: () => now, leaseMs: 40 * minute });
  const memory = new HarnessCaseMemory(file);
  const hash = 'a'.repeat(64);
  const node = 'mac';
  const connect = () => store.heartbeat(node, [{ id: hash, hardwareHash: hash, connectionId: 'phone', platform: 'android', model: 'Test', connection: 'connected', readiness: 'ready' }]);
  connect();
  const job = jobSchema.parse({ runId: 'test-run', caseId: 'case', caseVersion: '1', policyVersion: '1', platform: 'android',
    appId: 'com.example.test', deviceId: hash, steps: [{ id: 'h', action: 'handoff', prompt: '处理后核对', target: { using: 'id', value: 'proof' }, waitMs }], recovery: {} });
  store.enqueue(job);
  const assignment = store.claim(node, [hash], [], false, true)!;
  const h = store.handoff(node, job.runId, assignment.leaseToken, 'h', 'open')!.handoff;
  t.after(() => { memory.close(); store.close(); rmSync(directory, { recursive: true, force: true }); });
  const poll = (at: number, online = true) => {
    now = at;
    if (online) connect();
    return store.handoff(node, job.runId, assignment.leaseToken, 'h', 'open')?.handoff;
  };
  return { file, now, h, memory, store, poll, disconnect: () => store.heartbeat(node, []) };
}

test('five-minute reminders persist on the same request even without a notification channel; concurrent polls never duplicate', (t) => {
  const { file, h, now, memory, store, poll } = noticeFixture(t, 20 * minute);
  assert.equal(poll(now+5*minute-1)?.reminderCount, 0);
  const first = poll(now+5*minute)!;
  assert.equal(first.requestId, h.requestId);
  assert.equal(first.expiresAt, h.expiresAt);
  assert.equal(first.reminderCount,1);
  assert.equal(first.lastReminderAt,now+5*minute);
  assert.equal(poll(now+5*minute)?.reminderCount,1);
  assert.equal(store.listHandoffs()[0].lastReminderAt,first.lastReminderAt);
  assert.equal(memory.claimHandoffNotice(first,now+5*minute),'reminder');
  const other = new HarnessCaseMemory(file);
  try {
    assert.equal(other.claimHandoffNotice(first,now+5*minute),undefined);
    const next = poll(now+10*minute)!;
    assert.equal(next.reminderCount,2);
    assert.equal(other.claimHandoffNotice(first,now+10*minute),undefined);
    assert.equal(other.claimHandoffNotice(next,now+10*minute),'reminder');
  } finally { other.close(); }
});

test('feedback resets the reminder timer and repeated rechecks retain their original request, deadline, and first reply', (t) => {
  const { h, now, store, poll, memory } = noticeFixture(t, 20*minute);
  assert.equal(memory.claimHandoffNotice(h,now),'initial');
  memory.markNoticeSent(h.requestId,now);
  const time = now+4*minute;
  poll(time);
  store.saveHandoffObservation(h.requestId,0,'field-1','灯在闪','核对设备');
  assert.equal(poll(time+5*minute-1)?.reminderCount,0);
  const one=poll(time+5*minute)!;
  assert.equal(one.reminderCount,1);
  const first = store.replyToHandoffOutcome(h.requestId,{decision:'recheck'},'feishu')!;
  assert.equal(first.accepted,true);
  assert.equal(memory.claimHandoffNotice(one,time+5*minute),undefined);
  const revision = store.requestHandoffRecheck(h.requestId,'turn-1')!;
  assert.equal(revision.handoff.recheckRevision,1);
  assert.equal(revision.accepted,true);
  assert.equal(store.requestHandoffRecheck(h.requestId,'turn-1')?.accepted,false);
  assert.equal(store.requestHandoffRecheck(h.requestId,'turn-2')?.handoff.recheckRevision,2);
  assert.equal(memory.claimHandoffNotice(one,time+5*minute),undefined);
  assert.equal(store.replyToHandoffOutcome(h.requestId,{decision:'blocked'},'admin')?.accepted,false);
  const next = poll(time+10*minute)!;
  assert.equal(next.reminderCount,2);
  assert.equal(next.recheckRevision,2);
  assert.equal(next.reply?.source,'feishu');
  assert.equal(next.expiresAt,h.expiresAt);
  assert.equal(memory.claimHandoffNotice(next,time+10*minute),'reminder');
});

test('offline or closed phones cannot emit queued reminders and polling after a long absence never catches up missed rounds', (t) => {
  const { now, h, poll, disconnect, store, memory } = noticeFixture(t,20*minute);
  const due=poll(now+5*minute)!;
  disconnect();
  assert.equal(memory.claimHandoffNotice(due,now+5*minute),undefined);
  assert.equal(poll(now+10*minute,false),undefined);
  assert.equal(store.listHandoffs()[0].reminderCount,1);
  const late=poll(now+15*minute)!;
  assert.equal(late.reminderCount,2);
  assert.equal(memory.claimHandoffNotice(due,now+15*minute),undefined);
  assert.equal(store.replyToHandoffOutcome(h.requestId,{decision:'blocked'},'admin')?.accepted,true);
  assert.equal(store.requestHandoffRecheck(h.requestId,'late')?.accepted,false);
  assert.equal(memory.claimHandoffNotice(late,now+15*minute),undefined);
  assert.equal(poll(h.expiresAt)?.state,'expired');
  assert.equal(memory.claimHandoffNotice(h,h.expiresAt),undefined);
  assert.equal(store.requestHandoffRecheck(h.requestId,'expired')?.accepted,false);
});

test('an initial notification received late does not cause an immediate second notification', (t) => {
  const { now,h,poll,memory }=noticeFixture(t);
  assert.equal(memory.claimHandoffNotice(h,now),'initial');
  poll(now+4*minute);
  assert.equal(memory.claimHandoffNotice(h,now+4*minute),'initial');
  memory.markNoticeSent(h.requestId,now+4*minute);
  const due=poll(now+5*minute)!;
  assert.equal(memory.claimHandoffNotice(due,now+5*minute),undefined);
  poll(now+9*minute);
  assert.equal(memory.claimHandoffNotice(due,now+9*minute),'reminder');
});
