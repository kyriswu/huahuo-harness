import { iosConnectionCheckMode } from '../shared/protocol.js';
import type { RunSummary } from './store.js';

export type ExecutionSample = Pick<RunSummary, 'status' | 'deviceId' | 'claimedAt' | 'caseStartedAt' | 'updatedAt'
  | 'humanRequests' | 'humanWaitMs' | 'reviewPending' | 'interruptionReason'> & {
  job: Pick<RunSummary['job'], 'caseId' | 'runId' | 'platform' | 'buildCheckOnly' | 'versionConfig'>;
  result?: Pick<NonNullable<RunSummary['result']>, 'verdict'>;
};

function emptyResults() {
  return { passed: 0, failed: 0, inconclusive: 0, blocked: 0, needsReview: 0, interrupted: 0 };
}

type DeviceResults = ReturnType<typeof emptyResults> & {
  deviceId: string;
  platform: RunSummary['job']['platform'];
  attempts: number;
  latestFailure?: { runId: string; endedAt: number };
};

export function recordedHumanWaitMs(run: ExecutionSample): number | undefined {
  if (run.humanWaitMs === null) return;
  return run.humanWaitMs ?? (run.humanRequests ? undefined : 0);
}

export function executionDurationMs(run: ExecutionSample): number | undefined {
  // Lease expiry and late result uploads cannot establish when the device stopped.
  if (run.status !== 'completed' || run.interruptionReason === 'lease-expired' || run.claimedAt == null) return;
  const build = run.job.versionConfig;
  const manualInstall = !run.job.buildCheckOnly && (build?.installMode === 'ios_testflight' || build?.delivery === 'phone');
  const start = run.caseStartedAt ?? (manualInstall ? undefined : run.claimedAt);
  if (start === undefined) return;
  const elapsed = run.updatedAt - start;
  const wait = recordedHumanWaitMs(run);
  if (wait !== undefined && wait >= 0 && elapsed >= wait) return elapsed - wait;
}

// Also embedded in the admin page's inline script.
export function formatExecutionDuration(ms: number): string {
  if (ms === 0) return '0 秒';
  if (ms < 1000) return ms + ' 毫秒';
  if (ms < 60_000) return Math.round(ms / 100) / 10 + ' 秒';
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return minutes + ' 分 ' + Math.floor(ms / 1000) % 60 + ' 秒';
  return Math.floor(minutes / 60) + ' 小时 ' + minutes % 60 + ' 分';
}

type Peak = { runId: string; caseId: string; value: number; ties: number };

function includePeak(peak: Peak | null, run: ExecutionSample, value: number): Peak {
  if (!peak || value > peak.value) return { runId: run.job.runId, caseId: run.job.caseId, value, ties: 1 };
  if (value === peak.value) peak.ties++;
  return peak;
}

export function summarizeExecutions(runs: Iterable<ExecutionSample>) {
  const totals = { ...emptyResults(), executionMs: 0, timedRuns: 0, humanRequests: 0, humanWaitMs: 0 };
  let longestRun: Peak | null = null;
  let mostHumanRequests: Peak | null = null;
  const devices = new Map<string, DeviceResults>();
  for (const run of runs) {
    // A requested device on a queued job has not participated in an execution.
    if (!run.deviceId || run.status === 'queued' || iosConnectionCheckMode(run.job.runId, run.job.caseId)) continue;
    let device = devices.get(run.deviceId);
    if (!device) {
      device = { deviceId: run.deviceId, platform: run.job.platform, attempts: 0, ...emptyResults() };
      devices.set(run.deviceId, device);
    }
    device.attempts++;
    if (run.humanRequests) {
      totals.humanRequests += run.humanRequests;
      mostHumanRequests = includePeak(mostHumanRequests, run, run.humanRequests);
    }
    if (run.status === 'running') continue;
    const verdict = run.status === 'interrupted' ? 'interrupted' : run.result?.verdict;
    if (verdict) {
      const key = verdict === 'needs-review' ? (run.reviewPending ? 'needsReview' : 'inconclusive') : verdict;
      if (verdict === 'failed' && (!device.latestFailure || run.updatedAt > device.latestFailure.endedAt)) {
        device.latestFailure = { runId: run.job.runId, endedAt: run.updatedAt };
      }
      device[key]++;
      totals[key]++;
    }
    const duration = executionDurationMs(run);
    if (duration !== undefined) {
      totals.timedRuns++;
      totals.executionMs += duration;
      totals.humanWaitMs += run.humanWaitMs ?? 0;
      longestRun = includePeak(longestRun, run, duration);
    }
  }
  const averageMs = totals.timedRuns ? Math.round(totals.executionMs / totals.timedRuns) : null;
  return { totals: { ...totals, averageMs, longestRun, mostHumanRequests }, devices: [...devices.values()] };
}
