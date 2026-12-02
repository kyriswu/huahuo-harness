import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { InstallConfirmationTimeout } from './preparation.js';

const exec = promisify(execFile);
const inventoryTimeoutMs = 8_000;
const openTimeoutMs = 8_000;
const pollingIntervalMs = 5_000;
const defaultInstallTimeoutMs = 600_000;
const inventoryError = '无法核对 iPhone 上的花火版本。请保持手机解锁、已配对且在 Mac 上可达，再重试任务。';
const physicalUdid = /^(?:[0-9a-f]{40}|[0-9a-f]{8}-[0-9a-f]{16})$/i;
const testFlightInvite = /^https:\/\/testflight\.apple\.com\/join\/[A-Za-z0-9]+\/?$/i;
const invalidInvite = '任务中的 TestFlight 链接无效。请使用 Apple TestFlight 的 HTTPS 邀请链接。';

class InventoryUnavailable extends Error {}

function disconnectedUsageAssertion(stdout: string): boolean {
  const connectivity = 'com.apple.coredevice.remoteServiceDiscoveryTrustedConnectivityAvailable';
  try {
    const error = record(record(JSON.parse(stdout))?.error);
    if (error?.domain !== 'com.apple.dt.CoreDeviceError' || error.code !== 4016) return false;
    const details = record(error.userInfo);
    const current = record(details?.CurrentlyAssertableStates)?.array;
    const requested = record(details?.RequestedDeviceStates)?.array;
    return Array.isArray(current) && current.length === 0 && Array.isArray(requested)
      && requested.some((state) => state === connectivity || record(state)?.string === connectivity);
  } catch {
    return false;
  }
}

function isTemporaryInventoryFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { killed, signal, stderr, stdout } = error as Error & {
    killed?: boolean;
    signal?: string;
    stderr?: string;
    stdout?: string;
  };
  const diagnostics = `${stderr ?? ''}\n${stdout ?? ''}`;
  if (/\b(?:permissions?|not permitted|not authori[sz]ed|developer mode|not paired|unpaired|untrusted|locked)\b/i.test(diagnostics)) return false;
  return (killed === true && signal === 'SIGTERM')
    || disconnectedUsageAssertion(stdout ?? '')
    || /\bdevice (?:became unavailable|(?:is|was) (?:disconnected|not connected|offline))\b/i.test(diagnostics)
    || /\btunnel (?:is|was) (?:disconnected|not connected)\b/i.test(diagnostics);
}

export interface IosTestFlightBuild {
  installMode: 'ios_testflight';
  testflightUrl: string;
  expectedVersion: string;
  expectedBuild: string;
  installTimeoutMs?: number;
}

interface TestFlightOptions {
  udid: string;
  appId: string;
  build: IosTestFlightBuild;
  signal: AbortSignal;
  guard: () => void;
  canOpenLink: boolean;
  waitDeadline?: number;
  recordWaitDeadline?: (deadline: number) => void;
  openLink?: (url: string, signal: AbortSignal) => Promise<void>;
  report?: (detail: string) => void;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : undefined;
}

function versionString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && !/\s|\p{Cc}/u.test(value);
}

function matchesExactly(pattern: RegExp, value: string): boolean {
  return pattern.exec(value)?.[0] === value;
}

export async function readInstalledIosBuild(udid: string, appId: string, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!matchesExactly(physicalUdid, udid) || !/^[A-Za-z0-9][A-Za-z0-9_.-]{1,199}$/.test(appId)) {
    throw new Error('无法核对 iPhone 上的花火版本。请确认目标真机 UDID 与应用 Bundle ID。');
  }

  let stdout: string;
  try {
    ({ stdout } = await exec('xcrun', [
      'devicectl', 'device', 'info', 'apps', '--device', udid, '--include-all-apps', '--bundle-id', appId,
      '--quiet', '--timeout', String(inventoryTimeoutMs / 1_000), '--json-output', '-',
    ], { encoding: 'utf8', signal, timeout: inventoryTimeoutMs, maxBuffer: 256 * 1024 }));
  } catch (error) {
    signal.throwIfAborted();
    if (isTemporaryInventoryFailure(error)) throw new InventoryUnavailable(inventoryError);
    throw new Error(inventoryError);
  }

  try {
    signal.throwIfAborted();
    const apps = record(record(JSON.parse(stdout))?.result)?.apps;
    if (!Array.isArray(apps)) throw new Error('Invalid CoreDevice inventory');
    const matches = apps.map(record).filter((app) => app?.bundleIdentifier === appId);
    if (apps.some((app) => typeof record(app)?.bundleIdentifier !== 'string') || matches.length > 1) {
      throw new Error('Ambiguous CoreDevice inventory');
    }
    if (!matches.length) return undefined;
    const app = matches[0];
    if (!versionString(app?.version) || !versionString(app.bundleVersion)) throw new Error('Missing app build version');
    return { version: app.version, build: app.bundleVersion };
  } catch {
    signal.throwIfAborted();
    throw new Error(inventoryError);
  }
}

