import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AndroidAwakeState, awakeReceiptsSchema, awakeReviewMs } from '../src/runner/screen-awake-state.js';
import type { AndroidScreenShell } from '../src/runner/screen-power.js';

const hardwareHash = 'b'.repeat(64);
const runId = 'screen-test';
const testSignal = new AbortController().signal;
const oneHourMs = 3_600_000;

test('the original timeout is saved before writing and is restored from disk after a runner restart', async () => {
  let saved = awakeReceiptsSchema.parse([]);
  let current = 30_000;
  let writes = 0;
  const shell: AndroidScreenShell = async (args) => {
    if (args[0] === 'am') return '0';
    if (args[3] === 'get') return String(current);
    assert.equal(saved[0]?.change.original, 30_000, 'the original setting must already be durable');
    current = Number(args.at(-1));
    writes++;
    return '';
  };
  const persist = (receipts: typeof saved) => { saved = awakeReceiptsSchema.parse(receipts); };
  const first = new AndroidAwakeState(saved, persist);
  assert.equal(await first.enable(hardwareHash, runId, shell, testSignal), true);
  assert.equal(current, oneHourMs);
  const restarted = new AndroidAwakeState(saved, persist);
  assert.equal(await restarted.enable(hardwareHash, runId, shell, testSignal), true);
  assert.equal(writes, 1);
  restarted.waitForReview(hardwareHash, runId + '-other', 10);
  assert.equal(saved[0].reviewUntil, undefined);
  restarted.waitForReview(hardwareHash, runId, 20);
  restarted.waitForReview(hardwareHash, runId, 30);
  assert.equal(saved[0].reviewUntil, 20 + awakeReviewMs);
  assert.equal(await restarted.restore(hardwareHash, shell, testSignal), true);
  assert.equal(current, 30_000);
  assert.deepEqual(saved, []);
});

test('an unavailable restoration keeps the receipt and later cleanup respects a manual setting change', async () => {
  let saved = awakeReceiptsSchema.parse([]);
  let current = 45_000;
  let available = true;
  let writes = 0;
  const shell: AndroidScreenShell = async (args) => {
    if (!available) throw new Error('ADB disconnected');
    if (args[0] === 'am') return '0';
    if (args[3] === 'get') return String(current);
    current = Number(args.at(-1));
    writes++;
    return '';
  };
  const persist = (receipts: typeof saved) => { saved = awakeReceiptsSchema.parse(receipts); };
  const state = new AndroidAwakeState(saved, persist);
  assert.equal(await state.enable(hardwareHash, runId, shell, testSignal), true);
  available = false;
  assert.equal(await state.restore(hardwareHash, shell, testSignal), false);
  assert.equal(saved.length, 1);
  available = true;
  current = 90_000;
  assert.equal(await state.restore(hardwareHash, shell, testSignal), true);
  assert.equal(current, 90_000);
  assert.equal(writes, 1);
  assert.deepEqual(saved, []);
});
