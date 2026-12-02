import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { Worker } from 'node:worker_threads';
import { HarnessStore, StoreConflict, type Claim } from '../src/cloud/store.js';
import { batchSchema, jobSchema, type Batch, type DeviceReport } from '../src/shared/protocol.js';

const macA = 'lab-mac-a';
const macB = 'lab-mac-b';
const appId = 'com.hangzhouchuda.huahuoai';
const usb = 'usb-phone-a';
const wifiA = '192.0.2.11:37001';
const wifiB = '192.0.2.11:37002';
const hardwareHash = createHash('sha256').update('fixture-android-serial').digest('hex');
const otherHash = createHash('sha256').update('other-android-serial').digest('hex');
const steps = [{ id: 'home', action: 'assertVisible', target: { using: 'accessibility id', value: 'Home' } }];
const passed = { verdict: 'passed', message: 'Home is visible.' } as const;
const uncertain = { verdict: 'needs-review', stepId: 'home', message: 'The submit response was lost.' } as const;
const checking = { readiness: 'unverified', verificationPhase: 'checking' } as const;

function phone(connectionId: string, overrides: Partial<DeviceReport> = {}) {
  return {
    id: hardwareHash, hardwareHash, connectionId, platform: 'android', model: 'Fixture Android',
    connection: 'connected', readiness: 'ready', ...overrides,
  } satisfies DeviceReport;
}

function batch(batchId: string, caseIds = ['home']): Batch {
  return batchSchema.parse({
    batchId, title: batchId, deviceId: hardwareHash, platform: 'android', appId,
    cases: caseIds.map((caseId) => ({ caseId, steps })),
  });
}

function job(runId: string) {
  return jobSchema.parse({
    runId, deviceId: hardwareHash, platform: 'android', appId, caseId: 'home',
    caseVersion: 'v1', policyVersion: 'v1', recovery: {}, steps,
  });
}

