import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { AppiumCommandError, type AppiumSession } from '../src/runner/appium.js';
import { executeJob, type HandoffExchange } from '../src/runner/execute.js';
import { jobSchema, type JobEvent } from '../src/shared/protocol.js';

const appId = 'com.hangzhouchuda.huahuoai';
const target = { using: 'accessibility id', value: '确认结果' } as const;
const handoff = { id: 'human', action: 'handoff', target, expectedText: '已确认', prompt: '请核对测试数据。' } as const;
const job = () => jobSchema.parse({
  runId: 'run', platform: 'android', appId, caseId: 'case', caseVersion: '1', policyVersion: '1', steps: [handoff], recovery: {},
});
const requestId = '8a9c3799-fdff-4207-9257-c684bed41674';
const response = (state: 'waiting' | 'completed' | 'expired' | 'blocked', remaining = 5000) => ({
  requestId, state, expiresAt: 1000 + remaining, serverTime: 1000,
});
const never = async () => assert.fail('a handoff must not tap, reactivate, recover, or capture evidence');

function fixture(
  exchange: HandoffExchange,
  state: { visible?: boolean; text?: string; app?: string; alert?: boolean } = {},
  overrides: Partial<Pick<AppiumSession, 'foregroundApp' | 'findUnique' | 'appState'>> = {},
) {
  const events: JobEvent[] = [];
  const starts: string[] = [];
  const calls: string[] = [];
  const session = {
    appState: async () => state.app && state.app !== appId ? 3 : 4,
    foregroundApp: async () => state.app ?? appId,
    alert: async () => state.alert ? { text: 'System alert', buttons: ['OK'] } : null,
    findUnique: async (locator: typeof target) => { calls.push(locator.value); return state.visible ? 'element' : null; },
    displayed: async () => true,
    text: async () => state.text ?? '已确认',
    click: never, clickAlert: never, activateApp: never, screenshot: never,
    ...overrides,
  } as unknown as AppiumSession;
  const options = {
    signal: new AbortController().signal,
    emit: (event: JobEvent) => events.push(event),
    markPending: () => assert.fail('a handoff is never an unconfirmed device action'),
    includeScreenshot: true,
    captureAndroidHierarchy: never,
    assessVisual: never,
    beginHandoff: (id: string) => starts.push(id),
    exchangeHandoff: exchange,
  };
  return { options, calls, events, starts, run: (extra = {}) => executeJob(session, job(), { ...options, ...extra }) };
}

test('a full fresh postcondition can complete before opening a notification', async () => {
  const modes: string[] = [];
  const steps = fixture(async (id, mode) => {
    assert.equal(id, handoff.id);
    modes.push(mode);
    return response('completed');
  }, { visible: true });
  assert.equal((await steps.run())?.verdict, 'passed');
  assert.deepEqual(modes, ['observe']);
  assert.deepEqual(steps.starts, [handoff.id]);
  assert.deepEqual(steps.events.map(({ kind }) => kind), ['started', 'step']);
});

test('fresh observation wins over a remote blocked reply', async () => {
  const state = { visible: false };
  const modes: string[] = [];
  const steps = fixture(async (_id, mode) => {
    modes.push(mode);
    if (mode === 'open') {
      state.visible = true;
      return { ...response('waiting'), reply: { decision: 'blocked', source: 'feishu' } };
    }
    assert.equal(mode, 'observe');
    return response('completed');
  }, state);
  assert.equal((await steps.run())?.verdict, 'passed');
  assert.deepEqual(modes, ['open', 'observe']);
  assert.equal(steps.events.filter(({ kind }) => kind === 'step').length, 1);
});

test('an earlier completed cloud handoff never substitutes for current exact text and foreground', async () => {
  const modes: string[] = [];
  const steps = fixture(async (_id, mode) => {
    modes.push(mode);
    return response('completed', 0);
  }, { visible: true, text: '已确认。' });
  const result = await steps.run({ resume: { completedSteps: 0, sequence: 4 } });
  assert.equal(result?.verdict, 'blocked');
  assert.deepEqual(modes, ['open', 'expire']);
  assert(steps.calls.length >= 2, 'fresh checks are made before the open and before finalizing');
  assert.equal(steps.events.some(({ kind }) => kind === 'step'), false);
});

test('foreign foreground, system alert, or foreground changing during a matching lookup blocks proof', async () => {
  for (const state of [{ app: 'com.android.chrome' }, { alert: true }, {}]) {
    const modes: string[] = [];
    let checks = 0;
    const steps = fixture(async (_id, mode) => {
      modes.push(mode);
      return response(mode === 'expire' ? 'expired' : 'waiting', 0);
    }, { ...state, visible: true }, {
      foregroundApp: async () => state.app || (++checks % 2 === 1 ? appId : 'com.android.chrome'),
    });
    assert.equal((await steps.run())?.verdict, 'blocked');
    assert.deepEqual(modes, ['open', 'expire']);
  }
});

test('a lost Appium session keeps the unfinished handoff at its durable checkpoint', async () => {
  const modes: string[] = [];
  const steps = fixture(async (_id, mode) => {
    modes.push(mode);
    return response('waiting');
  }, {}, { findUnique: async () => { throw new AppiumCommandError('invalid session id', 'session timed out'); } });
  let reconnect = 0;
  assert.equal(await steps.run({
    resume: { completedSteps: 0, sequence: 1 },
    onSessionLost: () => { reconnect++; },
  }), undefined);
  assert.deepEqual(modes, []);
  assert.equal(reconnect, 1);
  assert.deepEqual(steps.starts, [handoff.id]);
  assert.deepEqual(steps.events, []);
});
