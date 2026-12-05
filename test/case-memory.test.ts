import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HarnessStore } from '../src/cloud/store.js';
import { HarnessCaseMemory, invalidatePendingVisualActions } from '../src/cloud/case-memory.js';
import { assignmentSchema, batchSchema, jobSchema, type JobEvent } from '../src/shared/protocol.js';

const proof = { id: 'handoff', action: 'handoff', target: { using: 'id', value: 'profile-name' }, expectedText: 'QA account', prompt: 'Complete sign-in on the test phone.' } as const;
const fixture = () => jobSchema.parse({
  runId: 'run-a', caseId: 'case-a', caseVersion: '1', policyVersion: '1',
  platform: 'android', appId: 'com.example.test', recovery: {},
  steps: [{ id: 'first', action: 'assertVisible', target: { using: 'id', value: 'sign-in' } }, proof],
});

test('verified handoff experience survives reopening SQLite and never puts another case’s events in the current context', (context) => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-case-memory-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const database = join(dir, 'cloud.sqlite');
  const first = new HarnessCaseMemory(database);
  const job = fixture();
  const step = job.steps[1];
  assert.equal(step.action, 'handoff');
  if (step.action !== 'handoff') throw new Error('Invalid test fixture');
  first.rememberHandoff(job, step, 'receipt');
  first.rememberHandoff(job, step, 'receipt');
  first.close();
  const memory = new HarnessCaseMemory(database);
  context.after(() => memory.close());
  const scoped = memory.context(job, 'first', []);
  assert.equal(scoped.upcoming[0].previouslyVerifiedInThisCaseVersion, true);
  const action = { ...job, steps: [job.steps[0], { ...step, verifyAction: true as const }] };
  assert.equal(memory.context(action, 'first', []).upcoming[0].previouslyVerifiedInThisCaseVersion, undefined);
  memory.rememberHandoff(action, { ...step, verifyAction: true }, 'cross-page', null, 'observed-transition');
  assert.equal(memory.context(action, 'first', []).upcoming[0].previouslyVerifiedInThisCaseVersion, true);
  const otherOrigin = { ...action, steps: [{ ...job.steps[0], target: { using: 'id' as const, value: 'preview' } }, action.steps[1]] };
  assert.equal(memory.context(otherOrigin, 'first', []).upcoming[0].previouslyVerifiedInThisCaseVersion, undefined);
  assert.deepEqual(scoped.recentSteps, []);
  const other = memory.context({ ...job, caseId: 'case-b' }, 'first', [
    { sequence: 1, stepId: 'first', kind: 'step', message: 'Do not send this raw note to the AI.' },
  ]);
  assert.equal(other.upcoming[0].previouslyVerifiedInThisCaseVersion, false);
  assert.equal(other.upcoming[0].previouslyVerifiedInAnotherCase, true);
  assert.deepEqual(other.recentSteps, [{ kind: 'step', id: 'first' }]);
  assert.equal(memory.context({ ...job, platform: 'ios' }, 'first', []).upcoming[0].previouslyVerifiedInAnotherCase, undefined);
});

test('notification claim prevents repeats and permits retry after a transient send failure', () => {
  const memory = new HarnessCaseMemory(':memory:');
  try {
    assert.equal(memory.claimNotice('receipt', 1_000), true);
    assert.equal(memory.claimNotice('receipt', 1_001), false);
    assert.equal(memory.claimNotice('receipt', 61_000), true);
    memory.markNoticeSent('receipt');
    assert.equal(memory.claimNotice('receipt', 180_000), false);
  } finally { memory.close(); }
});

test('a replay keeps the visual report disposition and fresh operator evidence retires a pending pairing request', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-pairing-decision-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'case.sqlite');
  const memory = new HarnessCaseMemory(path), db = new DatabaseSync(path);
  t.after(() => { memory.close(); db.close(); });
  for (const disposition of ['needs-review', 'pairing-button'] as const) {
    const job = { ...fixture(), runId: disposition };
    const reserve = () => memory.reserveVisualTurn(job, 'first', 1, undefined, null, 'missing-target', 'a'.repeat(64));
    const reservation = reserve();
    assert.ok(reservation.state === 'reserved');
    assert.ok(memory.finishVisualTurn(job, 'first', 1, { decision: 'report', disposition }, reservation.token));
    const replay = reserve();
    assert.ok(replay.state === 'decided' && replay.suggestion.disposition === disposition);
    invalidatePendingVisualActions(db, job.runId);
    const fresh = reserve();
    assert.ok(fresh.state === 'decided');
    assert.equal(fresh.suggestion.disposition, disposition === 'needs-review' ? disposition : undefined);
  }
});

