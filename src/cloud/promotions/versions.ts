import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { TaskError } from '../../dev/store.js';

export const sha = z.string().regex(/^[0-9a-f]{40}$/);
const positive = z.number().int().positive();
const text = (max: number) => z.string().trim().min(1).max(max);
const key = z.string().regex(/^[\p{L}\p{N}_-]{1,40}$/u);
export const branch = text(160).refine(
  (ref) =>
    !['main', 'test', 'HEAD', '@'].includes(ref) &&
    !/^(?:refs\/|promotion\/|send-test\/|gh-readonly-queue\/|-)/.test(ref) &&
    !/[\x00-\x20\x7f~^:?*\[\\]|(?:\.\.|@\{|\/\/)/.test(ref) &&
    ref.split('/').every((part) => part && !part.startsWith('.') && !part.endsWith('.lock')) &&
    !ref.endsWith('.'),
);
const task = z.strictObject({ key, acceptance: text(360), needs: z.array(key).max(32), pr: positive.nullable() });
export const scope = z
  .strictObject({
    title: text(120),
    ref: branch,
    kind: z.enum(['release', 'hotfix']),
    tasks: z.array(task).min(1).max(64),
  })
  .superRefine((s, ctx) => {
    const byKey = new Map(s.tasks.map((t) => [t.key, t])),
      prs = s.tasks.flatMap((t) => (t.pr ? [t.pr] : []));
    const done = new Set<string>(),
      visiting = new Set<string>();
    function valid(k: string): boolean {
      if (done.has(k)) return true;
      const t = byKey.get(k);
      if (!t || visiting.has(k)) return false;
      visiting.add(k);
      if (!t.needs.every(valid)) return false;
      visiting.delete(k);
      done.add(k);
      return true;
    }
    if (byKey.size !== s.tasks.length || new Set(prs).size !== prs.length || !s.tasks.every((t) => valid(t.key)))
      ctx.addIssue({ code: 'custom', message: '请检查重复的任务、PR 和任务依赖。' });
  });
export const versionKey = z.strictObject({ id: z.uuid(), revision: positive });
export const editScope = versionKey.extend({ scope });
export const acceptTest = versionKey.extend({ testPR: positive, head: sha, main: sha, test: sha });
export const cloudResult = versionKey.extend({
  head: sha,
  main: sha,
  number: positive,
  test: sha.nullable(),
  releaseRun: positive.nullable(),
  releaseAttempt: positive.nullable(),
  digest: z
    .string()
    .regex(/^sha256:[0-9a-f]{64}$/)
    .nullable(),
  stage: z.enum(['sent', 'proposed']),
});
export type Scope = z.infer<typeof scope>;
export type Key = z.infer<typeof versionKey>;
export type Version = Scope &
  Key & {
    tenant: string;
    state: 'draft' | 'testing' | 'accepted' | 'proposed' | 'merged' | 'archived';
    head: string | null;
    main: string;
    test: string | null;
    testPR: number | null;
    number: number | null;
    run: number | null;
    attempt: number | null;
    releaseRun: number | null;
    releaseAttempt: number | null;
    digest: string | null;
  };
export type MemberId = { tenant: string; name: string };
const stale = () => new TaskError(409, '版本记录已更新，请刷新并核对当前提交。');
const versionFields = (v: Version) => {
  const { tenant: _tenant, ...fields } = v;
  return fields;
};
export class Versions {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS server_versions (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, ref TEXT NOT NULL,
      state TEXT NOT NULL, revision INTEGER NOT NULL, data TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS server_version_ref ON server_versions(ref) WHERE state NOT IN ('archived','merged');
      CREATE TABLE IF NOT EXISTS server_version_merges(version TEXT PRIMARY KEY, started INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS server_version_events(id INTEGER PRIMARY KEY, tenant TEXT NOT NULL, version TEXT NOT NULL,
      title TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, at INTEGER NOT NULL);`);
  }
  private list(sql: string, ...params: string[]): Version[] {
    return this.db
      .prepare(sql)
      .all(...params)
      .map((r) => JSON.parse(String(r.data)) as Version);
  }
  forTeam(tenant: string) {
    return this.list('SELECT data FROM server_versions WHERE tenant=? ORDER BY updated_at DESC', tenant);
  }
  publicList(tenant: string) {
    return this.forTeam(tenant).map(versionFields);
  }
  history(tenant: string) {
    return this.db
      .prepare('SELECT title,actor,action,at FROM server_version_events WHERE tenant=? ORDER BY id DESC LIMIT 80')
      .all(tenant);
  }
  get(id: string) {
    const row = this.db.prepare('SELECT data FROM server_versions WHERE id=?').get(id);
    if (!row) throw new TaskError(404, '找不到该版本。');
    return JSON.parse(String(row.data)) as Version;
  }
  current(tenant: string, k: Key) {
    const v = this.get(k.id);
    if (v.tenant !== tenant) throw new TaskError(404, '找不到该版本。');
    if (v.revision !== k.revision) throw stale();
    return v;
  }
  claimMerge(v: Version) {
    this.current(v.tenant, v);
    const insert = this.db.prepare('INSERT OR IGNORE INTO server_version_merges(version,started) VALUES(?,?)');
    if (!insert.run(v.id, Date.now()).changes) throw new TaskError(409, '请先核对上次合并结果。');
  }
  releaseClaim(id: string) {
    this.db.prepare('DELETE FROM server_version_merges WHERE version=?').run(id);
  }
  inFlight(id: string) {
    return !!this.db.prepare('SELECT version FROM server_version_merges WHERE version=?').get(id);
  }
  private save(v: Version, previous: number, actor: string, action: string) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (v.state !== 'merged' && this.inFlight(v.id)) throw new TaskError(409, '正在核对该版本的合并结果。');
      const now = Date.now(),
        value = JSON.stringify(v);
      if (!previous)
        this.db
          .prepare('INSERT INTO server_versions VALUES(?,?,?,?,?,?,?)')
          .run(v.id, v.tenant, v.ref, v.state, v.revision, value, now);
      else if (
        !this.db
          .prepare('UPDATE server_versions SET ref=?,state=?,revision=?,data=?,updated_at=? WHERE id=? AND revision=?')
          .run(v.ref, v.state, v.revision, value, now, v.id, previous).changes
      )
        throw stale();
      this.db
        .prepare('INSERT INTO server_version_events(tenant,version,title,actor,action,at) VALUES(?,?,?,?,?,?)')
        .run(v.tenant, v.id, v.title, actor, action, now);
      if (v.state === 'merged') this.releaseClaim(v.id);
      this.db.exec('COMMIT');
      return versionFields(v);
    } catch (e) {
      this.db.exec('ROLLBACK');
      if (e instanceof Error && e.message.includes('UNIQUE constraint failed: server_versions.ref'))
        throw new TaskError(409, '该原分支已有活动版本。');
      throw e;
    }
  }
  create(m: MemberId, input: Scope, main: string) {
    return this.save(
      {
        ...scope.parse(input),
        id: randomUUID(),
        tenant: m.tenant,
        state: 'draft',
        revision: 1,
        main: sha.parse(main),
        head: null,
        test: null,
        testPR: null,
        number: null,
        run: null,
        attempt: null,
        releaseRun: null,
        releaseAttempt: null,
        digest: null,
      },
      0,
      m.name,
      '登记版本',
    );
  }
  transition(
    v: Version,
    patch: Partial<
      Pick<
        Version,
        | 'state'
        | 'head'
        | 'main'
        | 'test'
        | 'testPR'
        | 'number'
        | 'run'
        | 'attempt'
        | 'releaseRun'
        | 'releaseAttempt'
        | 'digest'
        | 'tasks'
        | 'title'
      >
    >,
    actor: string,
    action: string,
  ) {
    return this.save({ ...v, ...patch, revision: v.revision + 1 }, v.revision, actor, action);
  }
  reset(m: MemberId, k: Key, update?: Scope) {
    const v = this.current(m.tenant, k);
    if (['merged', 'archived'].includes(v.state) || (update && (v.ref !== update.ref || v.kind !== update.kind)))
      throw stale();
    return this.transition(
      v,
      {
        title: update?.title ?? v.title,
        tasks: update?.tasks ?? v.tasks,
        state: 'draft',
        head: null,
        test: null,
        testPR: null,
        number: null,
        run: null,
        attempt: null,
        releaseRun: null,
        releaseAttempt: null,
        digest: null,
      },
      m.name,
      '编辑版本并重新送测',
    );
  }
  queue() {
    return this.list(
      "SELECT data FROM server_versions WHERE (state='testing' AND json_extract(data,'$.testPR') IS NULL) OR state='accepted' ORDER BY updated_at,id",
    ).map((v) => ({
      id: v.id,
      revision: v.revision,
      state: v.state,
      kind: v.kind,
      ref: v.ref,
      head: v.head,
      main: v.main,
      test: v.test,
      testPR: v.testPR,
      prs: v.tasks.map((t) => t.pr),
      releaseRun: v.releaseRun,
      releaseAttempt: v.releaseAttempt,
      digest: v.digest,
    }));
  }
  result(input: z.infer<typeof cloudResult>, run: number, attempt: number) {
    const v = this.get(input.id);
    if (v.head !== input.head || v.main !== input.main) throw stale();
    const sent = input.stage === 'sent';
    if (
      v.revision === input.revision + 1 &&
      (sent
        ? v.state === 'testing' && v.testPR === input.number
        : v.state === 'proposed' && v.number === input.number && v.run === run && v.attempt === attempt)
    )
      return;
    if (v.revision !== input.revision) throw stale();
    if (
      sent &&
      v.state === 'testing' &&
      !v.testPR &&
      !input.test &&
      !input.releaseRun &&
      !input.releaseAttempt &&
      !input.digest
    )
      this.transition(v, { testPR: input.number }, 'GitHub Actions', '已创建送测 PR');
    else if (
      !sent &&
      v.state === 'accepted' &&
      v.test === input.test &&
      v.digest === input.digest &&
      v.releaseRun === input.releaseRun &&
      v.releaseAttempt === input.releaseAttempt
    )
      this.transition(
        v,
        { state: 'proposed', number: input.number, run, attempt },
        'GitHub Actions',
        '原分支已通过隔离验证并提案',
      );
    else throw stale();
  }
}
