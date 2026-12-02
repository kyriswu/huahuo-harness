import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { harnessRoutes } from '../src/cloud/routes.js';
import { HarnessStore } from '../src/cloud/store.js';
import { apiPrefix, batchSchema, type DeviceReport } from '../src/shared/protocol.js';

test('the fleet exposes scoped evidence and acknowledges only the review shown', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-inline-review-'));
  const env = { HARNESS_DB_PATH: join(dir, 'cloud.sqlite'), HARNESS_REPORT_DIR: join(dir, 'reports'), HARNESS_OPERATOR_TOKEN: 'o'.repeat(32) };
  const previous = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  const store = new HarnessStore(env.HARNESS_DB_PATH);
  t.after(() => {
    store.close();
    for (const [k, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[k]; else process.env[k] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const phone: DeviceReport = { id: 'd'.repeat(64), hardwareHash: 'd'.repeat(64), connectionId: 'usb',
    platform: 'android', model: 'Fixture', connection: 'connected', readiness: 'ready' };
  const label = (value: string) => ({using: '-android uiautomator', value: 'new UiSelector().text("' + value + '");new UiSelector().description("' + value + '")'});
  const batch = batchSchema.parse({ batchId: 'inline', deviceId: phone.id, title: '公开协议导航', platform: 'android', appId: 'com.example',
    cases: [{ caseId: 'privacy', title: '隐私政策打开与返回', steps: [{id: 'open', action: 'tap', target: label('隐私政策'), after: label('隐私政策正文')}] }] });
  store.heartbeat('mac', [phone]);
  store.enqueueBatch(batch);
  const assignment = store.claim('mac')!;
  const id = assignment.job.runId;
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  const result = { verdict: 'needs-review' as const, stepId: 'open', message: '未核实新页面', screenshot: png.toString('base64') };
  assert.ok(store.appendEvent('mac', id, assignment.leaseToken, {kind: 'warning', stepId: 'open', sequence: 1, message: '设备连接中断。'}));
  assert.ok(store.complete('mac', id, assignment.leaseToken, result));

  async function call(path: string, options: { query?: string; body?: unknown; authorized?: boolean } = {}) {
    const method = options.body === undefined ? 'GET' : 'POST';
    const route = harnessRoutes.find(r => r.method === method && r.path === apiPrefix + path);
    assert.ok(route && 'handler' in route);
    const raw = new Request('http://localhost' + apiPrefix + path.replace(':id',id) + (options.query ?? ''), {method,
      headers: { 'Content-Type': 'application/json', ...(options.authorized === false ? {} : {Authorization: 'Bearer ' + env.HARNESS_OPERATOR_TOKEN}) },
      body: JSON.stringify(options.body)});
    const response = await route.handler({req: {raw, param: () => id}} as never, async () => {});
    assert.ok(response instanceof Response);
    return response;
  }
  const overview = await (await call('/devices')).text();
  assert.ok(!overview.includes(result.screenshot));
  const { run: flow } = await (await call('/runs/:id', { query: '?view=flow' })).json();
  assert.equal(flow.result.screenshot, undefined);
  assert.equal(flow.result.screenshotScope, 'viewport');
  assert.equal(flow.events[0].stepId, 'open');
  assert.deepEqual(flow.handoffs, []);
  assert.equal(flow.reviewPending, true);
  assert.equal(flow.observations, undefined);
  assert.equal(flow.timing, undefined);
  assert.equal((await (await call('/runs/:id')).json()).run.result.screenshot, result.screenshot);
  assert.equal((await call('/runs/:id', { query: '?view=flow', authorized: false })).status, 401);
  const review = JSON.parse(overview).devices[0].pendingReview;
  const { updatedAt } = review;
  assert.deepEqual(review, {runId: id, batchId: 'inline', caseTitle: '隐私政策打开与返回', stepId: 'open', stepLabel: '点按「隐私政策」',
    expected: '出现「隐私政策正文」', message: result.message, observation: '设备连接中断。', hasScreenshot: true, updatedAt});
  const preview = '/runs/:id/review-screenshot', ack = '/runs/:id/resume';
  assert.equal((await call(preview, {authorized: false})).status, 401);
  assert.equal((await call(preview, {query: '?at=' + (updatedAt - 1)})).status, 404);
  const image = await call(preview, {query: '?at=' + updatedAt});
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.match(image.headers.get('cache-control') ?? '', /no-store/);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
  assert.equal((await call(ack, {body: {confirmed: true}})).status, 409);
  assert.equal((await call(ack, {body: {confirmed: true, reviewedAt: updatedAt - 1}})).status, 409);
  const confirm = {body: {confirmed: true, reviewedAt: updatedAt}};
  assert.equal((await call(ack, confirm)).status, 200);
  assert.equal((await call(ack, confirm)).status, 409);
  assert.equal((await call(preview)).status, 404);
  assert.equal((await call('/runs/:id/screenshot', {authorized: false})).status, 401);
  assert.deepEqual(Buffer.from(await (await call('/runs/:id/screenshot')).arrayBuffer()), png);
  assert.equal(JSON.parse(await (await call('/devices')).text()).devices[0].pendingReview, undefined);
  assert.equal(store.getRun(id)?.result?.verdict, 'needs-review');
  assert.equal(store.getBatch('inline')?.status, 'completed');
  assert.match(readFileSync(join(env.HARNESS_REPORT_DIR, 'inline.md'), 'utf8'), /状态 \| 已完成/);
});
