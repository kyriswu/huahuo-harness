import { challengeMessage } from '../shared/business-alert.js';
import { setTimeout as delay } from 'node:timers/promises';
import { jobResultSchema, type HandoffMode, type HandoffState, type Job, type JobEvent, type JobResult, type JobStep, type Locator, type VisualAssessment } from '../shared/protocol.js';
import { AppiumCommandError, isAppiumSessionLost, type AppiumSession } from './appium.js';
import { matchAndroidStep, readAndroidHierarchy } from './android-hierarchy.js';

const POLL_INTERVAL_MS = 200;
const HANDOFF_POLL_INTERVAL_MS = 2_000;
const VISION_REQUEST_TIMEOUT_MS = 12_000;
const nativePromptApps = new Set([
  'com.android.permissioncontroller', 'com.google.android.permissioncontroller',
  'com.android.packageinstaller', 'com.google.android.packageinstaller', 'com.apple.springboard',
]);
const safeDismissLabels = new Set(['关闭', '取消', '稍后', '稍后再说', '以后再说', 'not now', 'close', 'dismiss', 'cancel']);

type Alert = { kind?: 'permission' | 'passive'; text: string; buttons: string[] };
export interface VisualRecoveryInput {
  stepId: string;
  kind: 'unexpected-alert' | 'missing-target';
  screenshot: string;
  alertText?: string;
  buttons?: string[];
}

export type HandoffExchange = (
  stepId: string,
  mode: HandoffMode,
  signal: AbortSignal,
) => Promise<Pick<HandoffState, 'requestId' | 'state' | 'expiresAt' | 'reply'> & { serverTime: number }>;

interface ExecutionOptions {
  signal: AbortSignal;
  guard?: () => void;
  onCommandError?: (error: unknown) => void;
  // Request a new session at a durable checkpoint. Return false to decline the retry.
  onSessionLost?: (error: AppiumCommandError) => boolean | void;
  // Persist each successful step, its new checkpoint and pending-action clearance together.
  emit: (event: JobEvent) => void;
  markPending: (stepId: string) => void;
  initialSequence?: number;
  resume?: { completedSteps: number; sequence: number };
  includeScreenshot: boolean;
  captureAndroidHierarchy?: () => Promise<string>;
  assessVisual?: (input: VisualRecoveryInput, signal: AbortSignal) => Promise<VisualAssessment>;
  beginHandoff?: (stepId: string) => void;
  exchangeHandoff?: HandoffExchange;
}

interface StepExecution {
  step: JobStep;
  deadline: number;
  attemptsRemaining: number;
  waitedForBanner: boolean;
  reactivated: boolean;
  visualAssessed: boolean;
  allowRecovery: boolean;
}

class ExecutionIssue extends Error {
  constructor(readonly verdict: 'failed' | 'blocked', message: string) {
    super(message);
  }
}

class AndroidLookupTimeout extends Error {}

function commandTimedOut(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || /timeout|timed out/i.test(error.message));
}