function queue(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'harness-hardware-identity-'));
  const path = join(directory, 'queue.sqlite');
  let now = 1_000;
  const stores: HarnessStore[] = [];
  const open = () => {
    const store = new HarnessStore(path, { leaseMs: 100, heartbeatMs: 200, now: () => now });
    stores.push(store);
    return store;
  };
  t.after(() => {
    for (const store of stores) store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { open, path, advance: (duration: number) => { now += duration; } };
}

test('the original batch follows the same hardware from USB to Wi-Fi and reconnects under its original lease', (t) => {
  const { open, advance } = queue(t);
  const store = open();
  store.heartbeat(macA, [phone(usb)]);
  const submitted = batch('route-switch', ['first', 'next']);
  store.enqueueBatch(submitted);
  const originalRunId = store.getBatch(submitted.batchId)?.runs[0]?.job.runId;
  assert.ok(originalRunId);

  store.heartbeat(macA, [phone(wifiA, checking)]);
  assert.equal(store.claim(macA, [hardwareHash]), null);
  assert.equal(store.canRecheckDevice(macA, hardwareHash), true);
  store.heartbeat(macA, [phone(wifiA)]);
  assert.deepEqual(store.listDevices().map(({ id }) => id), [hardwareHash]);
  assert.equal(store.claim(macA, [otherHash]), null);
  const first = store.claim(macA, [hardwareHash]);
  assert.ok(first, 'The original case must be dispatched after switching to Wi-Fi');
  assert.equal(first.job.runId, originalRunId);
  assert.equal(first.deviceId, hardwareHash);
  assert.equal(first.hardwareHash, hardwareHash);
  assert.equal(first.connectionId, wifiA);

  advance(40);
  const reopened = open();
  reopened.heartbeat(macA, []);
  assert.equal(reopened.renew(macA, originalRunId, first.leaseToken), null);
  reopened.heartbeat(macA, [phone(wifiB)]);
  reopened.heartbeat(macB, [phone(wifiA, checking)]);
  assert.equal(reopened.canRecheckDevice(macB, hardwareHash), false);
  reopened.heartbeat(macB, [phone(wifiA)]);
  assert.equal(reopened.reconnect(macB, originalRunId, first.leaseToken, hardwareHash), null);
  assert.equal(reopened.reconnect(macA, originalRunId, first.leaseToken, otherHash), null);
  assert.equal(reopened.reconnect(macA, originalRunId, 'wrong-token', hardwareHash), null);
  const reconnect = reopened.reconnect(macA, originalRunId, first.leaseToken, hardwareHash);
  assert.ok(reconnect);
  assert.equal(reconnect.connectionId, wifiB);
  assert.ok(reconnect.leaseExpiresAt > first.leaseExpiresAt);
  assert.equal(reopened.claim(macB, [hardwareHash]), null);
  assert.deepEqual(reopened.listRuns().filter(({ status }) => status === 'running').map(({ job }) => job.runId), [originalRunId]);
  assert.deepEqual(reopened.listDevices().map(({ id }) => id), [hardwareHash]);

  assert.equal(reopened.complete(macA, originalRunId, first.leaseToken, passed), true);
  reopened.heartbeat(macB, []);
  reopened.heartbeat(macA, [phone(wifiB, checking)]);
  assert.equal(reopened.canRecheckDevice(macA, hardwareHash), true);
  reopened.heartbeat(macA, [phone(wifiB)]);
  const next = reopened.claim(macA, [hardwareHash]);
  assert.ok(next);
  assert.equal(next.job.caseId, 'next');
  assert.equal(next.connectionId, wifiB);
  assert.equal(reopened.complete(macA, next.job.runId, next.leaseToken, passed), true);
  assert.equal(reopened.getBatch(submitted.batchId)?.status, 'completed');
});

const claimWorker = `
  const { parentPort, workerData } = require('node:worker_threads');
  async function run() {
    const { tsImport } = await import('tsx/esm/api');
    const { HarnessStore } = await tsImport(workerData.module, workerData.module);
    const gate = new Int32Array(workerData.gate);
    const store = new HarnessStore(workerData.path, { now: () => 1000 });
    try {
      store.heartbeat(workerData.node, [workerData.report]);
      parentPort.postMessage({ ready: true });
      if (Atomics.wait(gate, 0, 0, 10000) === 'timed-out') throw new Error('Claim start gate timed out');
      parentPort.postMessage({ claim: store.claim(workerData.node, [workerData.report.hardwareHash]) });
    } finally {
      store.close();
    }
  }
  run().catch((error) => { setImmediate(() => { throw error; }); });
`;

test('two runners with separate SQLite connections can issue only one live lease for their shared phone', { timeout: 15_000 }, async (t) => {
  const { open, path } = queue(t);
  const store = open();
  store.enqueue(job('candidate-one'));
  store.enqueue(job('candidate-two'));

  const gate = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const candidates = [{ node: macA, report: phone(usb) }, { node: macB, report: phone(wifiB) }];
  let ready = 0;
  const results = await Promise.all(candidates.map((candidate) => new Promise<Claim | null>((resolve, reject) => {
    const worker = new Worker(claimWorker, {
      eval: true,
      workerData: { module: new URL('../src/cloud/store.ts', import.meta.url).href, path, gate: gate.buffer, ...candidate },
    });
    t.after(() => worker.terminate());
    worker.on('message', (message: { ready: true } | { claim: Claim | null }) => {
      if ('ready' in message) {
        ready += 1;
        if (ready === candidates.length) {
          Atomics.store(gate, 0, 1);
          Atomics.notify(gate, 0);
        }
      } else {
        resolve(message.claim);
      }
    });
    worker.on('error', reject);
    worker.on('exit', (code) => reject(new Error(`Claim worker exited before reporting its result (${code})`)));
  })));

  const leases = results.flatMap((result, index) => result ? [{ claim: result, runner: candidates[index] }] : []);
  assert.equal(leases.length, 1);
  const [{ claim, runner }] = leases;
  assert.equal(claim.hardwareHash, hardwareHash);
  assert.equal(claim.connectionId, runner.report.connectionId);
  assert.deepEqual(store.listDevices().map(({ id }) => id), [hardwareHash]);
  assert.equal(store.getRun('candidate-one')?.nodeId, runner.node);
  assert.equal(store.getRun('candidate-two')?.status, 'queued');
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const active = db.prepare("SELECT count(*) AS total FROM harness_runs WHERE status = 'running' AND lease_expires_at > ?").get(1_000);
    assert.equal(active?.total, 1);
  } finally {
    db.close();
  }
});

