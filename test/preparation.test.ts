import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PreparationReceipts, preparationError } from '../src/runner/preparation.js';

test('a lost prepare response or runner restart does not repeat a helper installation', () => {
  const directory = mkdtempSync(join(tmpdir(), 'huahuo-prepare-test-'));
  try {
    const path = join(directory, 'prepared.json');
    const request = { deviceId: 'wireless-device', requestId: randomUUID() };
    const receipts = new PreparationReceipts(path);
    assert.equal(receipts.begin(request), true);
    assert.equal(receipts.begin(request), false);
    assert.deepEqual(receipts.completed(), []);

    const restarted = new PreparationReceipts(path);
    assert.equal(restarted.begin(request), false);
    assert.equal(restarted.outcomes.get(request.deviceId)?.readiness, 'blocked');
    assert.deepEqual(restarted.completed(), [request]);
    restarted.reconcile([request]);
    assert.equal(restarted.begin(request), false);

    restarted.reconcile([]);
    assert.deepEqual(restarted.completed(), []);
    const retry = { ...request, requestId: randomUUID() };
    assert.equal(restarted.begin(retry), true);
    restarted.finish(retry, { readiness: 'ready' });
    assert.deepEqual(restarted.completed(), [retry]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the useful Android package installation failure survives long ADB commands', () => {
  const output = preparationError(new Error(`${'/long/path/'.repeat(100)} Failure [INSTALL_FAILED_USER_RESTRICTED]`));
  assert.match(output, /INSTALL_FAILED_USER_RESTRICTED/);
  assert(output.length < 100);
});
