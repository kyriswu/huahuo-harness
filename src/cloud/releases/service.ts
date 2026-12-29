import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { TaskError } from '../../dev/store.js';
import { adminSession, browserMutationOrigin } from '../admin-auth.js';
import type { FeishuLoginConfig } from '../feishu-login.js';
import { configured, ownerToken, requireOwner } from './auth.js';
import { Versions, type Scope, type Key } from './versions.js';
import { dashboard, deploymentAccess, refSha, mergePull, reader, selection, verifyCandidate, verifyOwner,
  type Project, type Selection } from './github.js';
import { publishMerge, releaseResult } from './deployment.js';
import { publishPreview } from './preview.js';
import { setTimeout as delay } from 'node:timers/promises';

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
export class ReleaseDesk {
  private db: DatabaseSync;
  readonly versions: Versions;
  private publicRead = new Map<string, { until:number; value:Promise<Board> }>();
  private confirmations = new WeakMap<Member['session'], { key: string; proof: string; expires: number }>();
  private merging = new Set<string>();
  private publishing = new Set<Project>();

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
    const columns = this.db.prepare('PRAGMA table_info(promotion_events)').all();
    if (!columns.some(c => c.name === 'project')) {
      this.db.exec("ALTER TABLE promotion_events ADD COLUMN project TEXT NOT NULL DEFAULT 'server'");
    }
    if (!columns.some(c => c.name === 'run')) this.db.exec('ALTER TABLE promotion_events ADD COLUMN run INTEGER');
    this.versions=new Versions(this.db);
  }

  private record(m: Member, action: string, item: Selection, note = '', run?: number) {
    this.db.prepare(`INSERT INTO promotion_events (tenant,actor,name,kind,pr,head,base,test,note,at,project,run)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
      .run(m.tenant, m.actor, m.name, action, item.number, item.head, item.main, '', note, Date.now(),
        item.project ?? 'server', run ?? null);
  }
  private async snapshot(m: Member, project: Project) {
    const token = ownerToken(m.session);
    if (token) return dashboard(reader(token, project), project);
    const key = m.tenant + '/' + project;
    let current=this.publicRead.get(key);
    if (!current || current.until<Date.now()) {
      current={until:Date.now()+60_000,value:dashboard(reader(undefined, project), project)};
      this.publicRead.set(key,current);
    }
    try { return await current.value; }
    catch(e) { if(this.publicRead.get(key)===current)this.publicRead.delete(key); throw e; }
  }
  async binding(m:Member,id:string,key:string) {
    const v=this.versions.get(id),t=v.tasks.find(t=>t.key===key);
    if(v.tenant!==m.tenant || ['merged','archived'].includes(v.state) || !t)throw new TaskError(409,'请选择当前版本中的开发任务。');
    const revision=await refSha(reader(ownerToken(m.session)),v.ref);
    this.versions.current(m.tenant,v);
    return {id:v.id,task:key,branch:v.ref,revision,needs:t.needs,acceptance:t.acceptance};
  }
  async createVersion(m:Member,input:Scope) {
    return this.versions.create(m,input,await refSha(reader(ownerToken(m.session)),'main'));
  }
  history(m:Member) {
    return {versionEvents:this.versions.history(m.tenant),events:this.db.prepare(
      'SELECT kind,pr,head,base,test,note,name,at,project,run FROM promotion_events WHERE tenant=? ORDER BY id DESC LIMIT 80').all(m.tenant)};
  }
  async board(m: Member) {
    const events = this.db.prepare(`SELECT kind,pr,head,base,test,note,name,at,project,run,actor=? AS mine
      FROM promotion_events WHERE tenant=? ORDER BY id DESC LIMIT 50`).all(m.actor, m.tenant);
    const token = ownerToken(m.session);
    const viewer = { owner: Boolean(token), configured: configured(), events, versions:this.versions.publicList(m.tenant), versionEvents:this.versions.history(m.tenant) };
    const load = async (project: Project) => {
      try { return await this.snapshot(m, project); }
      catch (error) { return { problem: error instanceof TaskError ? error.message : 'GitHub 信息不完整，请稍后刷新。' }; }
    };
    const [server, agent, allowed] = await Promise.all([
      load('server'), load('agent'), token ? deploymentAccess(token).catch(() => []) : [],
    ]);
    return { ...viewer, ...server, projects: { server, agent }, allowed, publishing: [...this.publishing] };
  }
  private async inspect(m: Member, item: Selection) {
    const token = requireOwner(m.session);
    const project = item.project ?? 'server';
    await verifyOwner(token, project);
    if (item.publish && !(await deploymentAccess(token)).includes(project)) {
      throw new TaskError(403, '请重新连接 GitHub，确认该仓库的部署读写授权。');
    }
    const read = reader(token, project);
    const candidate = await verifyCandidate(read, item);
    const preview = item.publish ? await publishPreview(read, candidate) : undefined;
    // Recheck the actual session after the network operations.
    if (token !== requireOwner(m.session)) throw new TaskError(403, '请重新验证 GitHub 账号。');
    return { token, preview, proof: JSON.stringify([candidate, item.publish === true, preview]) };
  }
  async reconcile(m:Member,key:Key) {
    const token=requireOwner(m.session);
    await verifyOwner(token);
    const v=this.versions.current(m.tenant,key);
    if(v.state!=='proposed' || !v.number || this.merging.has('server/'+v.number))throw new TaskError(409,'请等待本次合并完成。');
    const read=reader(token),pr=z.object({number:z.literal(v.number),merged:z.boolean(),state:z.string(),
      head:z.object({sha:z.literal(v.head),repo:z.object({id:z.literal(1415659399)})}),base:z.object({ref:z.literal('main')}),
      merge_commit_sha:z.string().nullable()}).parse(await read('/pulls/'+v.number));
    if(pr.merged && pr.merge_commit_sha) {
      z.object({parents:z.tuple([z.object({sha:z.literal(v.main)}),z.object({sha:z.literal(v.head)})])})
        .parse(await read('/git/commits/'+pr.merge_commit_sha));
      return this.versions.transition(v,{state:'merged'},m.name,'已从 GitHub 核实合并结果');
    }
    this.versions.releaseClaim(v.id);
    return {state:pr.state};
  }
  async prepare(m: Member, item: Selection) {
    const { proof, preview } = await this.inspect(m, item);
    const key = randomBytes(32).toString('base64url');
    this.confirmations.set(m.session, { key, proof, expires: Date.now() + 90_000 });
    return { confirmation: key, preview };
  }
  async merge(m: Member, input: z.infer<typeof mergeSchema>, recheckSession: () => Promise<void>) {
    requireOwner(m.session);
    const project = input.project ?? 'server';
    const key = project + '/' + input.number;
    const saved = this.confirmations.get(m.session);
    if (!saved || saved.key !== input.confirmation || saved.expires < Date.now() || this.merging.has(key) ||
        this.publishing.has(project)) {
      throw new TaskError(409, '确认已失效或操作正在处理，请刷新。');
    }
    this.confirmations.delete(m.session);
    this.merging.add(key);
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
        if (input.publish) {
          this.publishing.add(project);
          this.record(m, 'waiting', input, sha);
          void this.publish(m, input, token, sha, recheckSession);
        }
        return { sha, publishing: input.publish === true };
      } catch (error) {
        this.record(m, error instanceof TaskError && error.status === 409 ? 'rejected' : 'unknown', input);
        throw error;
      } finally { this.publicRead.delete(m.tenant + '/' + project); }
    } finally { this.merging.delete(key); }
  }

  private async publish(m: Member, item: Selection, token: string, sha: string, recheckSession: () => Promise<void>) {
    const project = item.project ?? 'server';
    let run: number | undefined;
    try {
      const checkSession = async () => {
        await recheckSession();
        if (token !== requireOwner(m.session)) throw new TaskError(403, 'Owner 授权已变化。');
      };
      await publishMerge(reader(token, project), token, item, sha, checkSession, id => { run = id; });
      this.record(m, 'approved', item, sha, run);
    } catch (error) {
      this.record(m, run ? 'reviewUnknown' : 'stopped', item,
        error instanceof TaskError ? error.message : '请核对 GitHub 运行状态。', run);
    } finally { this.publishing.delete(project); }
    if (run) {
      const deadline = Date.now() + 105 * 60_000;
      try {
        while (Date.now() < deadline) {
          const outcome = await releaseResult(reader(ownerToken(m.session), project), project, sha, run);
          if (outcome) {
            this.record(m, outcome, item, sha, run);
            return;
          }
          await delay(30_000, undefined, { ref: false });
        }
      } catch { /* The approval is final. Only the workflow result is unknown. */ }
      this.record(m, 'resultUnknown', item, '请查看 GitHub 发布记录。', run);
    }
  }
}