test('business review stops automatic verification and dispatch across routes and runners until acknowledged', (t) => {
  const { open, advance } = queue(t);
  const original = open();
  original.heartbeat(macA, [phone(usb)]);
  original.enqueueBatch(batch('mutation-batch', ['uncertain', 'after-review']));
  original.enqueueBatch(batch('other-batch'));
  const lease = original.claim(macA, [hardwareHash]);
  assert.ok(lease);
  assert.equal(original.complete(macA, lease.job.runId, lease.leaseToken, uncertain), true);

  advance(125);
  const store = open();
  for (const [node, route] of [[macA, wifiA], [macB, wifiB]]) {
    store.heartbeat(node, [phone(route, checking)]);
    assert.equal(store.canRecheckDevice(node, hardwareHash), false);
    store.heartbeat(node, [phone(route)]);
    assert.equal(store.claim(node, [hardwareHash]), null);
    assert.equal(store.listDevices(hardwareHash)[0]?.businessReviewPending, true);
    assert.throws(() => store.requestDevicePreparation(hardwareHash), StoreConflict);
    store.heartbeat(node, []);
  }
  assert.equal(store.getBatch('mutation-batch')?.status, 'needs-review');
  assert.equal(store.resolveBatch('mutation-batch'), true);

  store.heartbeat(macB, [phone(wifiB, checking)]);
  assert.equal(store.canRecheckDevice(macB, hardwareHash), true);
  store.heartbeat(macB, [phone(wifiB)]);
  const next = store.claim(macB, [hardwareHash]);
  assert.equal(next?.job.caseId, 'after-review');
  assert.equal(next?.connectionId, wifiB);
  assert.equal(store.listDevices(hardwareHash)[0]?.businessReviewPending, undefined);
});

test('an expired lease cannot reconnect and still locks the device for review on another runner', (t) => {
  const { open, advance } = queue(t);
  const store = open();
  store.heartbeat(macA, [phone(usb)]);
  store.enqueueBatch(batch('lease-expiring'));
  store.enqueueBatch(batch('queued-after-expiry'));
  const lease = store.claim(macA, [hardwareHash]);
  assert.ok(lease);
  advance(100);

  store.heartbeat(macA, [phone(wifiA)]);
  store.heartbeat(macB, [phone(wifiB)]);
  assert.equal(store.reconnect(macA, lease.job.runId, lease.leaseToken, hardwareHash), null);
  assert.equal(store.getRun(lease.job.runId)?.interruptionReason, 'lease-expired');
  assert.equal(store.listDevices()[0]?.businessReviewPending, true);
  assert.equal(store.claim(macB, [hardwareHash]), null);
  assert.equal(store.getBatch('queued-after-expiry')?.status, 'queued');
});

test('automatic verification permission is exclusive across runners for one hardware identity', (t) => {
  const { open } = queue(t);
  const first = open();
  const second = open();
  first.heartbeat(macA, [phone(usb, checking)]);
  assert.equal(first.canRecheckDevice(macA, hardwareHash), true);
  second.heartbeat(macB, [phone(wifiA, checking)]);
  assert.equal(second.canRecheckDevice(macB, hardwareHash), false);

  second.enqueueBatch(batch('while-checking'));
  second.heartbeat(macB, [phone(wifiA)]);
  assert.equal(second.claim(macB, [hardwareHash]), null);
  first.heartbeat(macA, [phone(usb)]);
  first.heartbeat(macA, []);
  assert.equal(second.claim(macB, [hardwareHash])?.connectionId, wifiA);
});

test('a queued batch keeps its hardware binding when another phone acquires its old address', (t) => {
  const { open } = queue(t);
  const store = open();
  store.heartbeat(macA, [phone(wifiA)]);
  store.enqueueBatch(batch('recycled-route'));
  const otherPhone = phone(wifiA, { id: otherHash, hardwareHash: otherHash });

  store.heartbeat(macA, [phone(wifiB, checking), otherPhone]);
  assert.equal(store.canRecheckDevice(macA, hardwareHash), true);
  store.heartbeat(macA, [phone(wifiB), otherPhone]);
  assert.equal(store.claim(macA, [otherHash]), null);
  const assignment = store.claim(macA, [hardwareHash]);
  assert.equal(assignment?.hardwareHash, hardwareHash);
  assert.equal(assignment?.connectionId, wifiB);
  assert.equal(store.batchForRun(assignment.job.runId), 'recycled-route');
});

