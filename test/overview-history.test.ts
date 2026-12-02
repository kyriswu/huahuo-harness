import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HarnessStore } from '../src/cloud/store.js';
import { summarizeExecutions } from '../src/cloud/execution-summary.js';
import { batchSchema } from '../src/shared/protocol.js';

test('overview keeps active progress, archived outcomes and node scope while history is paged separately', t => {
  const store = new HarnessStore(':memory:');
  t.after(() => store.close());
  const device = 'a'.repeat(64);
  store.heartbeat('mac', [{id: device, hardwareHash: device, platform: 'android', model: 'Audit', connectionId: 'usb',
    connection: 'connected', readiness: 'ready'}]);
  const create = (id: string, title: string) => store.enqueueBatch(batchSchema.parse({
    batchId: id, deviceId: device, appId: 'test.app', platform: 'android', title,
    cases: [{caseId: 'check', steps: [{id: 'read', action: 'assertVisible', target: {using: 'id', value: 'sample'}}]}],
  }));
  for (let n = 0; n < 16; n++) {
    create('archived-' + n, '公开报告 ' + n);
    const claim = store.claim('mac')!;
    assert.ok(store.appendEvent('mac', claim.job.runId, claim.leaseToken, {sequence: 1, kind: 'step', stepId: 'read', message: '已核验'}));
    assert.ok(store.complete('mac', claim.job.runId, claim.leaseToken, {verdict: n % 2 ? 'passed' : 'failed', message: '已完成'}));
  }
  create('live', '进行中 École');
  const live = store.claim('mac')!;
  for (const node of [undefined, 'mac', 'another-mac']) {
    const view = store.overview(node);
    const expected = summarizeExecutions(store.listRuns(node));
    assert.deepEqual(view.totals, expected.totals);
    assert.deepEqual(view.deviceStats, expected.devices);
    assert.deepEqual(view.runs.map(r => r.job.runId), node === 'another-mac' ? [] : [live.job.runId]);
    assert.deepEqual(view.batches.map(b => b.batchId), node === 'another-mac' ? [] : ['live']);
  }
  const page = store.batchPage(1, '', '', 'mac');
  assert.equal(page.batches.length, 10);
  assert.equal(page.total, 17);
  assert.equal(page.pages, 2);
  assert.deepEqual([...page.batches,...store.batchPage(2, '', '', 'mac').batches], store.listBatches('mac'));
  assert.equal(store.batchPage(99, '公开报告', 'completed').page, 2);
  assert.equal(store.batchPage(1, 'ARCHIVED-', 'completed').matched, 16);
  assert.equal(store.batchPage(1, 'école', 'running').batches[0].batchId, 'live');
  assert.equal(store.batchPage(1, '', '', 'another-mac').total, 0);
});