export function executeJob(session: AppiumSession, job: Job, options: ExecutionOptions & { onSessionLost?: never }): Promise<JobResult>;
export function executeJob(session: AppiumSession, job: Job, options: ExecutionOptions): Promise<JobResult | undefined>;
export async function executeJob(
  session: AppiumSession,
  job: Job,
  options: ExecutionOptions,
): Promise<JobResult | undefined> {
  let sequence = options.resume?.sequence ?? options.initialSequence ?? 0;
  let stepId: string | undefined;
  let pendingStep: string | null = null;
  let alertPending = false;
  let appObservedRunning = false;
  const captureHierarchy = job.platform === 'android' && job.steps.every(({ action }) => action !== 'tap' && action !== 'handoff')
    ? options.captureAndroidHierarchy : undefined;

  function emit(kind: JobEvent['kind'], message: string): void {
    options.emit({ sequence: ++sequence, kind, message, ...(stepId ? { stepId } : {}) });
    if (kind === 'step') {
      pendingStep = null;
      alertPending = false;
    }
  }

  function recordPending(id: string): void {
    if (pendingStep === id) return;
    options.markPending(id);
    pendingStep = id;
  }

  async function clickRecoveryAlert(state: StepExecution, label: string, alert: Alert) {
    options.signal.throwIfAborted();
    if (pendingStep === null) {
      recordPending(state.step.id);
      alertPending = true;
    }
    await command(() => session.clickAlert(label, alert.text, Boolean(job.businessContext)));
  }

  async function command<T>(perform: () => Promise<T>): Promise<T> {
    options.guard?.();
    options.signal.throwIfAborted();
    try {
      const value = await perform();
      options.guard?.();
      options.signal.throwIfAborted();
      return value;
    } catch (error) {
      if (!options.onSessionLost || !isAppiumSessionLost(error)) options.onCommandError?.(error);
      throw error;
    }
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
    const current = await command(() => session.alert(Boolean(job.businessContext)));
    return current?.text === alert.text && current.buttons.length > 0;
  }

  async function assessVision(state: StepExecution, kind: VisualRecoveryInput['kind'], alert?: Alert) {
    const assess = options.assessVisual;
    if (!state.allowRecovery || !assess || state.visualAssessed || state.attemptsRemaining === 0) return undefined;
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
    } catch (error) {
      options.signal.throwIfAborted();
      if (isAppiumSessionLost(error)) throw error;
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
    const assessment = alert.kind === 'passive' ? undefined : await assessVision(state, 'unexpected-alert', alert);
    const current = await command(() => session.alert(Boolean(job.businessContext)));
    if (!current) return allowVisualCheck(state, '弹窗已消失，重新检查当前步骤。') !== undefined;
    if (current.text !== alert.text || challengeMessage(current.text, current.buttons, current.kind)) return false;
    if (!assessment || assessment.decision === 'wait') {
      const deadline = allowVisualCheck(state, '短暂等待弹窗消失后重新检查。');
      if (deadline === undefined) return false;
      while (true) {
        const remaining = deadline - performance.now();
        if (remaining <= 0) return false;
        await sleep(state, Math.min(remaining, POLL_INTERVAL_MS));
        const observed = await command(() => session.alert(Boolean(job.businessContext)));
        if (!observed) return true;
        if (observed.text !== alert.text) return false;
      }
    }
    const label = assessment.buttonLabel;
    if (assessment.decision !== 'dismiss' || pendingStep !== null || !label
      || !safeDismissLabels.has(label.toLowerCase()) || alert.buttons.filter((button) => button === label).length !== 1
      || current.buttons.filter((button) => button === label).length !== 1 || !await hasVisualScope(current)) return false;
    if (!allowVisualCheck(state, `关闭临时弹窗（${label}），重新核对目标。`)) return false;
    await clickRecoveryAlert(state, label, alert);
    return true;
  }

  async function ensureForeground(state: StepExecution, readLocator?: Locator, expected?: string): Promise<string | undefined> {
    while (true) {
      const alert = await command(() => session.alert(Boolean(job.businessContext)));
      if (alert) {
        const challenge = challengeMessage(alert.text, alert.buttons, alert.kind);
        const labels = [...alert.text.split('\n'), ...alert.buttons].map(label => label.trim());
        // Only accept the original locator on the current alert, and recheck
        // ownership/visibility after reading it. A background control is not proof.
        if (readLocator && await command(() => session.foregroundApp()) === job.appId
          && await command(() => session.appState()) === 4) {
          try {
            const field = await command(() => session.find(readLocator));
            if (field && await command(() => session.displayed(field))) {
              const value = await command(() => session.text(field));
              if (value && (expected === undefined || value === expected) && labels.includes(value.trim())) {
                const current = await command(() => session.alert(Boolean(job.businessContext)));
                if (current?.text === alert.text && (current.text.split('\n').includes(value.trim()) || current.buttons.includes(value.trim()))
                  && await command(() => session.foregroundApp()) === job.appId) return field;
              }
            }
          } catch (error) {
            options.signal.throwIfAborted();
            if (isAppiumSessionLost(error)) throw error;
          }
        }
        if (challenge) {
          const current = await command(() => session.alert(Boolean(job.businessContext)));
          if (!current || current.text !== alert.text || current.kind !== alert.kind ||
              current.buttons.length !== alert.buttons.length || current.buttons.some((button, i) => button !== alert.buttons[i])) {
            if (performance.now() >= state.deadline) throw new ExecutionIssue('blocked', '弹窗正在变化，当前步骤尚未核实。');
            continue;
          }
          throw new ExecutionIssue('blocked', challenge);
        }
        if (!state.allowRecovery) throw new ExecutionIssue('blocked', 'A device alert prevents verifying the checkpoint after reconnecting.');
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
        await clickRecoveryAlert(state, button, alert);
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
      if (!state.allowRecovery) throw new ExecutionIssue('blocked', 'The target app could not be verified in the foreground after reconnecting.');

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
    try {
      const readOnly = state.step.action !== 'tap' || locator === state.step.after;
      const dialogElement = await ensureForeground(state, readOnly ? locator : undefined, expectedText);
      if (dialogElement) return { element: dialogElement, matches: true };
      const element = await command(() => session.find(locator));
      if (!element || !await command(() => session.displayed(element))) {
        return { element: null, matches: false };
      }
      const matches = expectedText === undefined || await command(() => session.text(element)) === expectedText;
      return { element, matches };
    } catch (error) {
      if (isAppiumSessionLost(error)) throw error;
      if (error instanceof AppiumCommandError && ['stale element reference', 'unexpected alert open'].includes(error.code)) {
        return { element: null, matches: false };
      }
      if (captureHierarchy && state.attemptsRemaining > 0 && !options.signal.aborted && commandTimedOut(error)) {
        throw new AndroidLookupTimeout();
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

  async function handoffVisible(step: Extract<JobStep, { action: 'handoff' }>): Promise<boolean> {
    const validForeground = async () => await command(() => session.foregroundApp()) === job.appId
      && await command(() => session.appState()) === 4 && !await command(() => session.alert(Boolean(job.businessContext)));
    try {
      if (!await validForeground()) return false;
      const element = await command(() => session.findUnique(step.target));
      if (!element || !await command(() => session.displayed(element))) return false;
      if (step.expectedText !== undefined && await command(() => session.text(element)) !== step.expectedText) return false;
      return await validForeground();
    } catch (error) {
      options.signal.throwIfAborted();
      if (isAppiumSessionLost(error)) throw error;
      if (commandTimedOut(error) || (error instanceof AppiumCommandError
        && ['stale element reference', 'no such element', 'unexpected alert open'].includes(error.code))) return false;
      throw error;
    }
  }

  async function waitForHandoff(step: Extract<JobStep, { action: 'handoff' }>) {
    const exchange = options.exchangeHandoff;
    if (!exchange) throw new ExecutionIssue('blocked', '当前执行器无法提交人工接手请求。');
    options.beginHandoff?.(step.id);

    const closeOnObservation = async () => {
      const observed = await command(() => exchange(step.id, 'observe', options.signal));
      if (observed.state !== 'completed') throw new ExecutionIssue('blocked', '人工接手请求已结束，无法在当前任务中确认结果。');
    };

    while (true) {
      if (await handoffVisible(step)) return closeOnObservation();
      const checkedAt = performance.now();
      const status = await command(() => exchange(step.id, 'open', options.signal));
      const deadline = checkedAt + Math.max(0, status.expiresAt - status.serverTime);
      const final = status.state === 'blocked' || status.state === 'expired'
        || status.reply?.decision === 'blocked' || performance.now() >= deadline;
      if ((final || status.reply || status.state === 'completed') && await handoffVisible(step)) {
        return closeOnObservation();
      }
      if (final) {
        const last = await command(() => exchange(step.id, 'expire', options.signal));
        if (last.state === 'blocked') throw new ExecutionIssue('blocked', '人工接手回复为受阻，目标应用也未显示预期结果。');
        if (last.state !== 'waiting') throw new ExecutionIssue('blocked', '人工接手等待结束，未在目标应用核实预期结果。');
      }
      await delay(Math.max(POLL_INTERVAL_MS, Math.min(HANDOFF_POLL_INTERVAL_MS, deadline - performance.now())),
        undefined, { signal: options.signal });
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
      // Fresh scope immediately before writing intent: an operator or system
      // dialog can have interrupted the app while we checked the postcondition.
      await ensureForeground(state);
      if (attemptsRemaining !== state.attemptsRemaining || waitedForBanner !== state.waitedForBanner) continue;
      if (performance.now() >= state.deadline) throw missingTarget(state, 'The tap deadline expired during device verification.');
      options.signal.throwIfAborted();
      if (!step.repeatSafe) {
        recordPending(step.id);
        alertPending = false;
      }
      try {
        await command(() => session.click(element));
      } catch (error) {
        options.signal.throwIfAborted();
        if (isAppiumSessionLost(error)) throw error;
        // An already visible result cannot settle a potentially lost click response.
        const confirmation: Locator | undefined = !resultAlreadyVisible ? step.after : undefined;
        if (!step.repeatSafe) {
          if (confirmation && await waitForTarget(state, confirmation)) {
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
      if (!step.after) await ensureForeground(state);
      return;
    }
  }

  async function verifyWithAndroidHierarchy(capture: () => Promise<string>): Promise<JobResult> {
    const remaining = job.steps.slice(job.steps.findIndex(({ id }) => id === stepId));
    emit('recovery', 'Appium 查询超时，正在读取 Android 系统控件树。');
    try {
      const hierarchy = readAndroidHierarchy(await command(capture));
      if (!hierarchy) throw new Error('Invalid Android hierarchy');
      for (const step of remaining) {
        options.signal.throwIfAborted();
        stepId = step.id;
        if (matchAndroidStep(hierarchy, job.appId, step) !== true) {
          const message = 'Android 系统控件树无法唯一核对此步骤。';
          emit('warning', message);
          return { verdict: 'blocked', stepId, message };
        }
        emit('step', '已通过 Android 系统控件树核对此步骤。');
      }
      return {
        verdict: 'passed',
        message: 'Appium 查询超时后，已用 Android 系统控件树核对剩余 ' + remaining.length + ' 步。',
      };
    } catch {
      const message = options.signal.aborted
        ? '系统控件树核验中止，设备租约失效或执行已取消。'
        : 'Appium 查询超时，读取当前应用的 Android 系统控件树失败。';
      emit('warning', message);
      return { verdict: 'blocked', message, stepId };
    }
  }

  try {
    options.signal.throwIfAborted();
    if (!options.resume || options.resume.sequence === 0) emit('started', 'Started executing the case.');
    const remaining = job.steps.slice(options.resume?.completedSteps ?? 0);
    for (const [index, step] of remaining.entries()) {
      options.signal.throwIfAborted();
      stepId = step.id;
      if (step.action === 'typeText') return { verdict: 'blocked', message: '输入文字需要支持此步骤的 Go Runner。', stepId };
      if (step.action === 'handoff') {
        await waitForHandoff(step);
        options.signal.throwIfAborted();
        emit('step', '已在目标应用核实人工接手的预期结果。');
        continue;
      }
      const state: StepExecution = {
        step,
        deadline: performance.now() + step.timeoutMs,
        attemptsRemaining: job.recovery.maxAttempts,
        waitedForBanner: false,
        reactivated: false,
        visualAssessed: false,
        allowRecovery: !options.resume || index > 0,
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
    const sessionLost = isAppiumSessionLost(error);
    if (sessionLost && pendingStep === null && !options.signal.aborted
      && options.onSessionLost && options.onSessionLost(error) !== false) return undefined;
    if (error instanceof AndroidLookupTimeout && captureHierarchy && !options.signal.aborted && pendingStep === null) {
      return verifyWithAndroidHierarchy(captureHierarchy);
    }
    const detail = error instanceof ExecutionIssue
      ? error.message
      : options.signal.aborted
        ? 'Execution was cancelled or the device lease was lost.'
        : sessionLost ? 'The Appium session is no longer active.'
          : commandTimedOut(error) ? '设备命令超时，无法核对当前步骤。'
            : 'A device command or local execution operation failed.';
    const result: JobResult = pendingStep !== null
      ? { verdict: 'needs-review', stepId: pendingStep, message: `The result of ${alertPending ? 'a recovery alert action' : 'a non-repeat-safe tap'} is unconfirmed. ${detail}` }
      : {
        verdict: error instanceof ExecutionIssue ? error.verdict : 'blocked',
        message: detail,
        ...(stepId ? { stepId } : {}),
      };
    if (options.includeScreenshot && !options.signal.aborted && !sessionLost && job.steps.find(({ id }) => id === stepId)?.action !== 'handoff') {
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