test('unverified routes remain current pairing diagnostics without creating or taking a hardware identity', (t) => {
  const { open, advance } = queue(t);
  const store = open();
  const unknown = (route: string, overrides: Partial<DeviceReport> = {}): DeviceReport => ({
    id: route, platform: 'android', model: 'Same model', connectionId: route,
    connection: 'unauthorized', readiness: 'unverified', ...overrides,
  });
  store.heartbeat(macA, [unknown(wifiA)], [], 'First Mac');
  assert.deepEqual(store.listDevices(), []);
  assert.equal(store.listNodes(macA)[0].connectedDevices, 0);
  assert.equal(store.listPendingConnections(macA)[0].nodeName, 'First Mac');
  assert.deepEqual(store.listPendingConnections(macB), []);
  const verified = phone(wifiA, { model: 'Same model', name: 'Test phone' });
  const oldAlias = unknown(wifiA, { connection: 'offline' });
  store.heartbeat(macA, [verified, unknown(wifiA)]);
  assert.deepEqual(store.listPendingConnections(), []);
  // An unrelated route can have the same text as an earlier device ID.
  store.heartbeat(macA, [unknown(wifiB, { id: hardwareHash }), oldAlias]);
  assert.equal(store.listDevices()[0].id, hardwareHash);
  assert.equal(store.listDevices()[0].connection, 'offline');
  assert.deepEqual(store.listPendingConnections(macA).map((r) => r.connectionId), [wifiB]);
  const other = phone(wifiA, { id: otherHash, hardwareHash: otherHash, name: verified.name, model: verified.model });
  store.heartbeat(macA, [other, { ...verified, connectionId: wifiB }, oldAlias]);
  assert.deepEqual(store.listPendingConnections(), []);
  assert.deepEqual(store.listDevices().map((d) => d.id).sort(), [hardwareHash, otherHash].sort());
  assert.equal(store.listNodes(macA)[0].connectedDevices, 2);

  store.heartbeat(macB, [unknown(wifiA)]);
  advance(200);
  assert.deepEqual(store.listPendingConnections(), []);
  assert.equal(store.listDevices().length, 2);
});

test('a verified phone stays one busy device when a lease owner loses its route and another Mac sees it', (t) => {
  const { open } = queue(t);
  const store = open();
  store.heartbeat(macA, [phone(wifiA)]);
  store.enqueue(job('move-with-lease'));
  assert.ok(store.claim(macA, [hardwareHash]));
  store.heartbeat(macA, []);
  store.heartbeat(macB, [phone(wifiB)]);
  const devices = store.listDevices();
  assert.equal(devices.length, 1);
  assert.equal(devices[0].id, hardwareHash);
  assert.equal(devices[0].connection, 'connected');
  assert.equal(devices[0].connectionId, wifiB);
  assert.equal(devices[0].status, 'busy');
  assert.deepEqual(devices[0].nodes?.map((n) => n.id), [macB]);
  assert.equal(store.listDevices(undefined, macA)[0].connection, 'offline');
  assert.equal(store.listNodes(macA)[0].connectedDevices, 0);
  assert.equal(store.listNodes(macB)[0].connectedDevices, 1);
  store.enqueue(job('other-work'));
  assert.equal(store.claim(macB, [hardwareHash]), null);
});