test('a reserved visual turn survives restart, replays only its own observation and enforces per-step order and budget', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-visual-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'cloud.sqlite');
  const job = fixture();
  const digest = 'a'.repeat(64);
  let now = 1000;
  const first = new HarnessCaseMemory(path, () => now);
  function reserve(memory: HarnessCaseMemory, round: number, previous?: 'screen-changed' | 'target-still-missing', batch = 'batch', observation = digest, step = 'first') {
    return memory.reserveVisualTurn(job, step, round, previous, batch, 'missing-target', observation);
  }
  assert.equal(reserve(first, 2, 'screen-changed').state, 'conflict');
  const owner = reserve(first, 1);
  assert.ok(owner.state === 'reserved');
  const other = new HarnessCaseMemory(path, () => now);
  assert.equal(reserve(other, 1).state, 'in-flight');
  first.close();
  assert.equal(reserve(other, 2, 'screen-changed').state, 'conflict');
  now += 30_000;
  const replacement = reserve(other, 1);
  assert.ok(replacement.state === 'reserved');
  assert.equal(other.finishVisualTurn(job, 'first', 1, { decision: 'report' }, owner.token), false);
  assert.equal(other.finishVisualTurn(job, 'first', 1, { decision: 'wait' }, replacement.token), true);
  const replay = reserve(other, 1);
  assert.ok(replay.state === 'decided' && replay.suggestion.decision === 'wait');
  assert.equal(reserve(other, 1, undefined, 'batch', 'b'.repeat(64)).state, 'conflict');
  assert.equal(reserve(other, 2, 'screen-changed', 'unrelated').state, 'conflict');
  const second = reserve(other, 2, 'screen-changed');
  assert.ok(second.state === 'reserved');
  assert.equal(reserve(other, 1).state, 'conflict');
  assert.equal(other.finishVisualTurn(job, 'first', 2, { decision: 'navigate', targetText: '验证码登录' }, second.token), true);
  const third = reserve(other, 3, 'target-still-missing');
  assert.ok(third.state === 'reserved');
  assert.equal(reserve(other, 4, 'target-still-missing').state, 'conflict');
  assert.equal(other.finishVisualTurn(job, 'first', 3, { decision: 'report' }, third.token), true);
  const history = other.context(job, 'first', [], 'batch').visualTurns;
  assert.deepEqual(history.map(turn => turn.outcome), ['screen-changed', 'target-still-missing', null]);
  assert.deepEqual(history.map(turn => turn.label), [null, '验证码登录', null]);
  const terminal = reserve(other, 1, undefined, 'batch', digest, 'handoff');
  assert.ok(terminal.state === 'reserved');
  assert.equal(other.finishVisualTurn(job, 'handoff', 1, { decision: 'report' }, terminal.token), true);
  assert.equal(reserve(other, 2, 'screen-changed', 'batch', digest, 'handoff').state, 'conflict');
  assert.deepEqual(other.context({ ...job, runId: 'repeat-same-case' }, 'first', [], 'batch').visualTurns, []);
  other.close();
});

