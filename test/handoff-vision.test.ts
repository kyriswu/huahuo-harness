import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Agent } from '@mastra/core/agent';
import { createHonoServer } from '@mastra/deployer/server';
import { getCaseAgentMemory } from '../src/cloud/agent-runtime.js';
import { safeHandoffPages } from '../src/cloud/vision.js';
import { mastra } from '../src/mastra/index.js';
import { apiPrefix, assignmentSchema, handoffVisionGuidance } from '../src/shared/protocol.js';

test('a live handoff can consult its case notes and a safe screenshot without deciding its own completion', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'huahuo-wait-vision-'));
  const nodeId = 'fixture-mac', deviceId = 'a'.repeat(64);
  const operator = 'o'.repeat(32), runner = 'r'.repeat(32);
  const dbPath = join(directory, 'cloud.sqlite');
  const env = { HARNESS_PROJECT_ROOT: directory, HARNESS_DB_PATH: dbPath,
    HARNESS_OPERATOR_TOKEN: operator, HARNESS_RUNNER_TOKEN: runner, HARNESS_RUNNER_NODES: '', HARNESS_NODE_ID: nodeId,
    HARNESS_VISION_RECOVERY: '1', HARNESS_VISION_MODEL: 'openai/offline', OPENAI_API_KEY: 'offline-fixture' };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(async () => {
    await getCaseAgentMemory().settled();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(directory, { recursive: true, force: true });
  });
  const app = await createHonoServer(mastra, { tools: {}, browserStream: false });
  const post = (path: string, body: object, token = operator) => app.request('http://localhost' + apiPrefix + path, {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const run = (path: string, body: object) => post('/runner/' + path, { protocolVersion: 1, nodeId, ...body }, runner);
  const photos = [
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==',
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGMwAgAANAAzzoMkbwAAAABJRU5ErkJggg==',
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGOoAAAAegB5s2G1ewAAAABJRU5ErkJggg==',
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGP4DwABAQEAsTj2FAAAAABJRU5ErkJggg==',
  ];
  const observation = { stepId: 'pair', deviceId, screenScope: 'target-app-safe', navigationLabels: ['设备列表', '返回', '会员中心'] };
  const step = { id: 'pair', action: 'handoff', target: { using: 'id', value: 'paired' }, prompt: '请核对分配的 03 号硬件。',
    completionDescription: '出现本次设备的硬件信息。' };
  const steps = [{ id: 'ready', action: 'assertVisible', target: { using: 'id', value: 'ready' } }, step,
    { ...step, id: 'other', prompt: '请核对设备指示灯。' }, { ...step, id: 'private', prompt: '请在手机完成验证码登录。' }];
  assert.equal((await run('heartbeat', { devices: [{ id: deviceId, hardwareHash: deviceId, connectionId: 'fixture',
    model: 'fixture phone', platform: 'android', connection: 'connected', readiness: 'ready' }] })).status, 200);
  const business = { goal: '首次连接指定硬件', passCondition: '显示该设备的信息', rules: [{ source: '操作手册', text: '短按配对键。' }] };
  const batch = { batchId: 'wait-demo', title: '设备测试', deviceId, platform: 'android', appId: 'com.example.fixture',
    cases: [{ caseId: 'pair', businessContext: business, recovery: { navigationLabels: ['设备列表', '会员中心'] }, steps }] };
  assert.equal((await post('/batches', batch)).status, 202);
  const assignment = assignmentSchema.parse((await (await run('claim', { hardwareHashes: [deviceId], supportsHandoff: true })).json()).assignment);
  const lease = { runId: assignment.job.runId, leaseToken: assignment.leaseToken };
  const open = async (stepId: string) => (await (await run('handoff', { ...lease, stepId, mode: 'open' })).json()).handoff.requestId as string;
  const observe = async (stepId: string) => assert.equal((await run('handoff', { ...lease, stepId, mode: 'observe' })).status, 200);
  const receipt = async (stepId: string, sequence: number) => assert.equal((await run('events', {
    ...lease, event: { kind: 'step', stepId, sequence, message: 'fixture device proof' },
  })).status, 200);
  const requestId = await open('pair');
  const base = { ...lease, ...observation, requestId, screenshot: photos[0], capturedAt: Date.now() };
  const ask = (body: object = {}) => run('handoff-vision', { ...base, ...body });
  const assess = async (body: object) => {
    const response = await ask(body);
    assert.equal(response.status, 200);
    return (await response.json()).assessment;
  };
  let answer: object = { decision: 'guide', cue: 'check-device', pageIndex: null };
  let beforeReturn: (() => Promise<void>) | undefined;
  const inputs: { text: string; image: string }[] = [];
  t.mock.method(Agent.prototype, 'generate', async function(this: Agent, messages: { content: [{ text: string }, { image: string }] }[]) {
    assert.equal(this.id, 'huahuo-handoff-vision');
    inputs.push({ text: messages[0].content[0].text, image: messages[0].content[1].image });
    await beforeReturn?.();
    return { object: answer };
  });
  // An opened handoff cannot reorder earlier normal steps.
  assert.equal((await ask()).status, 409);
  await receipt('ready', 1);
  assert.equal((await ask({ deviceId: 'b'.repeat(64) })).status, 409);
  assert.equal((await ask({ requestId: randomUUID() })).status, 409);
  assert.equal((await ask({ leaseToken: randomUUID() })).status, 409);
  assert.equal((await ask({ stepId: 'other' })).status, 409);
  assert.equal((await ask({ recheckRevision: 1 })).status, 409);
  assert.equal((await ask({ capturedAt: base.capturedAt - 1500 })).status, 409);
  assert.equal((await ask({ capturedAt: Date.now() - 31_000 })).status, 409);
  assert.equal((await ask({ screenScope: 'sensitive' })).status, 400);
  assert.equal(inputs.length, 0);
  assert.deepEqual(await assess({}), { decision: 'guide', reason: handoffVisionGuidance['check-device'] });
  const context = JSON.parse(inputs[0].text);
  assert.deepEqual(context.pages, ['设备列表']);
  assert.deepEqual(context.business, business);
  assert.match(context.caseNotes.workingMemory, /步骤 1/);
  assert.equal(context.task, step.prompt);
  assert.equal(inputs[0].image, 'data:image/png;base64,' + photos[0]);
  assert.equal((await assess({ capturedAt: base.capturedAt + 1 })).decision, 'wait');
  assert.equal(inputs.length, 1);
  answer = { decision: 'navigate', cue: null, pageIndex: 0 };
  const second = { screenshot: photos[1], capturedAt: base.capturedAt + 2 };
  assert.deepEqual(await assess(second), { decision: 'navigate', reason: handoffVisionGuidance.navigate, targetText: '设备列表' });
  assert.deepEqual(JSON.parse(inputs[1].text).earlierSuggestions, [{cue:'check-device'}]);
  assert.equal((await assess(second)).decision, 'wait');
  assert.equal((await assess({ screenshot: photos[2], capturedAt: base.capturedAt + 3 })).decision, 'wait');
  assert.equal((await assess({ screenshot: photos[3], capturedAt: base.capturedAt + 4 })).decision, 'wait');
  assert.equal(inputs.length, 3);
  const get = (path: string) => app.request('http://localhost' + apiPrefix + path, { headers: { authorization: 'Bearer ' + operator } });
  assert.equal((await (await get('/handoffs')).json()).handoffs[0].state, 'waiting');
  await observe('pair');
  await receipt('pair', 2);
  assert.equal((await ask()).status, 409);

  const other = await open('other');
  beforeReturn = async () => { await observe('other'); };
  assert.equal((await ask({ requestId: other, stepId: 'other', capturedAt: Date.now() })).status, 409);
  beforeReturn = undefined;
  await receipt('other', 3);
  const sensitive = await open('private');
  assert.equal((await assess({ requestId: sensitive, stepId: 'private', capturedAt: Date.now() })).decision, 'wait');
  assert.equal(inputs.length, 4);
  const db = new DatabaseSync(dbPath);
  try {
    const persisted = db.prepare('SELECT * FROM harness_handoff_vision').all();
    assert.equal(persisted.length, 4);
    assert.equal(persisted.filter(row => row.page_index !== null).length, 1);
    assert.ok(photos.every(image => !JSON.stringify(persisted).includes(image)));
  } finally { db.close(); }
});

test('private and ambiguous account, purchase and default routes cannot be selected while waiting for a person', () => {
  const labels = ['设备列表', '帮助中心', '返回', '去登录', '开通会员', '会员中心', '钱包首页', '付款详情', 'Order Details'];
  assert.deepEqual(safeHandoffPages(labels, labels.filter(label => label !== '帮助中心')), ['设备列表']);
});
