import { setTimeout as delay } from 'node:timers/promises';
import { jobResultSchema, type Job, type JobEvent, type JobResult, type JobStep, type Locator } from '../shared/protocol.js';
import { AppiumCommandError, type AppiumSession } from './appium.js';

const POLL_INTERVAL_MS = 200;

interface ExecutionOptions {
  signal: AbortSignal;
  emit: (event: JobEvent) => void;
  markPending: (stepId: string | null) => void;
  includeScreenshot: boolean;
}

interface StepExecution {
  step: JobStep;
  deadline: number;
  attemptsRemaining: number;
  waitedForBanner: boolean;
  reactivated: boolean;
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

  async function ensureForeground(state: StepExecution): Promise<void> {
    while (true) {
      const alert = await command(() => session.alert());
      if (alert) {
        const buttons = new Set(job.recovery.alerts
          .filter((rule) => rule.stepId === state.step.id && alert.text.includes(rule.textIncludes))
          .map((rule) => rule.buttonLabel));
        const [button] = buttons;
        if (buttons.size !== 1 || !button || !alert.buttons.includes(button)) {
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
    while (performance.now() < state.deadline) {
      const { element, matches } = await observe(state, locator, expectedText);
      if (matches) return element;
      if (element) await sleep(state, POLL_INTERVAL_MS);
      else await waitBeforeRelocating(state);
    }
    return null;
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
