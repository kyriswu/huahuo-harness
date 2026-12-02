import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AppiumCommandError, type AppiumSession } from '../src/runner/appium.js';
import { executeJob } from '../src/runner/execute.js';
import { jobResultSchema, jobSchema, type JobEvent, type JobStep, type RecoveryPolicy } from '../src/shared/protocol.js';

const appId = 'com.hangzhouchuda.huahuoai';
const target = { using: 'accessibility id', value: 'details' } as const;
const confirmation = { using: 'accessibility id', value: 'confirmation' } as const;
const visible = { id: 'visible', action: 'assertVisible', target, timeoutMs: 250 } as const;
const tap = { id: 'tap', action: 'tap', target, after: confirmation, timeoutMs: 250, repeatSafe: false } as const;

type SessionIO = Pick<AppiumSession,
  'alert' | 'appState' | 'foregroundApp' | 'find' | 'displayed' | 'text' | 'click' | 'clickAlert' | 'activateApp' | 'screenshot'>;

async function executeWithSessionRecovery(
  steps: JobStep[],
  overrides: Partial<SessionIO> = {},
  settings: {
    recovery?: Partial<RecoveryPolicy>; includeScreenshot?: boolean; signal?: AbortSignal;
    resume?: { completedSteps: number; sequence: number };
    onSessionLost?: (error: AppiumCommandError) => boolean | void;
    onCommandError?: (error: unknown) => void;
    captureAndroidHierarchy?: () => Promise<string>;
  } = {},
) {
  const journal: string[] = [];
  const events: JobEvent[] = [];
  const session: SessionIO = {
    alert: async () => null,
    appState: async () => 4,
    foregroundApp: async () => appId,
    find: async (locator) => locator.value,
    displayed: async () => true,
    text: async () => 'Details',
    click: async () => assert.fail('Unexpected tap'),
    clickAlert: async () => assert.fail('Unexpected alert action'),
    activateApp: async () => assert.fail('Unexpected reactivation'),
    screenshot: async () => assert.fail('Unexpected screenshot'),
    ...overrides,
  };
  const job = jobSchema.parse({
    runId: 'run', platform: 'android', appId, caseId: 'details', caseVersion: 'v1', policyVersion: 'v1', steps,
    recovery: { maxAttempts: 1, bannerWaitMs: 0, reactivate: true, ...settings.recovery },
  });
  const result = await executeJob(session as AppiumSession, job, {
    signal: settings.signal ?? new AbortController().signal,
    includeScreenshot: settings.includeScreenshot ?? false,
    emit: (event) => events.push(event),
    markPending: (stepId) => journal.push(stepId),
    resume: settings.resume,
    onSessionLost: settings.onSessionLost,
    onCommandError: settings.onCommandError,
    captureAndroidHierarchy: settings.captureAndroidHierarchy,
  });
  return { result, events, journal };
}

async function execute(...args: Parameters<typeof executeWithSessionRecovery>) {
  const execution = await executeWithSessionRecovery(...args);
  return { ...execution, result: jobResultSchema.parse(execution.result) };
}

test('a lost non-repeat-safe tap is journaled, reported for review and never replayed', async () => {
  let clicks = 0;
  const { result, journal } = await execute([tap], {
    find: async (locator) => locator.value === confirmation.value ? null : locator.value,
    click: async () => { clicks += 1; throw new Error('Lost click response'); },
  });
  assert.equal(result.verdict, 'needs-review');
  assert.equal(result.stepId, tap.id);
  assert.deepEqual(journal, [tap.id]);
  assert.equal(clicks, 1);
});

test('a newly visible postcondition resolves a lost non-repeat-safe tap response', async () => {
  let clicks = 0;
  const { result, events, journal } = await execute([tap], {
    find: async (locator) => locator.value === confirmation.value && clicks === 0 ? null : locator.value,
    click: async () => { clicks += 1; throw new Error('Lost click response'); },
  });
  assert.equal(result.verdict, 'passed');
  assert.deepEqual(journal, [tap.id]);
  assert.equal(clicks, 1);
  assert.deepEqual(events.map(({ kind }) => kind), ['started', 'recovery', 'step']);
});

test('a postcondition already visible before a lost tap response leaves the result unconfirmed', async () => {
  const { result, journal } = await execute([tap], {
    click: async () => { throw new Error('Lost click response'); },
  });
  assert.equal(result.verdict, 'needs-review');
  assert.deepEqual(journal, [tap.id]);
});

test('a repeat-safe tap checks for a late postcondition before it retries', async () => {
  let clicks = 0;
  let confirmationChecks = 0;
  const { result, journal } = await execute([{ ...tap, repeatSafe: true, timeoutMs: 1000 }], {
    find: async (locator) => locator.value === confirmation.value && ++confirmationChecks < 3 ? null : locator.value,
    click: async () => { clicks += 1; throw new Error('Lost click response'); },
  });
  assert.equal(result.verdict, 'passed');
  assert.equal(clicks, 1);
  assert.deepEqual(journal, []);
});

