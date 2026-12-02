import { z } from 'zod';
import { hardwareHashSchema, idSchema } from '../shared/protocol.js';
import {
  applyAndroidAwakeOverride, prepareAndroidAwakeOverride, restoreAndroidAwakeOverride,
  type AndroidScreenShell,
} from './screen-power.js';

export const awakeReviewMs = 30 * 60_000;

const timeoutSetting = z.number().int().nonnegative().max(2_147_483_647);
const receiptSchema = z.strictObject({
  hardwareHash: hardwareHashSchema,
  runId: idSchema,
  change: z.strictObject({
    userId: z.string().regex(/^\d+$/),
    original: timeoutSetting.nullable(),
    applied: timeoutSetting,
  }),
  reviewUntil: z.number().int().nonnegative().optional(),
});

export const awakeReceiptsSchema = z.array(receiptSchema).refine(
  (entries) => new Set(entries.map(({ hardwareHash }) => hardwareHash)).size === entries.length,
);

type Receipt = z.infer<typeof receiptSchema>;

export class AndroidAwakeState {
  private readonly receipts: Map<string, Receipt>;

  constructor(initial: Receipt[], private readonly persist: (receipts: Receipt[]) => void) {
    this.receipts = new Map(initial.map((entry) => [entry.hardwareHash, entry]));
  }

  get(hardwareHash: string) {
    return this.receipts.get(hardwareHash);
  }

  private write(hardwareHash: string, next: Receipt | undefined) {
    const updated = new Map(this.receipts);
    if (next) updated.set(hardwareHash, next);
    else updated.delete(hardwareHash);
    this.persist([...updated.values()]);
    if (next) this.receipts.set(hardwareHash, next);
    else this.receipts.delete(hardwareHash);
  }

  async enable(hardwareHash: string, runId: string, shell: AndroidScreenShell, signal: AbortSignal) {
    signal.throwIfAborted();
    const previous = this.get(hardwareHash);
    if (previous && previous.runId !== runId && !await this.restore(hardwareHash, shell, signal)) return false;
    const existing = this.get(hardwareHash);
    const change = existing?.change ?? await prepareAndroidAwakeOverride(shell, signal);
    if (!change) return undefined;
    // Save prior settings before issuing the potentially ambiguous device write.
    if (!existing) this.write(hardwareHash, { hardwareHash, runId, change });
    return applyAndroidAwakeOverride(shell, change, signal);
  }

  waitForReview(hardwareHash: string, runId: string, now = Date.now()) {
    const current = this.get(hardwareHash);
    if (!current || current.runId !== runId || current.reviewUntil !== undefined) return;
    this.write(hardwareHash, { ...current, reviewUntil: now + awakeReviewMs });
  }

  async restore(hardwareHash: string, shell: AndroidScreenShell, signal: AbortSignal) {
    const current = this.get(hardwareHash);
    if (!current) return true;
    if (!await restoreAndroidAwakeOverride(shell, current.change, signal)) return false;
    this.write(hardwareHash, undefined);
    return true;
  }
}