test('a failed platform scan keeps the last observation only until its original deadline', (t) => {
  const { open, advance } = queue(t);
  const store = open();
  const android = phone(usb);
  const iphone = phone('ios-usb', { id: otherHash, hardwareHash: otherHash, platform: 'ios' });
  store.heartbeat(macA, [android, iphone]);
  store.enqueueBatch(batch('partial-scan'));
  const assignment = store.claim(macA, [hardwareHash]);
  assert.ok(assignment);
  const status = (hash: string) => store.listDevices().find((d) => d.id === hash)!;
  const seen = status(hardwareHash).lastSeenAt;
  advance(50);
  store.heartbeat(macA, [], [], undefined, undefined, ['android']);
  assert.equal(status(hardwareHash).connection, 'connected');
  assert.equal(status(hardwareHash).lastSeenAt, seen);
  assert.ok(store.renew(macA, assignment.job.runId, assignment.leaseToken));
  assert.equal(status(otherHash).connection, 'offline', 'the successful iOS scan confirmed the removal');
  advance(140);
  store.heartbeat(macA, [], [], undefined, undefined, ['android']);
  assert.equal(status(hardwareHash).connection, 'connected');
  advance(11);
  store.heartbeat(macA, [iphone], [], undefined, undefined, ['android']);
  assert.equal(status(hardwareHash).connection, 'offline');
  assert.equal(status(otherHash).connection, 'connected');
  store.heartbeat(macA, [android]);
  assert.equal(status(hardwareHash).connection, 'connected');
  store.heartbeat(macA, []);
  assert.equal(status(hardwareHash).connection, 'offline', 'a successful empty scan is definitive');
});

test('a missing serial on a live Android transport preserves only its existing lease and deadline', t => {
  const { open, advance } = queue(t);
  const store = open();
  const first = phone(usb);
  const second = phone('usb-2', { id: otherHash, hardwareHash: otherHash });
  const hint = { ...first, hardwareHash: undefined, readiness: 'unverified' as const, identityUnconfirmed: true };
  store.heartbeat(macA, [first, second]);
  store.enqueue(job('read-while-serial-is-slow'));
  const run = store.claim(macA, [hardwareHash]);
  assert.ok(run);
  const renew = () => store.renew(macA, run.job.runId, run.leaseToken);
  advance(60);
  store.heartbeat(macA, [hint]);
  assert.ok(renew());
  assert.equal(store.listDevices(otherHash)[0].connection, 'offline');
  assert.equal(store.listDevices(hardwareHash)[0].readiness, 'unverified');
  assert.equal(store.reconnect(macA, run.job.runId, run.leaseToken, hardwareHash), null);
  assert.equal(store.grantScreenRestore(macA, run.job.runId, hardwareHash, usb), null);
  assert.equal(store.activeJob(macA, run.job.runId, run.leaseToken), null);
  assert.ok(store.appendEvent(macA, run.job.runId, run.leaseToken, { sequence: 1, kind: 'recovery', message: 'Earlier observation received.' }));
  assert.equal(store.listPendingConnections(macA).length, 0);
  advance(70);
  store.heartbeat(macA, [hint]);
  assert.ok(renew());
  advance(70);
  store.heartbeat(macA, [hint]);
  assert.equal(renew(), null);
  assert.equal(store.listDevices(hardwareHash)[0].connection, 'offline');
});

test('an unconfirmed Android identity cannot admit work or preserve a different route', t => {
  const store = queue(t).open();
  const first = phone(usb);
  const hint = { ...first, hardwareHash: undefined, readiness: 'unverified' as const, identityUnconfirmed: true };
  store.heartbeat(macA, [first]);
  store.heartbeat(macA, [hint]);
  store.enqueue(job('after-serial-recovers'));
  assert.equal(store.claim(macA), null);
  assert.throws(() => store.requestDevicePreparation(hardwareHash, macA), StoreConflict);
  assert.equal(store.canRecheckDevice(macA, hardwareHash), false);
  const current = store.listDevices(hardwareHash)[0];
  assert.equal(current.canPrepare, undefined);
  assert.equal('identity_pending' in current || 'identityUnconfirmed' in current, false);
  store.heartbeat(macA, [first]);
  assert.equal(store.listDevices(hardwareHash)[0].readiness, 'ready');
  assert.equal(store.listDevices(hardwareHash)[0].quarantined, false);
  store.heartbeat(macA, [{ ...hint, connectionId: wifiA }]);
  assert.equal(store.listDevices(hardwareHash)[0].connection, 'offline');
  store.heartbeat(macA, [first]);
  assert.equal(store.canRecheckDevice(macA, hardwareHash), false);
  store.heartbeat(macA, [phone(usb, checking)]);
  assert.equal(store.canRecheckDevice(macA, hardwareHash), true);
  store.heartbeat(macA, [first]);
  assert.ok(store.claim(macA, [hardwareHash]));
});
