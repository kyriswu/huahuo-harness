import { setTimeout as delay } from 'node:timers/promises';
import { jobResultSchema, type Job, type JobEvent, type JobResult, type JobStep, type Locator, type VisualAssessment } from '../shared/protocol.js';
import { AppiumCommandError, type AppiumSession } from './appium.js';

const POLL_INTERVAL_MS = 200;
const VISION_REQUEST_TIMEOUT_MS = 12_000;
const nativePromptApps = new Set([
  'com.android.permissioncontroller', 'com.google.android.permissioncontroller',
  'com.android.packageinstaller', 'com.google.android.packageinstaller', 'com.apple.springboard',
]);
const safeDismissLabels = new Set(['关闭', '取消', '稍后', '稍后再说', '以后再说', 'not now', 'close', 'dismiss', 'cancel']);

type Alert = { text: string; buttons: string[] };
export interface VisualRecoveryInput {
  stepId: string;
  kind: 'unexpected-alert' | 'missing-target';
  screenshot: string;
  alertText?: string;
  buttons?: string[];
}

interface ExecutionOptions {
  signal: AbortSignal;
  emit: (event: JobEvent) => void;
  markPending: (stepId: string | null) => void;
  includeScreenshot: boolean;
  assessVisual?: (input: VisualRecoveryInput, signal: AbortSignal) => Promise<VisualAssessment>;
}

interface StepExecution {
  step: JobStep;
  deadline: number;
  attemptsRemaining: number;
  waitedForBanner: boolean;
  reactivated: boolean;
  visualAssessed: boolean;
}

class ExecutionIssue extends Error {
  constructor(readonly verdict: 'failed' | 'blocked', message: string) {
    super(message);
  }
}

