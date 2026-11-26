import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AppiumSession } from '../src/runner/appium.js';
import { executeJob } from '../src/runner/execute.js';
import { jobResultSchema, jobSchema, type JobEvent, type JobStep, type RecoveryPolicy } from '../src/shared/protocol.js';

const appId = 'com.hangzhouchuda.huahuoai';
const target = { using: 'accessibility id', value: 'details' } as const;
const confirmation = { using: 'accessibility id', value: 'confirmation' } as const;
const visible = { id: 'visible', action: 'assertVisible', target, timeoutMs: 250 } as const;
const tap = { id: 'tap', action: 'tap', target, after: confirmation, timeoutMs: 250, repeatSafe: false } as const;

type SessionIO = Pick<AppiumSession,
  'alert' | 'appState' | 'foregroundApp' | 'find' | 'displayed' | 'text' | 'click' | 'clickAlert' | 'activateApp' | 'screenshot'>;

async function execute(
  steps: JobStep[],
  overrides: Partial<SessionIO> = {},
  settings: { recovery?: Partial<RecoveryPolicy>; includeScreenshot?: boolean; signal?: AbortSignal } = {},
) {
  const journal: Array<string | null> = [];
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
  });
  return { result: jobResultSchema.parse(result), events, journal };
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
  assert.deepEqual(journal, [tap.id, null]);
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

test('an expected permission alert is dismissed only using its configured exact button', async () => {
  const expectedAlert = { text: 'Allow Huahuo camera access?', buttons: ['Allow once', 'Deny'] };
  let alert: typeof expectedAlert | null = expectedAlert;
  const { result } = await execute([visible], {
    alert: async () => alert,
    clickAlert: async (label, text) => {
      assert.equal(label, 'Allow once');
      assert.equal(text, expectedAlert.text);
      alert = null;
    },
  }, { recovery: { alerts: [{ stepId: visible.id, textIncludes: 'camera access', buttonLabel: 'Allow once' }] } });
  assert.equal(result.verdict, 'passed');
  assert.equal(alert, null);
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
