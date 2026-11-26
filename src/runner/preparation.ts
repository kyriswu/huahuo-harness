import { execFile } from 'node:child_process';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { z } from 'zod';
import { preparationRequestSchema, type DeviceReport, type PreparationRequest } from '../shared/protocol.js';

type Outcome = Pick<DeviceReport, 'detail' | 'readiness'> & { readiness: 'ready' | 'blocked' };
const receiptSchema = z.strictObject({
  request: preparationRequestSchema,
  outcome: z.strictObject({ readiness: z.enum(['ready', 'blocked']), detail: z.string().max(500).optional() }).optional(),
});
type Receipt = z.infer<typeof receiptSchema>;
const incomplete: Outcome = { readiness: 'blocked', detail: '上次准备中断。请确认手机状态后再手动重试。' };

export class PreparationReceipts {
  private receipts = new Map<string, Receipt>();
  readonly outcomes = new Map<string, Outcome>();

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

  finish(request: PreparationRequest, outcome: Outcome) {
    this.outcomes.set(request.deviceId, outcome);
    this.receipts.set(request.requestId, { request, outcome });
    this.save();
  }

  completed(): PreparationRequest[] {
    return [...this.receipts.values()].filter(({ outcome }) => outcome !== undefined).map(({ request }) => request);
  }

  reconcile(outstanding: PreparationRequest[]) {
    const present = new Set(outstanding.map(({ requestId }) => requestId));
    const acknowledged = this.completed().filter(({ requestId }) => !present.has(requestId));
    if (!acknowledged.length) return;
    for (const { requestId } of acknowledged) this.receipts.delete(requestId);
    this.save();
  }

  private save() {
    writeFileSync(`${this.path}.tmp`, JSON.stringify([...this.receipts.values()]), { mode: 0o600, flush: true });
    renameSync(`${this.path}.tmp`, this.path);
  }
}

export async function androidAppInstalled(transportId: string, appId: string, signal: AbortSignal) {
  const { stdout } = await promisify(execFile)('adb', ['-s', transportId, 'shell', 'pm', 'list', 'packages', appId], {
    encoding: 'utf8', signal, timeout: 10_000, maxBuffer: 32_768,
  });
  return stdout.split(/\r?\n/).includes(`package:${appId}`);
}

export function preparationError(error: unknown) {
  const message = error instanceof Error ? error.message : '未知错误';
  const reason = message.match(/\bINSTALL_(?:FAILED|PARSE_FAILED)_[A-Z_]+\b/)?.[0];
  if (reason) return `Android 安装辅助 APK 失败（${reason}）。请在手机确认安装提示后重试。`;
  if (message.includes('Appium Settings app is not running')) {
    return 'Appium Settings 未能在手机上启动。请解锁手机，查看系统提示后重试。';
  }
  return `Appium 准备失败 · ${message.slice(-425)}`;
}