export async function openIosTestFlightLink(udid: string, url: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (!matchesExactly(physicalUdid, udid)) throw new Error('无法打开 TestFlight。请确认目标 iPhone 的真机 UDID。');
  if (!matchesExactly(testFlightInvite, url)) throw new Error(invalidInvite);
  try {
    await exec('xcrun', [
      'devicectl', 'device', 'process', 'openURL', '--device', udid, url,
      '--quiet', '--timeout', String(openTimeoutMs / 1_000),
    ], { encoding: 'utf8', signal, timeout: openTimeoutMs, maxBuffer: 32_768 });
  } catch {
    signal.throwIfAborted();
    throw new Error('未能通过 Xcode 在 iPhone 上打开 TestFlight 邀请。');
  }
}

export async function ensureTestFlightBuild({
  udid, appId, build, signal, guard, canOpenLink, waitDeadline, recordWaitDeadline, openLink, report,
}: TestFlightOptions) {
  const expected = `花火 ${build.expectedVersion}（构建 ${build.expectedBuild}）`;

  async function matchesInstalledBuild(checkSignal: AbortSignal, allowTemporaryFailure = false) {
    guard();
    const installed = await readInstalledIosBuild(udid, appId, checkSignal).catch((error) => {
      checkSignal.throwIfAborted();
      if (!allowTemporaryFailure || !(error instanceof InventoryUnavailable)) throw error;
      return undefined;
    });
    guard();
    return installed?.version === build.expectedVersion && installed.build === build.expectedBuild;
  }

  if (waitDeadline === undefined && await matchesInstalledBuild(signal)) return;
  if (!canOpenLink && waitDeadline === undefined) {
    throw new Error(`iPhone 当前安装的花火与任务要求的 ${expected} 不符。请核对版本后重新发起批次。`);
  }
  if (waitDeadline === undefined && openLink && !matchesExactly(testFlightInvite, build.testflightUrl)) throw new Error(invalidInvite);

  const timeoutMessage = `等待 iPhone 安装 ${expected} 超时。请在 TestFlight 中核对版本后重新发起任务。`;
  const deadlineAt = waitDeadline ?? Date.now() + (build.installTimeoutMs ?? defaultInstallTimeoutMs);
  const remaining = deadlineAt - Date.now();
  signal.throwIfAborted();
  if (remaining <= 0) throw new InstallConfirmationTimeout(timeoutMessage);
  const timeout = AbortSignal.timeout(remaining);
  const waitSignal = AbortSignal.any([signal, timeout]);
  if (waitDeadline === undefined) recordWaitDeadline?.(deadlineAt);
  let waitingForConfirmation = waitDeadline !== undefined;
  try {
    if (waitDeadline !== undefined && await matchesInstalledBuild(waitSignal, true)) return;
    if (waitDeadline === undefined && openLink) {
      guard();
      report?.('正在尝试在 iPhone 上打开 TestFlight。');
      try {
        await openLink(build.testflightUrl, waitSignal);
      } catch {
        waitSignal.throwIfAborted();
        guard();
      }
    }
    const manual = `请在 iPhone 的 TestFlight 中安装或更新 ${expected}。如果没有自动打开，请使用任务中的 TestFlight 链接。`;
    guard();
    waitingForConfirmation = true;
    report?.(manual);
    while (!(await matchesInstalledBuild(waitSignal, true))) await delay(pollingIntervalMs, undefined, { signal: waitSignal });
    report?.(`已核对 iPhone 上安装的 ${expected}，正在继续执行任务。`);
  } catch (error) {
    signal.throwIfAborted();
    if (timeout.aborted) {
      if (waitingForConfirmation) throw new InstallConfirmationTimeout(timeoutMessage);
      throw new Error(timeoutMessage);
    }
    throw error;
  }
}
