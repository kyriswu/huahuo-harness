import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HarnessStore } from '../src/cloud/store.js';
import { batchSchema } from '../src/shared/protocol.js';
import { renderBatchReport } from '../src/cloud/report.js';

test('hosted Android selections pin per batch and retries retain that build across restarts', t => {
  const directory = mkdtempSync(join(tmpdir(), 'android-hosted-'));
  const path = join(directory, 'cloud.sqlite');
  let store = new HarnessStore(path);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const appId = 'com.example.app', v9 = '9'.repeat(64), v12 = 'c'.repeat(64), v15 = 'f'.repeat(64);
  const batch = batchSchema.parse({
    batchId: 'first', deviceId: 'a'.repeat(64), platform: 'android', appId, title: '登录页', androidBuild: 'latest',
    cases: ['one', 'two'].map(caseId => ({ caseId, steps: [{ id: 'check', action: 'assertVisible', target: { using: 'id', value: 'home' } }] })),
  });
  assert.throws(() => store.enqueueBatch(batch), /版本库/);
  store.publishAndroidBuild(v12, { appId, versionName: '1.12', versionCode: 12 });
  store.publishAndroidBuild(v9, { appId, versionName: '1.9', versionCode: 9 });
  store.publishAndroidBuild('e'.repeat(64), { appId: 'com.example.other', versionName: '2', versionCode: 99 });
  store.enqueueBatch(batch);
  const first = store.getBatch('first')!;
  assert.equal(first.apkId, v12);
  assert.equal(first.runs[0]!.job.apkId, v12);
  assert.equal(first.runs[1]!.job.buildCheckOnly, true);
  assert.match(renderBatchReport(first), /下发时的最新版.*1.12（12）/);
  store.publishAndroidBuild(v15, { appId, versionName: '1.15', versionCode: 15 });
  store.close(); store = new HarnessStore(path);
  store.enqueueBatch(batch);
  assert.equal(store.getBatch('first')!.apkId, v12);
  store.enqueueBatch({ ...batch, batchId: 'next' });
  assert.equal(store.getBatch('next')!.apkId, v15);
  store.enqueueBatch({ ...batch, batchId: 'pinned', androidBuild: v9 });
  assert.equal(store.getBatch('pinned')!.apkId, v9);
  store.enqueueBatch({ ...batch, batchId: 'installed', androidBuild: undefined });
  assert.equal(store.getBatch('installed')!.runs[0]!.job.apkId, undefined);
  assert.throws(() => store.enqueueBatch({ ...batch, batchId: 'foreign', androidBuild: 'e'.repeat(64) }), /版本库/);
  assert.equal(batchSchema.safeParse({ ...batch, platform: 'ios' }).success, false);
});