test('a permission alert requires the operator even when a recovery rule names its exact button', async () => {
  const expectedAlert = { text: 'Allow Huahuo camera access?', buttons: ['Allow once', 'Deny'] };
  const { result, journal } = await execute([visible], { alert: async () => expectedAlert },
    { recovery: { alerts: [{ stepId: visible.id, textIncludes: 'camera access', buttonLabel: 'Allow once' }] } });
  assert.equal(result.verdict, 'blocked');
  assert.match(result.message, /授权/);
  assert.deepEqual(journal, []);
});

test('the same membership offer is read for the ordinary account case and preserved for the active member case', async () => {
  const alert = async () => ({ text: '会员权益\n请开通会员', buttons: ['立即开通', '关闭'] });
  const banner = { id: 'banner', action: 'assertText', target: { using: 'id', value: 'paywall' }, expectedText: '请开通会员', timeoutMs: 250 } as const;
  const { result: positive } = await execute([banner], { alert, text: async () => '请开通会员' });
  assert.equal(positive.verdict, 'passed');
  const voice = { ...banner, id: 'voice', target: { using: 'id', value: 'delivery' }, expectedText: '语音已发送' } as const;
  const { result: interrupted } = await execute([voice], { alert, text: async () => '语音已发送' },
    { recovery: { alerts: [{ stepId: voice.id, textIncludes: '开通会员', buttonLabel: '关闭' }] } });
  assert.equal(interrupted.verdict, 'blocked');
  assert.match(interrupted.message, /只读核对/);
});

test('an unknown alert blocks the tap and can preserve screenshot evidence', async () => {
  let clicks = 0;
  const screenshot = 'iVBORw0KGgo=';
  const { result, journal } = await execute([tap], {
    alert: async () => ({ text: 'Unknown alert', buttons: ['Allow'] }),
    clickAlert: async () => { clicks += 1; },
    click: async () => { clicks += 1; },
    screenshot: async () => screenshot,
  }, { includeScreenshot: true });
  assert.equal(result.verdict, 'blocked');
  assert.equal(result.screenshot, screenshot);
  assert.equal(clicks, 0);
  assert.deepEqual(journal, []);
});

test('an interruption brings the app forward and verifies the expected page before continuing', async () => {
  let foreground = 'com.android.launcher';
  const { result, events } = await execute([visible], {
    appState: async () => foreground === appId ? 4 : 3,
    foregroundApp: async () => foreground,
    activateApp: async () => { foreground = appId; },
    find: async (locator) => foreground === appId ? locator.value : null,
  });
  assert.equal(result.verdict, 'passed');
  assert.deepEqual(events.map(({ kind }) => kind), ['started', 'recovery', 'step']);
});

test('a stopped mid-case app records failure and is not relaunched by recovery', async () => {
  let appChecks = 0;
  const { result } = await execute([visible, { ...visible, id: 'next' }], {
    appState: async () => ++appChecks === 1 ? 4 : 1,
  });
  assert.equal(result.verdict, 'failed');
  assert.equal(result.stepId, 'next');
  assert.match(result.message, /unexpectedly stopped/);
});

test('losing the lease in a non-repeat-safe tap leaves the journal pending', async () => {
  const controller = new AbortController();
  let screenshots = 0;
  const { result, journal } = await execute([tap], {
    click: async () => { controller.abort(); throw new Error('Lost device lease'); },
    screenshot: async () => { screenshots += 1; return 'iVBORw0KGgo='; },
  }, { signal: controller.signal, includeScreenshot: true });
  assert.equal(result.verdict, 'needs-review');
  assert.deepEqual(journal, [tap.id]);
  assert.equal(screenshots, 0);
});

test('a resumed run starts at the durable checkpoint and keeps its event sequence', async () => {
  const { result, events } = await execute([tap, visible], {}, { resume: { completedSteps: 1, sequence: 7 } });
  assert.equal(result.verdict, 'passed');
  assert.deepEqual(events.map(({ sequence, kind, stepId }) => [sequence, kind, stepId]), [[8, 'step', visible.id]]);
});

test('a non-repeat-safe tap clears pending only through the atomic step checkpoint', async () => {
  const { result, journal, events } = await execute([tap], { click: async () => {} });
  assert.equal(result.verdict, 'passed');
  assert.deepEqual(journal, [tap.id]);
  assert.deepEqual(events.filter(({ kind }) => kind === 'step').map(({ sequence, stepId }) => [sequence, stepId]), [[2, tap.id]]);
});

test('an unconfirmed recovery alert is preserved for review', async () => {
  const { result, journal } = await execute([visible], {
    alert: async () => ({ text: 'Maintenance notice', buttons: ['Close'] }),
    clickAlert: async () => { throw new Error('Lost alert-click response'); },
  }, { recovery: { alerts: [{ stepId: visible.id, textIncludes: 'Maintenance', buttonLabel: 'Close' }] } });
  assert.equal(result.verdict, 'needs-review');
  assert.deepEqual(journal, [visible.id]);
});

