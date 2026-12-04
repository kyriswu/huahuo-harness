import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { flowSteps } from '../src/cloud/run-flow-model.js';
import { locatorDisplayText } from '../src/cloud/chat-case-document.js';
import type { HandoffState, JobEvent, JobStep } from '../src/shared/protocol.js';

const steps: JobStep[] = ['check-account', 'verify-device', 'check-list'].map(id => ({
  id, action: 'assertVisible', target: { using: 'accessibility id', value: id }, timeoutMs: 5000,
}));
const request: HandoffState = { requestId: '4f9862ae-f82d-418b-a4cc-5995fcfc5da7', runId: 'trial', caseId: 'sample', deviceId: 'sample-device',
  stepId: steps[1].id, state: 'waiting', prompt: '请核对设备标签', expiresAt: 1_800_000_000_000 };
const start: JobEvent = { sequence: 1, kind: 'started', message: '已开始执行用例。' };
const first: JobEvent = { sequence: 2, kind: 'step', stepId: steps[0].id, message: '当前账号正确。' };
const later: JobEvent = { sequence: 4, kind: 'step', stepId: steps[1].id, message: '设备已核实。' };
const run = { status: 'running' as const, job: { steps }, events: [start, first], handoffs: [request] };

test('flow is browser-serializable and uses the selected run and step receipts', () => {
  const isolated = runInNewContext('(' + flowSteps.toString() + ')') as typeof flowSteps;
  const result = isolated(run, locatorDisplayText);
  assert.equal(result.currentId, steps[1].id);
  assert.equal(result.summary, request.prompt);
  assert.deepEqual(Array.from(result.nodes, node => node.state), ['done', 'waiting', 'pending']);
  assert.deepEqual(Array.from(result.nodes[0].events), [first]);
  assert.deepEqual(Array.from(result.nodes[1].requests), [request]);
});

test('numbered Android and iOS input locators have readable titles without guessing custom XPath', () => {
  const examples = [
    ['(//android.widget.EditText)[2][@focused="false"]', '第 2 个输入框（无光标）'],
    ["(//XCUIElementTypeSecureTextField)[1][@focused='true']", '第 1 个输入框（有光标）'],
    ['(//XCUIElementTypeTextField)[3]', '第 3 个输入框'],
    ['(//android.widget.EditText)[2]/following-sibling::*', 'field'],
  ] as const;
  for (const [value, expected] of examples) {
    const step: JobStep = { id: 'field', action: 'assertVisible', timeoutMs: 5000, target: { using: 'xpath', value } };
    assert.equal(flowSteps({ ...run, job: { steps: [step] } }, locatorDisplayText).nodes[0].title, '检查可见 · ' + expected);
  }
  const android: JobStep = { id: 'field', action: 'assertVisible', timeoutMs: 5000, target: { using: '-android uiautomator',
    value: 'new UiSelector().className("android.widget.EditText").enabled(true).focusable(true).instance(1)' } };
  assert.equal(flowSteps({ ...run, job: { steps: [android] } }).nodes[0].title, '检查可见 · 第 2 个可用输入框');
});

test('node resumes only when a step receipt arrives, including after read recovery or human reply', () => {
  const interruptedRead: JobEvent = { sequence: 3, kind: 'recovery', message: '正在恢复设备读取', stepId: steps[1].id,
    handoffRead: { phase: 'recovering', at: 100, requestId: request.requestId } };
  const recovering = flowSteps({ ...run, events: [start, first, interruptedRead] });
  assert.equal(recovering.currentId, steps[1].id);
  assert.equal(recovering.nodes[1].label, '恢复读取');
  assert.equal(recovering.summary, interruptedRead.message);
  const replied = { ...request, reply: { decision: 'recheck' as const, source: 'admin' as const } };
  assert.equal(flowSteps({ ...run, handoffs: [replied] }).nodes[1].state, 'current');
  const continued = flowSteps({ ...run, events: [start, first, interruptedRead, later] });
  assert.equal(continued.currentId, steps[2].id);
  assert.equal(continued.nodes[1].state, 'done');
});