test('only accepted verification receipts share an allowlisted hint with sibling runs of the actual batch', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-visual-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'cloud.sqlite');
  const store = new HarnessStore(path);
  const memory = new HarnessCaseMemory(path);
  t.after(() => { memory.close(); store.close(); });
  const deviceId = 'a'.repeat(64);
  store.heartbeat('node', [{ id: deviceId, hardwareHash: deviceId, connectionId: 'phone', platform: 'android', model: 'Android', connection: 'connected', readiness: 'ready' }]);
  const check = fixture().steps[0];
  const definition = batchSchema.parse({
    batchId: 'batch', title: 'Shared visual recovery', platform: 'android', appId: 'com.example.test', deviceId,
    cases: [{ caseId: 'first-case', steps: [check] }, { caseId: 'second-case', steps: [check] }],
  });
  store.enqueueBatch(definition);
  const { job, leaseToken } = assignmentSchema.parse(store.claim('node'));
  const batch = store.batchForRun(job.runId);
  assert.equal(batch, 'batch');
  const sibling = { ...job, runId: 'another-run' };
  const initial = () => memory.context(sibling, check.id, [], batch);
  const token = memory.reserveVisualTurn(job, check.id, 1, undefined, batch, 'missing-target', 'f'.repeat(64));
  assert.ok(token.state === 'reserved');
  assert.equal(memory.finishVisualTurn(job, check.id, 1, { decision: 'navigate', targetText: '敏感账号详情' }, token.token), true);
  assert.deepEqual(initial().batchVerified, []);
  const note: JobEvent = { sequence: 1, stepId: check.id, kind: 'recovery', message: 'private number 123456' };
  const receipt: JobEvent = { ...note, kind: 'step', recoveryReceipt: { round: 1, outcome: 'verified' } };
  assert.equal(store.appendEvent('node', job.runId, leaseToken, note), true);
  assert.equal(store.appendEvent('node', job.runId, leaseToken, receipt), false);
  assert.equal(store.appendEvent('node', job.runId, 'wrong', { ...receipt, sequence: 2 }), false);
  assert.equal(store.hasCompletedStep(job.runId, check.id), false);
  assert.deepEqual(initial().batchVerified, []);
  assert.equal(store.appendEvent('node', job.runId, leaseToken, { ...receipt, sequence: 2 }), true);
  assert.equal(store.appendEvent('node', job.runId, leaseToken, { ...receipt, sequence: 2 }), true);
  assert.equal(memory.reserveVisualTurn(job, check.id, 1, undefined, batch, 'missing-target', 'f'.repeat(64)).state, 'conflict');
  assert.equal(initial().batchVerified.length, 1);
  assert.deepEqual({ ...initial().batchVerified[0] }, { situation: 'missing-target', decision: 'navigate', label: null });
  assert.deepEqual(initial().visualTurns, []);
  assert.deepEqual(memory.context(sibling, check.id, [], 'other-batch').batchVerified, []);
  assert.deepEqual(memory.context(sibling, check.id, []).batchVerified, []);
  const summary = memory.context(job, check.id, store.recentRunEvents(job.runId), batch);
  assert.ok(!JSON.stringify(summary).includes('123456') && !JSON.stringify(summary).includes('敏感'));
  for (let sequence=3; sequence <= 15; sequence++) {
    assert.equal(store.appendEvent('node', job.runId, leaseToken, { ...note, sequence }), true);
  }
  assert.deepEqual(store.recentRunEvents(job.runId).map(event => event.sequence), Array.from({ length: 12 }, (_, i) => i+4));
  assert.equal(store.hasCompletedStep(job.runId, check.id), true);
  assert.equal(store.hasCompletedStep('other-run', check.id), false);
});

test('verified handoff fingerprints stay in the same batch or standalone run', (t) => {
  const memory = new HarnessCaseMemory(':memory:');
  t.after(() => memory.close());
  const job = fixture();
  const handoff = job.steps[1];
  if (handoff.action !== 'handoff') throw new Error('Expected handoff fixture');
  memory.rememberHandoff(job, handoff, 'receipt', 'batch-one');
  const sibling = { ...job, runId: 'sibling' };
  assert.equal(memory.context(sibling, 'first', [], 'batch-one').upcoming[0].previouslyVerifiedInThisCaseVersion, true);
  assert.equal(memory.context(sibling, 'first', [], 'batch-two').upcoming[0].previouslyVerifiedInThisCaseVersion, undefined);
  assert.equal(memory.context(sibling, 'first', []).upcoming[0].previouslyVerifiedInThisCaseVersion, undefined);
});

