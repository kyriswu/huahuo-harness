import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AppiumCommandError, type AppiumSession } from '../src/runner/appium.js';
import { executeJob } from '../src/runner/execute.js';
import { jobSchema, type JobEvent, type JobStep } from '../src/shared/protocol.js';

const appId = 'com.hangzhouchuda.huahuoai';
const phone: JobStep = {
  id: 'phone', action: 'assertVisible', timeoutMs: 5000,
  target: { using: 'accessibility id', value: '手机号输入框' },
};
const code: JobStep = {
  id: 'code', action: 'assertVisible', timeoutMs: 5000,
  target: { using: 'accessibility id', value: '验证码输入框' },
};

function snapshot(...labels: string[]) {
  const nodes = labels.map((label, index) =>
    '<node index="' + index + '" class="android.widget.EditText" package="' + appId + '"'
    + ' text="" content-desc="' + label + '" resource-id="" bounds="[12,' + (20 + 56 * index)
    + '][200,' + (60 + 56 * index) + ']" enabled="true" focusable="true" />');
  return '<hierarchy rotation="0">' + nodes.join('') + '</hierarchy>';
}

async function run(
  steps: JobStep[],
  xml: string,
  { maxAttempts = 1, platform = 'android', unavailable = false, alertTimeout = false }:
    { maxAttempts?: number; platform?: 'android' | 'ios'; unavailable?: boolean; alertTimeout?: boolean } = {},
) {
  const events: JobEvent[] = [];
  let captures = 0;
  let lookups = 0;
  const session = {
    alert: async () => {
      if (alertTimeout) throw new AppiumCommandError('unknown error', 'Alert lookup timed out');
      return null;
    },
    appState: async () => 4,
    foregroundApp: async () => appId,
    find: async () => {
      lookups += 1;
      throw new AppiumCommandError('unknown error', 'Could not proxy command: timeout of 15000ms exceeded');
    },
    click: async () => assert.fail('A read-only recovery must never click'),
  } as unknown as AppiumSession;
  const job = jobSchema.parse({
    runId: 'login', platform, appId, caseId: 'login', caseVersion: '1', policyVersion: '1',
    steps, recovery: { maxAttempts, bannerWaitMs: 0 },
  });
  const result = await executeJob(session, job, {
    signal: new AbortController().signal,
    includeScreenshot: false,
    captureAndroidHierarchy: async () => {
      captures += 1;
      if (unavailable) throw new Error('Untrusted XML should never be copied to the result');
      return xml;
    },
    emit: (event) => events.push(event),
    markPending: () => assert.fail('A read-only recovery must never mark a click'),
  });
  return { result, events, captures, lookups };
}

test('one Android tree captured after Appium lookup timeout verifies all remaining read-only steps', async () => {
  const { result, captures, lookups, events } = await run([phone, code], snapshot('手机号输入框', '验证码输入框'));
  assert.equal(result.verdict, 'passed');
  assert.match(result.message, /Android 系统控件树核对剩余 2 步/);
  assert.equal(captures, 1);
  assert.equal(lookups, 1);
  assert.deepEqual(events.filter(({ kind }) => kind === 'step').map(({ stepId }) => stepId), ['phone', 'code']);
  assert.ok(events.some(({ kind }) => kind === 'recovery'));
});

test('missing Android tree evidence blocks the uncovered step after a recovered assertion', async () => {
  const { result, captures, events } = await run([phone, code], snapshot('手机号输入框'));
  assert.equal(captures, 1);
  assert.equal(result.verdict, 'blocked');
  assert.equal(result.stepId, 'code');
  assert.ok(events.some(({ kind, stepId }) => kind === 'step' && stepId === 'phone'));
  assert.ok(events.some(({ kind, stepId }) => kind === 'warning' && stepId === 'code'));
});

test('Android tree fallback also covers a timeout while checking for an alert before the lookup', async () => {
  const { result, captures, lookups, events } = await run(
    [phone, code], snapshot('手机号输入框', '验证码输入框'), { alertTimeout: true },
  );
  assert.equal(lookups, 0);
  assert.equal(captures, 1);
  assert.equal(result.verdict, 'passed');
  assert.deepEqual(events.filter(({ kind }) => kind === 'step').map(({ stepId }) => stepId), ['phone', 'code']);
});

test('Android tree fallback is excluded for tap cases, iOS, and disabled recovery', async () => {
  const tap: JobStep = { ...phone, id: 'tap', action: 'tap', repeatSafe: false };
  const scenarios = [
    await run([phone, tap], snapshot('手机号输入框')),
    await run([phone], snapshot('手机号输入框'), { platform: 'ios' }),
    await run([phone], snapshot('手机号输入框'), { maxAttempts: 0 }),
  ];
  for (const { result, captures } of scenarios) {
    assert.equal(result.verdict, 'blocked');
    assert.equal(captures, 0);
  }
});

test('a failed Android dump records a bounded warning without returning device content', async () => {
  const { result, events } = await run([phone], '', { unavailable: true });
  assert.equal(result.verdict, 'blocked');
  assert.match(result.message, /读取当前应用的 Android 系统控件树失败/);
  assert.ok(events.some(({ kind }) => kind === 'warning'));
  assert.doesNotMatch(JSON.stringify({ result, events }), /Untrusted XML/);
});
