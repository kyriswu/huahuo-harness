import { execFile } from 'node:child_process';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { z } from 'zod';
import { preparationRequestSchema, type DeviceReport, type PreparationRequest } from '../shared/protocol.js';

export type PreparationOutcome = Pick<DeviceReport, 'detail' | 'readiness'> & { readiness: 'ready' | 'blocked' };
const outcomeSchema = z.strictObject({ readiness: z.enum(['ready', 'blocked']), detail: z.string().max(500).optional() });
const receiptSchema = z.strictObject({
  request: preparationRequestSchema,
  outcome: outcomeSchema.optional(),
});
type Receipt = z.infer<typeof receiptSchema>;
const incomplete: PreparationOutcome = { readiness: 'blocked', detail: '上次准备中断。请解锁手机，查看是否有确认提示，再点「重试准备」。' };

export class InstallConfirmationTimeout extends Error {
  readonly preparationIssue = 'install-confirmation-timeout';
}

export class PreparationReceipts {
  private receipts = new Map<string, Receipt>();
  readonly outcomes = new Map<string, PreparationOutcome>();

  constructor(private readonly path: string) {
    try {
      const entries = z.array(receiptSchema).parse(JSON.parse(readFileSync(path, 'utf8')));
      for (const { request, outcome = incomplete } of entries) {
        this.receipts.set(request.requestId, { request, outcome });
        this.outcomes.set(request.deviceId, outcome);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  begin(request: PreparationRequest): boolean {
    if (this.receipts.has(request.requestId)) return false;
    this.receipts.set(request.requestId, { request });
    this.save();
    return true;
  }

  finish(request: PreparationRequest, outcome: PreparationOutcome) {
    this.outcomes.set(request.deviceId, outcome);
    this.receipts.set(request.requestId, { request, outcome });
    this.save();
  }

  completed(): PreparationRequest[] {
    return [...this.receipts.values()].filter(({ outcome }) => outcome !== undefined).map(({ request }) => request);
  }

  reconcile(outstanding: PreparationRequest[], sent: PreparationRequest[]) {
    const present = new Set(outstanding.map(({ requestId }) => requestId));
    const acknowledged = sent.filter(({ requestId }) => !present.has(requestId) && this.receipts.has(requestId));
    if (!acknowledged.length) return;
    for (const { requestId } of acknowledged) this.receipts.delete(requestId);
    this.save();
  }

  private save() {
    writeFileSync(`${this.path}.tmp`, JSON.stringify([...this.receipts.values()]), { mode: 0o600, flush: true });
    renameSync(`${this.path}.tmp`, this.path);
  }
}

const historySchema = z.record(z.string().regex(/^[a-f0-9]{64}$/), outcomeSchema);

export class PreparationHistory {
  private entries: Record<string, PreparationOutcome> = {};

  constructor(private readonly path: string) {
    try {
      this.entries = historySchema.parse(JSON.parse(readFileSync(path, 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  get(key: string) { return this.entries[key]; }

  record(key: string, outcome?: PreparationOutcome) {
    if (outcome) this.entries[key] = outcome;
    else {
      if (!Object.hasOwn(this.entries, key)) return;
      delete this.entries[key];
    }
    writeFileSync(`${this.path}.tmp`, JSON.stringify(this.entries), { mode: 0o600, flush: true });
    renameSync(`${this.path}.tmp`, this.path);
  }
}

type AdbSelector = '-s' | '-t';

export async function androidAppInstalled(transportId: string, appId: string, signal: AbortSignal, selector: AdbSelector = '-s') {
  const { stdout } = await promisify(execFile)('adb', [selector, transportId, 'shell', 'pm', 'list', 'packages', appId], {
    encoding: 'utf8', signal, timeout: 10_000, maxBuffer: 32_768,
  });
  return stdout.split(/\r?\n/).includes(`package:${appId}`);
}

export async function androidDeviceLocked(transportId: string, signal: AbortSignal, selector: AdbSelector = '-s') {
  const { stdout } = await promisify(execFile)('adb', [selector, transportId, 'shell', 'dumpsys', 'trust'], {
    encoding: 'utf8', signal, timeout: 3_000, maxBuffer: 128_000,
  });
  const state = stdout.match(/\(current\):[^\r\n]*\bdeviceLocked=(0|1|false|true)\b/)?.[1];
  return state === undefined ? undefined : state === '1' || state === 'true';
}

export function preparationError(error: unknown, platform: DeviceReport['platform'] = 'android', verifyExisting = false) {
  const message = error instanceof Error ? error.message : '未知错误';
  if (platform === 'ios' && /\btest runner exited with code 74 before establishing connection\b/i.test(message)) {
    return 'XCTest 与 Xcode 的控制会话未能建立（退出码 74）。请记下失败时间，点「重试准备」。若无线重试仍报 74，请让 Mac 维护人用同一份 WDA 有线跑通一条只读检查，拔线后再无线复测。';
  }
  if (platform === 'android' && /INSTALL_GRANT_RUNTIME_PERMISSIONS/.test(message)) {
    return '手机拒绝为 Appium 辅助应用授权。请打开手机「开发者选项」，若有「USB 调试（安全设置）」和「USB 安装」则开启，保持无线调试和亮屏，再点「重试准备」。';
  }
  const reason = message.match(/\bINSTALL_(?:FAILED|PARSE_FAILED)_[A-Z_]+\b/)?.[0];
  if (reason === 'INSTALL_FAILED_ABORTED' || reason === 'INSTALL_FAILED_USER_RESTRICTED') {
    return `请解锁安卓手机，在后台点「重试准备」，并在手机上确认出现的 Appium 安装提示（${reason}）。`;
  }
  if (reason) return `请联系 Mac 执行器维护人员检查 Android 辅助组件安装（${reason}）。`;
  if (/Appium Settings app is not running|device is locked|passcode locked|unlock the device/i.test(message)) {
    return '请解锁手机并保持亮屏，查看屏幕上的系统提示后点「重试准备」。';
  }
  if (/fetch failed|ECONNREFUSED|ECONNRESET/i.test(message)) {
    return '请确认 Mac 上的 Appium 服务正在运行，然后点「重试准备」。';
  }
  if (platform === 'ios') {
    if (/developer mode|developerMode/i.test(message)) {
      return '请在 iPhone「设置 → 隐私与安全性」打开开发者模式，按手机提示完成确认，再点「重试准备」。';
    }
    if (/not trusted|trust.*computer|pairing/i.test(message)) {
      return '请解锁 iPhone。如出现「信任此电脑」，点「信任」并输入锁屏密码，然后点「重试准备」。';
    }
    if (/provisioning|code sign|development team/i.test(message)) {
      return '请让 Mac 执行器维护人员检查 Xcode 与 WebDriverAgent 签名，再点「重试准备」。';
    }
    if ((error instanceof Error && error.name === 'TimeoutError')
      || /\b(?:timed out|timeout)\b|failed to start the preinstalled WebDriverAgent in \d+ ms/i.test(message)) {
      return '等待 iPhone 自动化组件 WebDriverAgent 响应超时。请保持手机连接后重试。如再次超时，请让 Mac 执行器维护人员查看 Appium 日志。';
    }
    if (/unable to launch WebDriverAgent|failed to start (?:the )?(?:preinstalled )?WebDriverAgent|xcodebuild.*\bcode\s*[:=]?\s*65\b/i.test(message)) {
      return 'iPhone 自动化组件 WebDriverAgent 未能启动。请让 Mac 执行器维护人员查看 Appium 和 Xcode 日志，再点「重试准备」。';
    }
  }
  if (verifyExisting) {
    const helper = platform === 'ios' ? 'WebDriverAgent' : 'Appium 辅助组件';
    return `自动复检未能启动现有的 ${helper}。请解锁手机并点「重试准备」，按手机实际出现的提示确认。`;
  }
  return `请保持手机连接并解锁，再点「重试准备」。如仍失败，请联系 Mac 执行器维护人员。Appium 返回：${message.slice(-415)}`;
}
