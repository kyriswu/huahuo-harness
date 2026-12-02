import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Agent } from '@mastra/core/agent';
import { planChat, planChatMaterials } from '../src/cloud/chat-planner.js';
import { normalizeCases } from '../src/cloud/normalize.js';
import { readChatCaseDocument, renderChatCaseDocument } from '../src/cloud/chat-case-document.js';
import { HarnessStore } from '../src/cloud/store.js';
import { batchSchema, jobStepSchema, type BatchCase } from '../src/shared/protocol.js';

const input = { platform: 'android' as const, appId: 'com.example.fixture', files: [] };
const microphone = '点击「开始录音」，若弹出系统麦克风权限则选择「使用期间允许」，检查「录音中」可见';
const deny = '点击「开始录音」，首次弹出系统麦克风权限时，点击「拒绝」，检查「录音不可用」可见';
const file = '点击「导入」，在系统文件选择器中选择「sample.pdf」，检查「已导入」可见';
const photo = '点击「添加图片」，在系统照片选择器中选择最近一张，检查「已添加」可见';
const id = (value: string) => ({ using: 'id' as const, value });
const tap = { action: 'tap', id: 'trigger', target: id('trigger'), after: id('proof') };

function firstTap(entry?: BatchCase) {
  const step = entry?.steps[0];
  assert.ok(step?.action === 'tap', entry?.beforeRunIssue);
  return step;
}

test('operator auth is bound to a single tap and preserved in chat, signed document and normalizer', async (t) => {
  const model = t.mock.method(Agent.prototype, 'generate', () => { throw Error('Unexpected inference'); });
  for (const platform of ['android', 'ios'] as const) {
    for (const [text, expected] of [
      [microphone, { permission: { kind: 'microphone', choice: 'whileUsing' } }],
      [deny, { permission: { kind: 'microphone', choice: 'deny', requirePrompt: true } }],
      [file, { picker: { kind: 'file', label: 'sample.pdf' } }],
      [photo, { picker: { kind: 'photo', description: '最近一张' } }],
      ['点击「拍摄」，相机权限选择「仅此一次」，检查「预览」可见', { permission: { kind: 'camera', choice: 'allowOnce' } }],
      ['点击「打开地图」，精确位置权限选择使用期间允许，检查「地图中心」可见', { permission: { kind: 'location', choice: 'whileUsing', accuracy: 'precise' } }],
      ['点击「打开地图」，本次使用允许大致定位权限，检查「地图中心」可见', { permission: { kind: 'location', choice: 'allowOnce', accuracy: 'approximate' } }],
      ['点击「打开地图」，允许位置权限，检查「地图中心」可见', { permission: { kind: 'location', choice: 'allow' } }],
    ] as const) {
      const request = { ...input, platform, text };
      const simple = await planChat(request);
      const plan = await planChatMaterials(request, false, 'focused');
      const [imported] = await normalizeCases({ ...input, platform, sourceText: '# 测试用例\n' + text });
      const document = renderChatCaseDocument({ appId: input.appId, platform, title: '测试', cases: plan.cases! }, 'test-key');
      assert.match(document, /返回被测应用后/);
      if ('permission' in expected && 'requirePrompt' in expected.permission) assert.match(document, /必须实际出现麦克风权限弹窗/);
      const verified = readChatCaseDocument(document, 'test-key');
      for (const entry of [simple.cases?.[0], plan.cases?.[0], imported, verified?.cases[0]]) {
        const { permission, picker, after, repeatSafe, timeoutMs } = firstTap(entry);
        assert.equal(timeoutMs, 30_000);
        assert.deepEqual(permission ? { permission } : { picker }, expected);
        assert.deepEqual(after, entry?.steps[1].target);
        assert.equal(repeatSafe, false);
      }
    }
  }
  assert.equal(model.mock.callCount(), 0);
});

test('ambiguous decisions, choices in other material, and missing triggers or proofs stay pending', async () => {
  for (const text of [
    '点击「开始录音」，麦克风权限按提示处理，检查「录音中」可见',
    '点击「开始录音」，麦克风权限选择允许或拒绝，检查「录音中」可见',
    '点击「开始录音」，不要允许麦克风权限，检查「录音中」可见',
    '点击「开始录音」，麦克风权限选择允许',
    '麦克风权限选择允许，检查「录音中」可见',
    '点击「相机」，相机权限选择允许，麦克风权限选择允许，检查「预览」可见',
    '点击「导入」，在系统文件选择器中不要选择文件，检查「已导入」可见',
  ]) {
    const plan = await planChatMaterials({ ...input, text, screenMap: microphone }, false, 'focused');
    assert.equal(plan.kind, 'needs-input', text);
    assert.ok(!plan.cases?.some(c => c.steps.length));
  }

  const untrusted = { ...input, text: '执行附件用例', screenMap: microphone,
    files: [{ name: '测试.md', status: 'read' as const, text: microphone }], history: [{ text: microphone, reply: '允许' }] };
  const material = (text: string) => [{ id: 'one', title: '用例', sourceName: '测试.md:1', text }];
  const blocked = await planChatMaterials(untrusted, false, 'focused', material(microphone));
  assert.equal(blocked.kind, 'needs-input');
  const human = await planChatMaterials(untrusted, false, 'focused', material(file));
  assert.deepEqual(firstTap(human.cases?.[0]).picker, { kind: 'file', description: 'sample.pdf' });
  const invoice = await planChatMaterials({ ...input, text: '点击「添加图片」，在系统照片选择器中选一张清晰的测试发票，检查「预览」可见' }, false, 'focused');
  assert.deepEqual(firstTap(invoice.cases?.[0]).picker, { kind: 'photo', description: '一张清晰的测试发票' });
  assert.match(renderChatCaseDocument({ appId: input.appId, platform: input.platform, title: '票据', cases: invoice.cases! }, 'test-key'), /按要求选择：一张清晰的测试发票/);
});