test('the first step after reconnect verifies the foreground without activating it or clicking alerts', async () => {
  let activations = 0;
  const { result } = await execute([visible], {
    foregroundApp: async () => 'com.android.launcher',
    activateApp: async () => { activations += 1; },
  }, { resume: { completedSteps: 0, sequence: 1 } });
  assert.equal(result.verdict, 'blocked');
  assert.equal(activations, 0);
});

test('an expired Appium session pauses at the last durable step and resumes in a replacement session', async () => {
  const next = { ...visible, id: 'next', target: confirmation };
  const failure = new AppiumCommandError('invalid session id', 'The session timed out');
  const errors: AppiumCommandError[] = [];
  const { result, events, journal } = await executeWithSessionRecovery([visible, next], {
    find: async (locator) => {
      if (locator.value === next.target.value) throw failure;
      return locator.value;
    },
    screenshot: async () => assert.fail('A dead session cannot capture evidence'),
  }, {
    onSessionLost: (error) => { errors.push(error); },
    onCommandError: () => assert.fail('Session loss is separate from device transport errors'),
    captureAndroidHierarchy: async () => assert.fail('A dead session is not an Android lookup timeout'),
    includeScreenshot: true,
  });
  assert.equal(result, undefined);
  assert.deepEqual(errors, [failure]);
  assert.deepEqual(journal, []);
  assert.deepEqual(events.map(({ sequence, kind, stepId }) => [sequence, kind, stepId]), [
    [1, 'started', undefined], [2, 'step', visible.id],
  ]);
  const resumed = await execute([visible, next], {
    find: async (locator) => {
      assert.equal(locator.value, next.target.value);
      return locator.value;
    },
  }, { resume: { completedSteps: 1, sequence: events.length } });
  assert.equal(resumed.result.verdict, 'passed');
  assert.deepEqual(resumed.events.map(({ sequence, kind, stepId }) => [sequence, kind, stepId]), [[3, 'step', next.id]]);
});

test('session loss during a repeat-safe tap leaves a retryable checkpoint without a second command on the old session', async () => {
  const failure = new AppiumCommandError('no such driver', 'The session ended');
  let clicks = 0;
  let notified = 0;
  const { result, journal } = await executeWithSessionRecovery([{ ...tap, repeatSafe: true }], {
    find: async (locator) => {
      assert.equal(clicks, 0, 'No lookup may use the lost session');
      return locator.value === target.value ? locator.value : null;
    },
    click: async () => { clicks += 1; throw failure; },
  }, { onSessionLost: (error) => { assert.equal(error, failure); notified += 1; } });
  assert.equal(result, undefined);
  assert.equal(clicks, 1);
  assert.equal(notified, 1);
  assert.deepEqual(journal, []);
});

test('session loss during an unconfirmed tap or recovery alert needs review', async (context) => {
  const failure = new AppiumCommandError('invalid session id', 'The session ended');
  const changed = async () => { throw failure; };
  const settings = {
    onSessionLost: () => assert.fail('An unconfirmed action cannot reopen the session'),
    includeScreenshot: true,
  };
  await context.test('tap', async () => {
    const { result, journal } = await execute([tap], { click: changed }, settings);
    assert.equal(result.verdict, 'needs-review');
    assert.equal(result.stepId, tap.id);
    assert.deepEqual(journal, [tap.id]);
  });
  await context.test('alert', async () => {
    const { result, journal } = await execute([visible], {
      alert: async () => ({ text: 'Maintenance notice', buttons: ['Close'] }),
      clickAlert: changed,
    }, { ...settings, recovery: { alerts: [{ stepId: visible.id, textIncludes: 'Maintenance', buttonLabel: 'Close' }] } });
    assert.equal(result.verdict, 'needs-review');
    assert.match(result.message, /recovery alert action/);
    assert.deepEqual(journal, [visible.id]);
  });
});

test('ambiguous transport errors and aborted leases stay on the existing paths', async () => {
  const failure = new TypeError('fetch failed', { cause: new Error('ECONNRESET') });
  const errors: unknown[] = [];
  const settings = {
    onSessionLost: () => assert.fail('No current lease or explicit missing session'),
    onCommandError: (error: unknown) => errors.push(error),
  };
  const transport = await execute([visible], { find: async () => { throw failure; } }, settings);
  assert.equal(transport.result.verdict, 'blocked');
  assert.deepEqual(errors, [failure]);

  const controller = new AbortController();
  const cancelled = await execute([visible], {
    find: async () => { controller.abort(); throw new AppiumCommandError('invalid session id', 'Gone'); },
  }, { ...settings, signal: controller.signal });
  assert.equal(cancelled.result.verdict, 'blocked');
  assert.match(cancelled.result.message, /lease was lost/);
});

test('a caller with no remaining retry budget can decline to reopen an expired session', async () => {
  const failure = new AppiumCommandError('invalid session id', 'The session ended');
  let attempts = 0;
  const { result, journal } = await execute([visible], {
    find: async () => { throw failure; },
  }, { onSessionLost: () => { attempts += 1; return false; } });
  assert.equal(result.verdict, 'blocked');
  assert.match(result.message, /Appium session/);
  assert.equal(attempts, 1);
  assert.deepEqual(journal, []);
});
