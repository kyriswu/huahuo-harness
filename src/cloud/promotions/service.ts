import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { TaskError } from '../../dev/store.js';
import { adminSession, browserMutationOrigin } from '../admin-auth.js';
import type { FeishuLoginConfig } from '../feishu-login.js';
import { configured, ownerToken, requireOwner } from './auth.js';
import { dashboard, mergePull, reader, selection, verifyCandidate, verifyOwner, type Selection } from './github.js';

export const requestSchema = selection.extend({ note: z.string().trim().max(240) });
export const mergeSchema = selection.extend({ confirmation: z.string().regex(/^[a-zA-Z0-9_-]{43}$/) });
export const releaseEnabled = (settings?: FeishuLoginConfig) => settings?.environment === 'test';
export function teamMember(request: Request, settings?: FeishuLoginConfig) {
  const session = adminSession(request);
  if (!settings || !releaseEnabled(settings) || !session?.subject || request.headers.has('authorization')
    || (request.method !== 'GET' && browserMutationOrigin(request)?.origin !== settings.appOrigin)) {
    throw new TaskError(403, '请使用测试环境的飞书账号登录 Harness。');
  }
  const { tenantKey, openId } = session.subject;
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  return { session, actor: hash(tenantKey + '/' + openId), tenant: hash(tenantKey),
    name: session.name || '团队成员', origin: settings.appOrigin };
}
type Member = ReturnType<typeof teamMember>;
type Board = Awaited<ReturnType<typeof dashboard>>;
export class Promotions {
  private db: DatabaseSync;
  private publicRead?: { until: number; value: Promise<Board> };
  private confirmations = new WeakMap<Member['session'], { key: string; proof: string; expires: number }>();
  private merging = new Set<number>();

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS promotion_events (
        id INTEGER PRIMARY KEY, tenant TEXT NOT NULL, actor TEXT NOT NULL, name TEXT NOT NULL,
        kind TEXT NOT NULL, pr INTEGER NOT NULL, head TEXT NOT NULL, base TEXT NOT NULL,
        test TEXT NOT NULL, note TEXT NOT NULL, at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS promotion_submit ON promotion_events(tenant,actor,pr,head,base,test) WHERE kind='requested';
      CREATE INDEX IF NOT EXISTS promotion_by_team ON promotion_events(tenant,id DESC);`);
  }

  private record(m: Member, action: string, item: Selection, note = '') {
    this.db.prepare(`INSERT INTO promotion_events (tenant,actor,name,kind,pr,head,base,test,note,at)
      VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
      .run(m.tenant, m.actor, m.name, action, item.number, item.head, item.main, item.test, note, Date.now());
  }
  private async snapshot(m: Member) {
    const token = ownerToken(m.session);
    if (token) return dashboard(reader(token));
    // Anonymous access to the public repo is rate limited. Never share an owner's credentials.
    if (!this.publicRead || Date.now() >= this.publicRead.until) {
      this.publicRead = { until: Date.now() + 600_000, value: dashboard(reader()) };
    }
    const current = this.publicRead;
    try { return await current.value; }
    catch (error) {
      if (this.publicRead === current) this.publicRead = undefined;
      throw error;
    }
  }
  async board(m: Member) {
    const events = this.db.prepare(`SELECT kind,pr,head,base,test,note,name,at,actor=? AS mine
      FROM promotion_events WHERE tenant=? ORDER BY id DESC LIMIT 50`).all(m.actor, m.tenant);
    const viewer = { owner: Boolean(ownerToken(m.session)), configured: configured(), events };
    try { return { ...viewer, ...await this.snapshot(m) }; }
    catch (error) {
      return { ...viewer, problem: error instanceof TaskError ? error.message : 'GitHub 信息不完整，请稍后刷新。' };
    }
  }
  async submit(m: Member, input: z.infer<typeof requestSchema>) {
    const current = await this.snapshot(m);
    if (input.main !== current.main || input.test !== current.test ||
      (input.number === 0 ? !current.ahead || input.head !== current.test || current.proposals.some(pr => !pr.control)
        : !current.proposals.some(pr => pr.number === input.number && pr.head === input.head))) {
      throw new TaskError(409, '版本已更新，请刷新后选择当前候选。');
    }
    this.record(m, 'requested', input, input.note);
  }

  private async inspect(m: Member, item: Selection) {
    const token = requireOwner(m.session);
    await verifyOwner(token);
    const candidate = await verifyCandidate(reader(token), item);
    // Recheck the actual session after the network operations.
    if (token !== requireOwner(m.session)) throw new TaskError(403, '请重新验证 GitHub 账号。');
    return { token, proof: JSON.stringify(candidate) };
  }
  async prepare(m: Member, item: Selection) {
    const { proof } = await this.inspect(m, item);
    const key = randomBytes(32).toString('base64url');
    this.confirmations.set(m.session, { key, proof, expires: Date.now() + 90_000 });
    return { confirmation: key };
  }
  async merge(m: Member, input: z.infer<typeof mergeSchema>, recheckSession: () => Promise<void>) {
    requireOwner(m.session);
    const saved = this.confirmations.get(m.session);
    if (!saved || saved.key !== input.confirmation || saved.expires < Date.now() || this.merging.has(input.number)) {
      throw new TaskError(409, '确认已失效或操作正在处理，请刷新。');
    }
    this.confirmations.delete(m.session);
    this.merging.add(input.number);
    try {
      const { token, proof } = await this.inspect(m, input);
      await recheckSession();
      if (saved.proof !== proof || saved.expires < Date.now() || token !== requireOwner(m.session)) {
        throw new TaskError(409, '合并条件已变化，请重新核对。');
      }
      this.record(m, 'confirmed', input);
      try {
        const sha = await mergePull(token, input);
        this.record(m, 'merged', input, sha);
        return { sha };
      } catch (error) {
        this.record(m, error instanceof TaskError && error.status === 409 ? 'rejected' : 'unknown', input);
        throw error;
      } finally { this.publicRead = undefined; }
    } finally { this.merging.delete(input.number); }
  }
}