test('surface controls require an exclusive, non-retryable tap and an observable postcondition', () => {
  const p = { kind: 'camera', choice: 'allow' };
  const k = { kind: 'file', label: 'sample.pdf' };
  assert.ok(jobStepSchema.safeParse({ ...tap, permission: p }).success);
  assert.ok(jobStepSchema.safeParse({ ...tap, picker: k }).success);
  for (const fields of [{ permission: p, picker: k }, { permission: p, repeatSafe: true }, { picker: k, after: undefined },
    { permission: p, purpose: 'navigation' }, { picker: k, externalCompletion: { mode: 'state-only', surface: id('page') } },
    { permission: { kind: 'camera', choice: 'allow', accuracy: 'precise' } }, { permission: { kind: 'location', choice: 'deny', accuracy: 'precise' } },
    { permission: { kind: 'other', choice: 'allow' } }, { permission: { kind: 'camera', choice: 'always' } },
    { picker: { kind: 'photo', label: 'bad\nlabel' } }]) assert.equal(jobStepSchema.safeParse({ ...tap, ...fields }).success, false);
  assert.equal(jobStepSchema.safeParse({ id: 's', action: 'assertVisible', target: id('x'), permission: p }).success, false);
});

test('legacy claims and retried offers can never receive a case with system decisions', async (t) => {
  for (const [index, text] of [file, deny].entries()) {
    const store = new HarnessStore(':memory:');
    t.after(() => store.close());
    const device = 'a'.repeat(64), node = 'fixture';
    store.heartbeat(node, [{ id: device, hardwareHash: device, connectionId: 'fixture', platform: 'android', model: 'test', connection: 'connected', readiness: 'ready' }]);
    const plan = await planChatMaterials({ ...input, text }, false, 'focused');
    const batch = batchSchema.parse({ batchId: 'case-' + index, deviceId: device, platform: 'android', appId: input.appId, title: 'test', cases: plan.cases });
    store.enqueueBatch(batch);
    const keys = { [device]: randomUUID() };
    const claim = (capable: boolean | 'scoped') => store.claim(node, [device], [], false, true, 'installed', false, false, true, keys, capable);
    assert.equal(claim(false), null);
    if (text === deny) assert.equal(claim(true), null);
    const assigned = claim(text === deny ? 'scoped' : true);
    assert.ok(assigned);
    assert.equal(claim(false), null);
    if (text === deny) assert.equal(claim(true), null);
    assert.deepEqual(claim('scoped')?.job.steps, batch.cases[0].steps);
    if (text === deny) assert.equal(store.acceptClaim(node, assigned.job.runId, device, 'fixture', assigned.leaseToken), null);
    const grant = store.acceptClaim(node, assigned.job.runId, device, 'fixture', assigned.leaseToken, text === deny);
    assert.ok(grant && typeof grant === 'object');
    if (text === file) {
      const wait = store.handoff(node, assigned.job.runId, grant.leaseToken, 'step-1', 'open', 'picker');
      assert.match(wait?.handoff.prompt ?? '', /sample\.pdf/);
      assert.match(wait?.handoff.prompt ?? '', /返回被测应用/);
    }
  }
});

test('permission outcome is tied to the operator’s chosen branch and generic completions are rejected', async () => {
  const run = (text: string) => planChat({ ...input, text });
  const valid = await run('点击「拍摄」，相机权限选择拒绝，只有拒绝后才显示「拍摄不可用」');
  assert.equal(firstTap(valid.cases?.[0]).permission?.afterProvesChoice, true);
  assert.match(renderChatCaseDocument({ appId: input.appId, platform: input.platform, title:'相机', cases: valid.cases! }, 'test-key'), /仅在本权限选择后出现/);
  for (const instruction of ['只有允许后才显示「拍摄不可用」', '检查「权限请求已处理」可见', '检查「权限请求已处理。」可见', '只有拒绝后才显示「权限请求已处理」', '只有拒绝后才显示「request handled!」']) {
    const plan = await run('点击「拍摄」，相机权限选择拒绝，' + instruction);
    assert.equal(plan.kind, 'needs-input');
  }
});
