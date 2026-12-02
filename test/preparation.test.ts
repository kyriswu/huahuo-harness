import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PreparationReceipts, preparationError } from '../src/runner/preparation.js';
import { jobResultSchema } from '../src/shared/protocol.js';

test('a lost prepare response or runner restart does not repeat a helper installation', () => {
  const directory = mkdtempSync(join(tmpdir(), 'huahuo-prepare-test-'));
  try {
    const path = join(directory, 'prepared.json');
    const request = { deviceId: 'a'.repeat(64), requestId: randomUUID() };
    const receipts = new PreparationReceipts(path);
    assert.equal(receipts.begin(request), true);
    assert.equal(receipts.begin(request), false);
    assert.deepEqual(receipts.completed(), []);

    const restarted = new PreparationReceipts(path);
    assert.equal(restarted.begin(request), false);
    assert.equal(restarted.outcomes.get(request.deviceId)?.readiness, 'blocked');
    assert.deepEqual(restarted.completed(), [request]);
    restarted.reconcile([request], [request]);
    assert.equal(restarted.begin(request), false);

    restarted.reconcile([], [request]);
    assert.deepEqual(restarted.completed(), []);
    const retry = { ...request, requestId: randomUUID() };
    assert.equal(restarted.begin(retry), true);
    const sentBeforeCompletion = restarted.completed();
    restarted.finish(retry, { readiness: 'ready' });
    restarted.reconcile([], sentBeforeCompletion);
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

test('an OEM refusal to grant Appium permissions explains what to check on the phone', () => {
  const error = new Error('Need android.permission.INSTALL_GRANT_RUNTIME_PERMISSIONS');
  assert.match(preparationError(error), /USB 调试（安全设置）.*USB 安装.*无线调试/);
});

test('installation confirmation issue is optional and belongs only to blocked results', () => {
  const reason = { preparationIssue: 'install-confirmation-timeout', message: '等待确认超时' };
  assert.deepEqual(jobResultSchema.parse({ ...reason, verdict: 'blocked' }), { ...reason, verdict: 'blocked' });
  for (const verdict of ['passed', 'failed', 'needs-review']) {
    assert.equal(jobResultSchema.safeParse({ ...reason, verdict }).success, false);
  }
  assert.equal(jobResultSchema.parse({ verdict: 'blocked', message: '普通阻塞' }).preparationIssue, undefined);
  assert.equal(jobResultSchema.shape.screenshot.parse('dGVzdA=='), 'dGVzdA==');
});
