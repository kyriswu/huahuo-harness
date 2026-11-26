import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AppiumSession } from '../src/runner/appium.js';
import { executeJob, type VisualRecoveryInput } from '../src/runner/execute.js';
import { jobSchema, type JobEvent, type JobStep, type VisualAssessment } from '../src/shared/protocol.js';

const appId = 'com.hangzhouchuda.huahuoai';
const target = { using: 'accessibility id', value: 'details' } as const;
const step = { id: 'details', action: 'assertVisible', target, timeoutMs: 250 } as const;
const screenshot = 'iVBORw0KGgo=';
const dismiss = { decision: 'dismiss', reason: '临时提示可关闭。', buttonLabel: '关闭' } as const;
const wait = { decision: 'wait', reason: '页面仍在加载。' } as const;

type SessionIO = Pick<AppiumSession,
  'alert' | 'appState' | 'foregroundApp' | 'find' | 'displayed' | 'click' | 'clickAlert' | 'screenshot'>;

async function run(
  overrides: Partial<SessionIO>,
  assessVisual: (input: VisualRecoveryInput, signal: AbortSignal) => Promise<VisualAssessment>,
  action: JobStep = step,
  signal = new AbortController().signal,
) {
  const events: JobEvent[] = [];
  const pending: Array<string | null> = [];
  const session: SessionIO = {
    alert: async () => null,
    appState: async () => 4,
    foregroundApp: async () => appId,
    find: async () => target.value,
    displayed: async () => true,
    click: async () => assert.fail('Unexpected tap'),
    clickAlert: async () => assert.fail('Unexpected alert action'),
    screenshot: async () => screenshot,
    ...overrides,
  };
  const job = jobSchema.parse({
    runId: 'run', platform: 'android', appId, caseId: 'details', caseVersion: '1', policyVersion: '1', steps: [action],
    recovery: { maxAttempts: 1, bannerWaitMs: 0 },
  });
  const result = await executeJob(session as AppiumSession, job, {
    signal, includeScreenshot: false, assessVisual,
    emit: (event) => events.push(event),
    markPending: (id) => pending.push(id),
  });
  return { result, events, pending };
}

test('vision may suggest an exact close button before the original assertion is rechecked', async () => {
  const notice = { text: '活动提示', buttons: ['关闭', '继续'] };
  let alert: typeof notice | null = notice;
  const assessments: VisualRecoveryInput[] = [];
  const clicks: Array<[string, string | undefined]> = [];
  const { result, events } = await run({
    alert: async () => alert,
    clickAlert: async (label, text) => { clicks.push([label, text]); alert = null; },
  }, async (input) => { assessments.push(input); return dismiss; });
  assert.equal(result.verdict, 'passed');
  assert.equal(result.screenshot, undefined);
  assert.deepEqual(assessments, [{ kind: 'unexpected-alert', stepId: step.id, screenshot, alertText: notice.text, buttons: notice.buttons }]);
  assert.deepEqual(clicks, [['关闭', notice.text]]);
  assert(events.some(({ kind, message }) => kind === 'recovery' && message.includes('关闭临时弹窗')));
});

test('vision cannot grant permission or act on a different dialog', async () => {
  for (const buttonLabel of ['允许', '关闭']) {
    let alert = { text: '请求相机权限', buttons: [buttonLabel] };
    let clicks = 0;
    const { result } = await run({
      alert: async () => alert,
      clickAlert: async () => { clicks += 1; },
    }, async () => {
      if (buttonLabel === '关闭') alert = { ...alert, text: '弹窗已改变' };
      return { ...dismiss, buttonLabel };
    });
    assert.equal(result.verdict, 'blocked');
    assert.equal(clicks, 0);
  }
});

test('visual waiting occurs once and still requires the original target', async () => {
  for (const recovers of [true, false]) {
    let attempts = 0;
    let visible = false;
    const { result, events } = await run({
      find: async (locator) => visible ? locator.value : null,
    }, async ({ kind }) => {
      assert.equal(kind, 'missing-target');
      attempts += 1;
      visible = recovers;
      return wait;
    });
    assert.equal(attempts, 1);
    assert.equal(result.verdict, recovers ? 'passed' : 'failed');
    assert(events.some(({ kind, message }) => kind === 'recovery' && message.includes('按原定位重新检查')));
  }
});

test('a visual wait re-observes a transient dialog through more than one poll', async () => {
  let observationsAfterAssessment = 0;
  let assessed = false;
  const alert = { text: '活动提示', buttons: ['关闭'] };
  const { result } = await run({
    alert: async () => !assessed || ++observationsAfterAssessment < 3 ? alert : null,
  }, async () => { assessed = true; return wait; });
  assert.equal(result.verdict, 'passed');
  assert.equal(observationsAfterAssessment, 4);
});

test('vision never captures an unrelated foreground app or changes an uncertain tap', async () => {
  const notice = { text: '活动提示', buttons: ['关闭'] };
  let captures = 0;
  let assessments = 0;
  const unrelated = await run({
    alert: async () => notice,
    foregroundApp: async () => 'com.example.unrelated',
    screenshot: async () => { captures += 1; return screenshot; },
  }, async () => { assessments += 1; return dismiss; });
  assert.equal(unrelated.result.verdict, 'blocked');
  assert.equal(captures, 0);
  assert.equal(assessments, 0);

  const postcondition = { ...target, value: 'confirmation' };
  let taps = 0;
  let alertActions = 0;
  const interrupted = await run({
    alert: async () => taps > 0 ? notice : null,
    find: async (locator) => locator.value === postcondition.value ? null : locator.value,
    click: async () => { taps += 1; throw new Error('response lost'); },
    clickAlert: async () => { alertActions += 1; },
  }, async () => { assessments += 1; return dismiss; }, {
    ...step, action: 'tap', after: postcondition, repeatSafe: false,
  });
  assert.equal(interrupted.result.verdict, 'needs-review');
  assert.deepEqual(interrupted.pending, [step.id]);
  assert.equal(taps, 1);
  assert.equal(alertActions, 0);
  assert.equal(assessments, 1);
});

test('an unavailable or cancelled assessment preserves the deterministic outcome', async () => {
  const alert = async () => ({ text: '活动提示', buttons: ['关闭'] });
  const unavailable = await run({ alert }, async () => { throw new Error('model unavailable'); });
  assert.equal(unavailable.result.verdict, 'blocked');
  assert(unavailable.events.some(({ kind, message }) => kind === 'warning' && message.includes('视觉判断暂不可用')));

  const controller = new AbortController();
  let cancelled = false;
  const interrupted = await run({ alert }, async (_input, signal) => {
    controller.abort();
    cancelled = signal.aborted;
    return dismiss;
  }, step, controller.signal);
  assert.equal(interrupted.result.verdict, 'blocked');
  assert.match(interrupted.result.message, /lease was lost/);
  assert.equal(cancelled, true);
});
