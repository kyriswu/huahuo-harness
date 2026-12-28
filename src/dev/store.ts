import type {VersionBinding} from './contracts.js';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { contextFor, type DevTask, type Status, type TaskInput } from './contracts.js';

export class TaskError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

type Row = { id: string; status: Status; createdAt: number; context: string; plan: string | null; report: string | null };
const transitions: Record<Status, Status[]> = {
  created: ['awaiting-approval', 'cancelled', 'failed'],
  'awaiting-approval': ['running', 'cancelled', 'failed'],
  running: ['completed', 'cancelled', 'failed'],
  completed: [], cancelled: [], failed: [],
};

// The task row and its audit event always commit together.
export class DevStore {
  private readonly db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS dev_tasks (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, source TEXT NOT NULL,
        context TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL,
        plan TEXT, report TEXT, UNIQUE(owner, source)
      );
      CREATE INDEX IF NOT EXISTS dev_tasks_owner ON dev_tasks(owner, created_at DESC);
      CREATE TABLE IF NOT EXISTS dev_events (
        seq INTEGER PRIMARY KEY, task_id TEXT NOT NULL, status TEXT NOT NULL,
        actor TEXT NOT NULL, at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS dev_events_task ON dev_events(task_id, seq);
    `);
  }

  close() { this.db.close(); }

  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private event(id: string, status: Status, actor: string) {
    this.db.prepare('INSERT INTO dev_events(task_id,status,actor,at) VALUES(?,?,?,?)')
      .run(id, status, actor, Date.now());
  }

  create(owner: string, input: TaskInput, source: string = randomUUID(),binding?:VersionBinding) {
    return this.transaction(() => {
      const id = randomUUID();
      const result = this.db.prepare(`INSERT INTO dev_tasks(id,owner,source,context,status,created_at)
        VALUES(?,?,?,?,'created',?) ON CONFLICT(owner,source) DO NOTHING`)
        .run(id, owner, source, JSON.stringify(contextFor(input,binding)), Date.now());
      if (result.changes) {
        this.event(id, 'created', owner);
        return { task: this.get(owner, id), inserted: true };
      }
      const prior = this.db.prepare('SELECT id FROM dev_tasks WHERE owner=? AND source=?').get(owner, source)!;
      return { task: this.get(owner, String(prior.id)), inserted: false };
    });
  }

  list(owner: string) {
    return this.db.prepare(`SELECT id, status, created_at AS createdAt, json_extract(context,'$.title') AS title
      FROM dev_tasks WHERE owner=? ORDER BY created_at DESC, rowid DESC LIMIT 100`).all(owner);
  }

  get(owner: string, id: string): DevTask {
    const row = this.db.prepare(`SELECT id,status,created_at AS createdAt,context,plan,report
      FROM dev_tasks WHERE owner=? AND id=?`).get(owner, id) as Row | undefined;
    if (!row) throw new TaskError(404, '找不到研发任务。');
    const events = this.db.prepare('SELECT status,actor,at FROM dev_events WHERE task_id=? ORDER BY seq')
      .all(id) as DevTask['events'];
    return {
      id, status: row.status, createdAt: row.createdAt, context: JSON.parse(row.context), events,
      ...(row.plan && { plan: JSON.parse(row.plan) }), ...(row.report && { report: row.report }),
    };
  }

  transition(owner: string, id: string, next: Status, details: { plan?: string[]; report?: string } = {}) {
    return this.transaction(() => {
      const current = this.get(owner, id);
      if (!transitions[current.status].includes(next)) throw new TaskError(409, '任务状态已变化，请刷新。');
      this.db.prepare(`UPDATE dev_tasks SET status=?,plan=COALESCE(?,plan),report=COALESCE(?,report)
        WHERE id=? AND owner=?`).run(next, details.plan ? JSON.stringify(details.plan) : null, details.report ?? null, id, owner);
      this.event(id, next, next === 'running' || next === 'cancelled' ? owner : 'workflow');
      return this.get(owner, id);
    });
  }
}
