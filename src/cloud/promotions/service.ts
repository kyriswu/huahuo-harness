import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { TaskError } from '../../dev/store.js';
import { adminSession, browserMutationOrigin } from '../admin-auth.js';
import type { FeishuLoginConfig } from '../feishu-login.js';
import { configured, ownerToken, requireOwner } from './auth.js';
import { Versions, type Scope, type Key, type acceptTest } from './versions.js';
import { dashboard, refSha, freezeRefs, testedPR, mergePull, reader, selection, verifyCandidate, verifyOwner, type Selection } from './github.js';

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
  readonly versions: Versions;
  private publicRead = new Map<string, { until:number; version:string; value:Promise<Board> }>();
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
    this.versions=new Versions(this.db);
  }

  private record(m: Member, action: string, item: Selection, note = '') {
    this.db.prepare(`INSERT INTO promotion_events (tenant,actor,name,kind,pr,head,base,test,note,at)
      VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
      .run(m.tenant, m.actor, m.name, action, item.number, item.head, item.main, item.test, note, Date.now());
  }
  private async snapshot(m: Member) {
    const token = ownerToken(m.session);
    const versions=this.versions.forTeam(m.tenant);
    if (token) return dashboard(reader(token),versions);
    const version=versions.map(v=>v.id+'/'+v.revision).join(',');
    let current=this.publicRead.get(m.tenant);
    if (!current || current.until<Date.now() || current.version!==version) {
      current={until:Date.now()+60_000,version,value:dashboard(reader(),versions)};
      this.publicRead.set(m.tenant,current);
    }
    try { return await current.value; }
    catch(e) { if(this.publicRead.get(m.tenant)===current)this.publicRead.delete(m.tenant); throw e; }
  }
  async binding(m:Member,id:string,key:string) {
    const v=this.versions.get(id),t=v.tasks.find(t=>t.key===key);
    if(v.tenant!==m.tenant || v.state!=='draft' || !t)throw new TaskError(409,'请选择当前版本中的开发任务。');
    const revision=await refSha(reader(ownerToken(m.session)),v.ref);
    this.versions.current(m.tenant,v);
    return {id:v.id,task:key,branch:v.ref,revision,needs:t.needs,acceptance:t.acceptance};
  }
  async createVersion(m:Member,input:Scope) {
    return this.versions.create(m,input,await refSha(reader(ownerToken(m.session)),'main'));
  }
  async freeze(m:Member,k:Key) {
    const v=this.versions.current(m.tenant,k);
    if(v.state!=='draft') throw new TaskError(409,'请先打开版本草稿。');
    const refs=await freezeRefs(reader(ownerToken(m.session)),v.ref);
    return this.versions.transition(v,{...refs,state:'testing'},m.name,'冻结提交并送测');
  }
  async preview(m:Member,input:Key & {testPR:number}) {
    const v=this.versions.current(m.tenant,input);
    if(v.state!=='testing')throw new TaskError(409,'请选择已冻结的版本。');
    const result=await testedPR(reader(ownerToken(m.session)),v,input.testPR);
    if(!result.release)throw new TaskError(409,'等待该提交的测试部署及公网验收。');
    return {head:v.head,main:v.main,...result};
  }
  history(m:Member) {
    return {versionEvents:this.versions.history(m.tenant),events:this.db.prepare(
      'SELECT kind,pr,head,base,test,note,name,at FROM promotion_events WHERE tenant=? ORDER BY id DESC LIMIT 80').all(m.tenant)};
  }
  async accept(m:Member,input:z.infer<typeof acceptTest>) {
    const v=this.versions.current(m.tenant,input);
    if(v.state!=='testing' || v.head!==input.head || v.main!==input.main || (v.testPR && v.testPR!==input.testPR) ||
       (v.tasks.some(t=>!t.pr) && !(v.kind==='hotfix' && v.tasks.length===1)))
      throw new TaskError(409,'请核对冻结提交和每项任务的合入 PR。单项热修可以直接在原分支提交。');
    const {test,release}=await testedPR(reader(ownerToken(m.session)),v,input.testPR);
    if(test!==input.test || !release) throw new TaskError(409,'请等待该测试提交完成部署和公网验收，并核对实际业务效果。');
    return this.versions.transition(v,{state:'accepted',test,testPR:input.testPR,releaseRun:release.run,
      releaseAttempt:release.attempt,digest:release.digest},m.name,'确认全部业务验收项');
  }
  async board(m: Member) {
    const events = this.db.prepare(`SELECT kind,pr,head,base,test,note,name,at,actor=? AS mine
      FROM promotion_events WHERE tenant=? ORDER BY id DESC LIMIT 50`).all(m.actor, m.tenant);
    const viewer = { owner: Boolean(ownerToken(m.session)), configured: configured(), events, versions:this.versions.publicList(m.tenant), versionEvents:this.versions.history(m.tenant) };
    try { return { ...viewer, ...await this.snapshot(m) }; }
    catch (error) {
      return { ...viewer, problem: error instanceof TaskError ? error.message : 'GitHub 信息不完整，请稍后刷新。' };
    }
  }
  async submit(m: Member, input: z.infer<typeof requestSchema>) {
    const current = await this.snapshot(m);
    if (!current.proposals.some(p=>p.number===input.number && p.head===input.head && p.main===input.main && p.test===input.test)) {
      throw new TaskError(409, '版本已更新，请刷新后选择当前候选。');
    }
    this.record(m, 'requested', input, input.note);
  }

  private async inspect(m: Member, item: Selection) {
    const token = requireOwner(m.session);
    await verifyOwner(token);
    const candidate = await verifyCandidate(reader(token), item, this.versions.forTeam(m.tenant));
    // Recheck the actual session after the network operations.
    if (token !== requireOwner(m.session)) throw new TaskError(403, '请重新验证 GitHub 账号。');
    return { token, proof: JSON.stringify(candidate) };
  }
  async reconcile(m:Member,key:Key) {
    const token=requireOwner(m.session);
    await verifyOwner(token);
    const v=this.versions.current(m.tenant,key);
    if(v.state!=='proposed' || !v.number || this.merging.has(v.number))throw new TaskError(409,'请等待本次合并完成。');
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
      const candidate=JSON.parse(proof) as {version?:string; revision?:number};
      const version=candidate.version && candidate.revision ? this.versions.current(m.tenant,{id:candidate.version,revision:candidate.revision}) : undefined;
      if(version)this.versions.claimMerge(version);
      this.record(m, 'confirmed', input);
      try {
        const sha = await mergePull(token, input);
        this.record(m, 'merged', input, sha);
        if(version) this.versions.transition(version,{state:'merged'},m.name,'本人合入 main');
        return { sha };
      } catch (error) {
        if(version && error instanceof TaskError && error.status===409)this.versions.releaseClaim(version.id);
        this.record(m, error instanceof TaskError && error.status === 409 ? 'rejected' : 'unknown', input);
        throw error;
      } finally { this.publicRead.delete(m.tenant); }
    } finally { this.merging.delete(input.number); }
  }
}