test('a late receipt is still acknowledged but can never teach the batch, including on replay', (t) => {
  let now = 1000;
  const dir = mkdtempSync(join(tmpdir(), 'harness-visual-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'cloud.sqlite');
  const store = new HarnessStore(path, { now: () => now, leaseMs: 100, heartbeatMs: 200 });
  const memory = new HarnessCaseMemory(path);
  t.after(() => { memory.close(); store.close(); });
  const deviceId = 'a'.repeat(64);
  store.heartbeat('node', [{ id: deviceId, hardwareHash: deviceId, connectionId: 'phone', platform: 'android', model: 'Android', connection: 'connected', readiness: 'ready' }]);
  store.enqueueBatch(batchSchema.parse({
    batchId: 'batch', title: 'Run', platform: 'android', appId: 'com.example.test', deviceId,
    cases: [{ caseId: 'case', steps: [fixture().steps[0]] }],
  }));
  const { job, leaseToken } = assignmentSchema.parse(store.claim('node'));
  const batch = store.batchForRun(job.runId);
  const digest = 'c'.repeat(64);
  const claim = memory.reserveVisualTurn(job, 'first', 1, undefined, batch, 'missing-target', digest);
  assert.ok(claim.state === 'reserved');
  assert.ok(memory.finishVisualTurn(job, 'first', 1, { decision: 'wait' }, claim.token));
  now += 101;
  const event: JobEvent = { sequence: 1, stepId: 'first', kind: 'step', message: 'step completed', recoveryReceipt: { round: 1, outcome: 'verified' } };
  assert.ok(store.appendEvent('node', job.runId, leaseToken, event));
  assert.ok(store.appendEvent('node', job.runId, leaseToken, event));
  assert.equal(store.getRun(job.runId)?.events.length, 1);
  assert.deepEqual(memory.context({ ...job, runId: 'sibling' }, 'first', [], batch).batchVerified, []);
});

test('a custom navigation label replays from its immutable job while remaining private to its case', (t) => {
  const memory = new HarnessCaseMemory(':memory:');
  t.after(() => memory.close());
  const raw = fixture();
  const job = jobSchema.parse({ ...raw, recovery: { ...raw.recovery, navigationLabels: ['设置页面'] } });
  const digest = 'a'.repeat(64);
  const reserve = () => memory.reserveVisualTurn(job, 'first', 1, undefined, 'batch', 'missing-target', digest);
  const owner = reserve();
  assert.ok(owner.state === 'reserved');
  assert.ok(memory.finishVisualTurn(job, 'first', 1, { decision: 'navigate', targetText: '设置页面' }, owner.token));
  const replay = reserve();
  assert.ok(replay.state === 'decided' && replay.suggestion.targetText === '设置页面');
  assert.ok(!JSON.stringify(memory.context(job, 'first', [], 'batch')).includes('设置页面'));
});

test('handoffs stored before scoped memory can still be retrieved through their authoritative batch', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-old-handoff-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'cloud.sqlite');
  const store = new HarnessStore(path);
  const memory = new HarnessCaseMemory(path);
  const db = new DatabaseSync(path);
  t.after(() => { db.close(); memory.close(); store.close(); });
  const deviceId = 'b'.repeat(64);
  store.heartbeat('node', [{ id: deviceId, hardwareHash: deviceId, connectionId: 'phone', platform: 'android', model: 'Android', connection: 'connected', readiness: 'ready' }]);
  const batch = batchSchema.parse({ batchId: 'hand-test', title: 'Handoff', platform: 'android', deviceId, appId: 'com.example.test',
    cases: [{ caseId: 'legacy', steps: fixture().steps }] });
  store.enqueueBatch(batch);
  const { job, leaseToken } = assignmentSchema.parse(store.claim('node', undefined, [], false, true));
  const receipt = store.handoff('node', job.runId, leaseToken, proof.id, 'open')!.handoff.requestId;
  assert.equal(store.handoff('node', job.runId, leaseToken, proof.id, 'observe')?.handoff.state, 'completed');
  const key = createHash('sha256').update(JSON.stringify([proof.target, proof.expectedText])).digest('hex');
  db.prepare('INSERT INTO harness_verified_handoffs VALUES (?,?,?,?,?,?,?,?)')
    .run(receipt, job.appId, job.platform, job.caseId, job.caseVersion, job.policyVersion, key, Date.now());
  assert.equal(memory.context(job, 'first', [], 'hand-test').upcoming[0].previouslyVerifiedInThisCaseVersion, true);
  const action = jobSchema.parse({ ...job, steps: [job.steps[0], { ...proof, verifyAction: true }] });
  assert.equal(memory.context(action, 'first', [], 'hand-test').upcoming[0].previouslyVerifiedInThisCaseVersion, undefined);
  assert.equal(memory.context({ ...job, runId: 'other-run' }, 'first', [], 'other-batch').upcoming[0].previouslyVerifiedInThisCaseVersion, undefined);
});

test('a transient model error releases only its pending token and preserves the round fingerprint and prior observation', (t) => {
  const memory = new HarnessCaseMemory(':memory:');
  t.after(() => memory.close());
  const job = fixture();
  const digest = '1'.repeat(64);
  const first = memory.reserveVisualTurn(job, 'first', 1, undefined, null, 'missing-target', digest);
  assert.ok(first.state === 'reserved');
  assert.ok(memory.finishVisualTurn(job, 'first', 1, { decision: 'wait' }, first.token));
  const reserve = (observation = digest) => memory.reserveVisualTurn(job, 'first', 2, 'screen-changed', null, 'missing-target', observation);
  const second = reserve();
  assert.ok(second.state === 'reserved');
  assert.equal(memory.releaseVisualReservation(job, 'first', 2, first.token), false);
  assert.equal(reserve().state, 'in-flight');
  assert.ok(memory.releaseVisualReservation(job, 'first', 2, second.token));
  assert.equal(reserve('2'.repeat(64)).state, 'conflict');
  const replacement = reserve();
  assert.ok(replacement.state === 'reserved');
  assert.equal(memory.releaseVisualReservation(job, 'first', 2, second.token), false);
  assert.equal(memory.finishVisualTurn(job, 'first', 2, { decision: 'wait' }, second.token), false);
  assert.ok(memory.finishVisualTurn(job, 'first', 2, { decision: 'report' }, replacement.token));
  assert.equal(memory.releaseVisualReservation(job, 'first', 2, replacement.token), false);
  assert.equal(reserve().state, 'decided');
  assert.deepEqual(memory.context(job, 'first', []).visualTurns.map(turn => turn.outcome), ['screen-changed', null]);
});