export async function executeJob(
  session: AppiumSession,
  job: Job,
  options: ExecutionOptions,
): Promise<JobResult> {
  let sequence = 0;
  let stepId: string | undefined;
  let pendingStep: string | null = null;
  let appObservedRunning = false;

  function emit(kind: JobEvent['kind'], message: string): void {
    options.emit({ sequence: ++sequence, kind, message, ...(stepId ? { stepId } : {}) });
  }

  function recordPending(id: string | null): void {
    options.markPending(id);
    pendingStep = id;
  }

  async function command<T>(perform: () => Promise<T>): Promise<T> {
    options.signal.throwIfAborted();
    const value = await perform();
    options.signal.throwIfAborted();
    return value;
  }

  async function sleep(state: StepExecution, duration: number): Promise<void> {
    const remaining = Math.min(duration, state.deadline - performance.now());
    if (remaining > 0) await delay(remaining, undefined, { signal: options.signal });
  }

  async function waitBeforeRelocating(state: StepExecution): Promise<void> {
    if (!state.waitedForBanner && job.recovery.bannerWaitMs > 0) {
      state.waitedForBanner = true;
      await sleep(state, job.recovery.bannerWaitMs);
      return;
    }
    await sleep(state, POLL_INTERVAL_MS);
  }

  function useRecoveryAttempt(state: StepExecution, message: string): boolean {
    if (state.attemptsRemaining === 0 || performance.now() >= state.deadline) return false;
    state.attemptsRemaining -= 1;
    emit('recovery', message);
    return true;
  }

  async function hasVisualScope(alert?: Alert): Promise<boolean> {
    const foreground = await command(() => session.foregroundApp());
    if (foreground === job.appId) return true;
    if (!alert?.text || !alert.buttons.length || !foreground || !nativePromptApps.has(foreground)) return false;
    if (await command(() => session.appState()) !== 4) return false;
    const current = await command(() => session.alert());
    return current?.text === alert.text && current.buttons.length > 0;
  }

  async function assessVision(state: StepExecution, kind: VisualRecoveryInput['kind'], alert?: Alert) {
    const assess = options.assessVisual;
    if (!assess || state.visualAssessed || state.attemptsRemaining === 0) return undefined;
    state.visualAssessed = true;
    try {
      if (!await hasVisualScope(alert)) return undefined;
      const evidence = jobResultSchema.shape.screenshot.safeParse(await command(() => session.screenshot()));
      const screenshot = evidence.success ? evidence.data : undefined;
      if (!screenshot) {
        emit('warning', '本次截图不可用于视觉判断，保留原检查。');
        return undefined;
      }
      if (!await hasVisualScope(alert)) return undefined;
      const signal = AbortSignal.any([options.signal, AbortSignal.timeout(VISION_REQUEST_TIMEOUT_MS)]);
      emit('recovery', kind === 'unexpected-alert' ? '遇到未配置的弹窗，正在请求视觉判断。' : '当前页面没有找到目标，正在请求视觉判断。');
      const assessment = await command(() => assess({
        stepId: state.step.id,
        kind,
        screenshot,
        ...(alert ? { alertText: alert.text.slice(0, 1_000), buttons: alert.buttons.filter((label) => label.length <= 120).slice(0, 12) } : {}),
      }, signal));
      const reason = assessment.reason.replace(/\s+/g, ' ').trim().slice(0, 400);
      if (reason) emit(assessment.decision === 'report' ? 'warning' : 'recovery', `视觉判断：${reason}`);
      return assessment;
    } catch {
      options.signal.throwIfAborted();
      emit('warning', '视觉判断暂不可用，保留原检查。');
      return undefined;
    }
  }

  function allowVisualCheck(state: StepExecution, message: string): number | undefined {
    const deadline = performance.now() + Math.min(2_000, Math.max(state.step.timeoutMs, 500));
    state.deadline = Math.max(state.deadline, deadline);
    return useRecoveryAttempt(state, message) ? deadline : undefined;
  }

  async function recoverUnknownAlert(state: StepExecution, alert: Alert): Promise<boolean> {
    if (performance.now() >= state.deadline) return false;
    const assessment = await assessVision(state, 'unexpected-alert', alert);
    if (!assessment) return false;
    const current = await command(() => session.alert());
    if (!current) return allowVisualCheck(state, '弹窗已消失，重新检查当前步骤。') !== undefined;
    if (current.text !== alert.text) return false;
    if (assessment.decision === 'wait') {
      const deadline = allowVisualCheck(state, '短暂等待弹窗消失后重新检查。');
      if (deadline === undefined) return false;
      while (true) {
        const remaining = deadline - performance.now();
        if (remaining <= 0) return false;
        await sleep(state, Math.min(remaining, POLL_INTERVAL_MS));
        const observed = await command(() => session.alert());
        if (!observed) return true;
        if (observed.text !== alert.text) return false;
      }
    }
    const label = assessment.buttonLabel;
    if (assessment.decision !== 'dismiss' || pendingStep !== null || !label
      || !safeDismissLabels.has(label.toLowerCase()) || alert.buttons.filter((button) => button === label).length !== 1
      || current.buttons.filter((button) => button === label).length !== 1 || !await hasVisualScope(current)) return false;
    if (!allowVisualCheck(state, `关闭临时弹窗（${label}），重新核对目标。`)) return false;
    await command(() => session.clickAlert(label, alert.text));
    return true;
  }

  async function ensureForeground(state: StepExecution): Promise<void> {
    while (true) {
      const alert = await command(() => session.alert());
      if (alert) {
        const buttons = new Set(job.recovery.alerts
          .filter((rule) => rule.stepId === state.step.id && alert.text.includes(rule.textIncludes))
          .map((rule) => rule.buttonLabel));
        const [button] = buttons;
        if (buttons.size !== 1 || !button || !alert.buttons.includes(button)) {
          if (await recoverUnknownAlert(state, alert)) continue;
          throw new ExecutionIssue('blocked', 'An alert did not match a unique rule and exact button for this step.');
        }
        if (!useRecoveryAttempt(state, 'Handling the expected alert for this step.')) {
          throw new ExecutionIssue('blocked', 'The alert recovery budget was exhausted.');
        }
        await command(() => session.clickAlert(button, alert.text));
        continue;
      }

      const appState = await command(() => session.appState());
      if (appState < 2) {
        if (appObservedRunning) throw new ExecutionIssue('failed', 'The app unexpectedly stopped during this case.');
        throw new ExecutionIssue('blocked', 'The target app was not running when the case started.');
      }
      appObservedRunning = true;
      const foreground = await command(() => session.foregroundApp());
      if (appState === 4 && foreground === job.appId) return;

      if (!state.waitedForBanner && job.recovery.bannerWaitMs > 0 && performance.now() < state.deadline) {
        await waitBeforeRelocating(state);
        continue;
      }
      if (!job.recovery.reactivate || !useRecoveryAttempt(state, 'Bringing the target app back to the foreground.')) {
        throw new ExecutionIssue('blocked', 'The expected app could not be verified in the foreground.');
      }
      await command(() => session.activateApp());
      state.reactivated = true;
    }
  }

  async function observe(
    state: StepExecution,
    locator: Locator,
    expectedText?: string,
  ): Promise<{ element: string | null; matches: boolean }> {
    await ensureForeground(state);
    try {
      const element = await command(() => session.find(locator));
      if (!element || !await command(() => session.displayed(element))) {
        return { element: null, matches: false };
      }
      const matches = expectedText === undefined || await command(() => session.text(element)) === expectedText;
      return { element, matches };
    } catch (error) {
      if (error instanceof AppiumCommandError && ['stale element reference', 'unexpected alert open'].includes(error.code)) {
        return { element: null, matches: false };
      }
      throw error;
    }
  }

  async function waitForTarget(state: StepExecution, locator: Locator, expectedText?: string): Promise<string | null> {
    while (true) {
      let element: string | null = null;
      while (performance.now() < state.deadline) {
        const result = await observe(state, locator, expectedText);
        element = result.element;
        if (result.matches) return element;
        if (element) await sleep(state, POLL_INTERVAL_MS);
        else await waitBeforeRelocating(state);
      }
      if (element) return null;
      const assessment = await assessVision(state, 'missing-target');
      if (assessment?.decision !== 'wait' || !allowVisualCheck(state, '短暂等待页面恢复后，按原定位重新检查。')) return null;
      await sleep(state, Math.min(job.recovery.bannerWaitMs || POLL_INTERVAL_MS, 500));
    }
  }

  function missingTarget(state: StepExecution, message: string): ExecutionIssue {
    if (state.reactivated) return new ExecutionIssue('blocked', `The expected page could not be verified after reactivation. ${message}`);
    return new ExecutionIssue('failed', message);
  }

  async function tap(state: StepExecution, step: Extract<JobStep, { action: 'tap' }>): Promise<void> {
    let awaitingInterruptedResult = false;
    while (true) {
      const element = await waitForTarget(state, step.target);
      const { attemptsRemaining, waitedForBanner } = state;
      const resultAlreadyVisible: boolean = step.after && (element || awaitingInterruptedResult)
        ? (await observe(state, step.after)).matches
        : false;
      if (awaitingInterruptedResult && resultAlreadyVisible) {
        emit('recovery', 'The expected result was observed after an interrupted tap.');
        return;
      }
      if (!element || performance.now() >= state.deadline) {
        throw missingTarget(state, 'The tap target did not become available before the step deadline.');
      }
      if (!step.after) await ensureForeground(state);
      if (attemptsRemaining !== state.attemptsRemaining || waitedForBanner !== state.waitedForBanner) continue;
      if (performance.now() >= state.deadline) throw missingTarget(state, 'The tap deadline expired during device verification.');
      options.signal.throwIfAborted();
      if (!step.repeatSafe) recordPending(step.id);
      try {
        await session.click(element);
      } catch (error) {
        options.signal.throwIfAborted();
        // An already visible result cannot settle a potentially lost click response.
        const confirmation: Locator | undefined = !resultAlreadyVisible ? step.after : undefined;
        if (!step.repeatSafe) {
          if (confirmation && await waitForTarget(state, confirmation)) {
            recordPending(null);
            emit('recovery', 'The expected result was observed after an interrupted tap.');
            return;
          }
          throw error;
        }
        if (confirmation && performance.now() < state.deadline && (await observe(state, confirmation)).matches) {
          emit('recovery', 'The expected result was observed after an interrupted tap.');
          return;
        }
        if (!useRecoveryAttempt(state, 'Checking the target again before retrying a repeat-safe tap.')) throw error;
        awaitingInterruptedResult = confirmation !== undefined;
        await waitBeforeRelocating(state);
        continue;
      }

      if (step.after && !await waitForTarget(state, step.after)) {
        throw missingTarget(state, 'The expected result of the tap did not appear before the step deadline.');
      }
      if (!step.repeatSafe) recordPending(null);
      if (!step.after) await ensureForeground(state);
      return;
    }
  }

  try {
    options.signal.throwIfAborted();
    emit('started', 'Started executing the case.');
    for (const step of job.steps) {
      options.signal.throwIfAborted();
      stepId = step.id;
      const state: StepExecution = {
        step,
        deadline: performance.now() + step.timeoutMs,
        attemptsRemaining: job.recovery.maxAttempts,
        waitedForBanner: false,
        reactivated: false,
        visualAssessed: false,
      };
      if (step.action === 'tap') {
        await tap(state, step);
      } else {
        const expectedText = step.action === 'assertText' ? step.expectedText : undefined;
        if (!await waitForTarget(state, step.target, expectedText)) {
          const message = step.action === 'assertText'
            ? 'The target did not display the expected text before the step deadline.'
            : 'The expected element did not appear before the step deadline.';
          throw missingTarget(state, message);
        }
      }
      options.signal.throwIfAborted();
      emit('step', 'Step completed.');
    }
    return { verdict: 'passed', message: 'All steps completed.' };
  } catch (error) {
    const detail = error instanceof ExecutionIssue
      ? error.message
      : options.signal.aborted
        ? 'Execution was cancelled or the device lease was lost.'
        : error instanceof Error && (error.name === 'TimeoutError' || /timeout|timed out/i.test(error.message))
          ? '设备命令超时，无法核对当前步骤。'
          : 'A device command or local execution operation failed.';
    const result: JobResult = pendingStep !== null
      ? { verdict: 'needs-review', stepId: pendingStep, message: `The result of a non-repeat-safe tap is unconfirmed. ${detail}` }
      : {
        verdict: error instanceof ExecutionIssue ? error.verdict : 'blocked',
        message: detail,
        ...(stepId ? { stepId } : {}),
      };
    if (options.includeScreenshot && !options.signal.aborted) {
      try {
        const evidence = jobResultSchema.shape.screenshot.safeParse(await command(() => session.screenshot()));
        if (evidence.success && evidence.data) return { ...result, screenshot: evidence.data };
      } catch {
        // The original result remains reportable when evidence collection fails.
      }
    }
    return result;
  }
}