test('window recovery holds the current step and only a completion receipt advances it', () => {
  const events = [start, first];
  const monitor = {stepId: steps[1].id, sequence: 3, message: '正在重新读取窗口。', windowRecovery: 'waiting' as const};
  const job = {...run, events, stepMonitoring: monitor, handoffs: []};
  const waiting = flowSteps(job);
  assert.equal(waiting.currentId, steps[1].id);
  assert.equal(waiting.nodes[1].state, 'waiting');
  assert.equal(waiting.nodes[1].label, '等待 App 窗口');
  assert.equal(waiting.summary, monitor.message);
  const verified = {...monitor, windowRecovery: 'verified' as const, message: '窗口读取成功。'};
  const restored = flowSteps({...job, stepMonitoring: verified});
  assert.equal(restored.currentId, steps[1].id);
  assert.equal(restored.nodes[1].state, 'current');
  assert.equal(restored.nodes[1].label, 'App 窗口已恢复');
  const advanced = flowSteps({...job, stepMonitoring: verified, events: [...events, later]});
  assert.equal(advanced.currentId, steps[2].id);
  assert.equal(advanced.nodes[2].label, '执行中');
  const stale = flowSteps({...job, events: [...events, {stepId: monitor.stepId, sequence: 3, kind:'recovery', message: verified.message}],
    stepMonitoring: {...monitor, windowRecovery: undefined, message: '等待 Runner 重新核对设备连接与目标 App 窗口。'}});
  assert.doesNotMatch(stale.summary, /读取成功/);
});

test('no executing node while queued, preparing, or after the final step receipt', () => {
  const preparing = { ...run, events: [], handoffs: [], installPrompt: { instruction: '请在手机上确认安装。' } };
  assert.equal(flowSteps({ ...preparing, status: 'queued' }).currentId, undefined);
  assert.equal(flowSteps(preparing).summary, preparing.installPrompt.instruction);
  assert.equal(flowSteps({ ...preparing, installPrompt: undefined }).currentId, undefined);
  assert.equal(flowSteps({ ...run, events: [start, first, later, { ...later, sequence: 5, stepId: steps[2].id }] }).currentId, undefined);
});

test('active monitoring, expired handoff, operator stop and outstanding review remain distinct', () => {
  const monitoring = { ...request, monitoring: true as const, prompt: '仍未看到本步完成标志，Runner 正在再次核验。' };
  const watching = flowSteps({ ...run, handoffs: [monitoring] });
  assert.equal(watching.summary, monitoring.prompt);
  assert.equal(watching.nodes[1].label, '等待完成标志');
  assert.equal(flowSteps({ ...run, handoffs: [{ ...request, state: 'expired' }] }).nodes[1].state, 'current');
  const stopped = flowSteps({ ...run, handoffs: [{ ...request, state: 'blocked', reply: { source: 'admin', decision: 'stopped' } }] });
  assert.equal(stopped.nodes[1].label, '人工已终止');
  const completed = { ...run, status: 'completed' as const, result: { verdict: 'needs-review' as const, message: '读取结果不明。', stepId: request.stepId } };
  const outstanding = flowSteps({ ...completed, reviewPending: true });
  assert.match(outstanding.summary, /设备待复核/);
  assert.equal(outstanding.nodes[1].label, '待复核');
  assert.equal(flowSteps(completed).nodes[1].label, '未能核实');
});

test('terminal case-level result stays on the case and explicit earlier failure keeps all later receipts', () => {
  const completed = { ...run, status: 'completed' as const, events: [start, first, later, { ...later, sequence: 5, stepId: steps[2].id }] };
  const failed = flowSteps({ ...completed, result: { verdict: 'failed', message: '发生崩溃，后续已恢复。', stepId: first.stepId } });
  assert.deepEqual(failed.nodes.map(node => node.state), ['problem', 'done', 'done']);
  assert.equal(failed.currentId, undefined);
  assert.equal(failed.nodes[0].events[0], first);
  const skipped = flowSteps({ ...completed, events: [start, first, { ...later, completionSource: 'operator-skipped' }],
    result: { verdict: 'inconclusive', stepId: later.stepId, message: '本步人工跳过。' } });
  assert.deepEqual(skipped.nodes.map(node => node.state), ['done', 'skipped', 'pending']);
  const interrupted = flowSteps({ ...run, status: 'interrupted', result: { verdict: 'blocked', message: '设备未完成准备。' } });
  assert.deepEqual(interrupted.nodes.map(node => node.state), ['done', 'pending', 'pending']);
  assert.equal(interrupted.currentId, undefined);
  const withoutResult = flowSteps({ ...run, status: 'interrupted' });
  assert.ok(withoutResult.summary.includes(steps[1].id));
  assert.equal(withoutResult.nodes[1].label, '无完成回执');
});
