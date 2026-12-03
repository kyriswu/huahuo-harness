import type { JobEvent, Platform, RunnerDiagnostic } from '../shared/protocol.js';
import { xctest74Help } from './mac-setup-guide.js';
import type { RunSummary } from './store.js';

export const helperOccupiedDetail = '无法确认这台手机的安卓测试助手是否空闲。';
export const xctest74Message = /(?:xctest|webdriveragent|\bwda\b|test runner)[^。\n]{0,160}?(?:退出(?:码)?|返回(?:码)?|exit(?:ed)?(?:\s+with)?(?:\s+code)?|code)\s*[:：=]?\s*74(?!\d)/i;

export const failureGuidance = {
  'helper-occupied': {
    title: helperOccupiedDetail,
    next: '请等这台手机上的其他自动化任务结束，再重新检查设备。若确认空闲后仍受阻，请重启手机、解锁并重新连接后再检查。',
  },
  'device-disconnected': {
    title: '手机与 Mac 的连接中断。',
    next: {
      android: '请用数据线重新连接 Mac 并开启 USB 调试。也可让手机和 Mac 连同一 Wi-Fi，再打开手机的无线调试。',
      ios: '请用数据线重新连接 iPhone 和 Mac。使用无线连接时，请让两台设备连上同一 Wi-Fi。',
    },
  },
  'xctest-exit-74': {
    title: 'iPhone 测试连接未建立（XCTest 74）。',
    next: xctest74Help.setting + ' 打开待测 App 后，在后台重试测试连接。',
  },
  'wda-startup-timeout': {
    title: 'iPhone 测试连接启动超时。',
    next: '请解锁 iPhone 并打开待测 App，再重试测试连接。',
  },
} as const;

type FailureCode = keyof typeof failureGuidance;
export type DiagnosticRecord = { sequence: number; diagnostic: RunnerDiagnostic };
type Diagnosis = { code: FailureCode; title: string; next: string; stepId?: string };
type ExecutionDiagnosis = { advice?: Diagnosis; analysisEvidence?: DiagnosticRecord[] };

export function knownBlockingFailure(platform: Platform, message: string, diagnostic?: RunnerDiagnostic): FailureCode | undefined {
  if (diagnostic?.code === 'device-disconnected') return 'device-disconnected';
  if (platform === 'android' && (diagnostic?.code === 'helper-occupied' || message.startsWith(helperOccupiedDetail))) return 'helper-occupied';
  if (platform !== 'ios') return;
  if (diagnostic?.code === 'xctest-exit-74' || xctest74Message.test(message)) return 'xctest-exit-74';
  // Older Runners pair a generic session error with this exact WDA deadline.
  if (diagnostic?.code === 'session-open-failed' && (diagnostic.stage === 'open' || diagnostic.stage === 'reopen') &&
      message.startsWith('等待 WDA 在当前连接上就绪已超时（') && message.endsWith('）：context deadline exceeded')) return 'wda-startup-timeout';
}

function unfinishedStepDiagnostics(events: readonly JobEvent[], stepId?: string): DiagnosticRecord[] {
  const records: DiagnosticRecord[] = [];
  for (let i = events.length - 1; i >= 0 && records.length < 4; i--) {
    const event = events[i]!;
    if (event.kind === 'started' || (event.kind === 'step' && event.completionSource !== 'branch-not-taken')) break;
    if (event.diagnostic && event.diagnostic.stage !== 'close' && (!stepId || !event.stepId || event.stepId === stepId)) {
      records.push({ sequence: event.sequence, diagnostic: event.diagnostic });
    }
  }
  return records.reverse();
}

function hasXctestAndConnectionClues(diagnostic: RunnerDiagnostic): boolean {
  const signals = diagnostic.signals ?? [];
  const timeline = diagnostic.timeline ?? [];
  const observed = new Set<string>([...signals, ...timeline.map(moment => moment.signal)]);
  if (!['runner-started', 'testmanager-connected', 'proxy-handled', 'channel-refused', 'ide-disconnected'].some(signal =>
    observed.has(signal))) return false;
  if (observed.has('coredevice-tunnel-down-after-exit') || observed.has('host-transport-error')) return true;
  const launch = timeline.find(({ signal }) => signal.startsWith('xctest-launch'));
  return !!launch && timeline.some(({ signal, at }) => at >= launch.at - 30_000 &&
    (signal === 'device-offline' || signal === 'device-tunnel-changed' || signal === 'mac-network-change'));
}

export function diagnoseExecution(run: RunSummary | null, events: readonly JobEvent[] = [],
  lastConnection?: 'connected' | 'disconnected'): ExecutionDiagnosis {
  if (!run) return {};
  const { result, status, job } = run;
  const interrupted = status === 'interrupted' && !result;
  if (!interrupted && (run.reviewPending || result?.verdict !== 'blocked' || result.preparationIssue)) return {};
  const stepId = result?.stepId ?? job.steps[run.completedSteps ?? 0]?.id;
  const records = unfinishedStepDiagnostics(events, result ? result.stepId : stepId);
  const last = records.at(-1)?.diagnostic;
  const disconnected = lastConnection === 'disconnected' || (lastConnection === undefined && last?.code === 'device-disconnected');
  const code = result ? knownBlockingFailure(job.platform, result.message, last) : disconnected ? 'device-disconnected' : undefined;
  const guidance = code && failureGuidance[code];
  const advice = code && guidance ? { code, title: guidance.title, stepId,
    next: typeof guidance.next === 'string' ? guidance.next : guidance.next[job.platform] } : undefined;

  // One launch can carry independent XCTest and transport observations. Ordinary
  // repeated warnings or a VPN that simply happens to be enabled are not a second source.
  const correlateXctest = code === 'xctest-exit-74' && last?.code === code && hasXctestAndConnectionClues(last);
  const correlateAndroid = !code && job.platform === 'android' && records.some(({ diagnostic }) => diagnostic.component === 'uiautomator2')
    && records.some(({ diagnostic }) => diagnostic.component === 'adb');
  return { advice, ...(!interrupted && (correlateXctest || correlateAndroid) ? { analysisEvidence: records } : {}) };
}
