import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Fact } from './verdict.js';
import type { Branch } from './explore.js';
import type { Receipt, Command } from './transport.js';
import type { Transition } from './navigation.js';
import type { Finding } from './report.js';

export type Observation = {
  frame: number; branch?: string; op: string; via?: string; rows?: Receipt['rows'];
  before?: number; route?: string; direction?:Command['direction'];
  controls?: {label:string; kind:string; selected?:boolean; disabled?:boolean}[];
  content?: boolean; visible?: string[]; icons?:string[]; fields?: {kind:string; hint?:string; value:string}[];
};

export type Mission = {
  id: string; conversation: string; goal: string; device: string; app: string;
  platform: 'android' | 'ios'; tag: string; created: number; deadline: number; version?: string;
  status: 'queued' | 'running' | 'recovering' | 'waiting' | 'stopping' | 'finished';
  reason?: string; progress: string; report?: string;
  rounds: number; actions: number; reads: number; facts: Fact[]; checks: Finding[];
  branches: Record<string, Branch>; current?: string;
  history: string[];
  visits?: Transition[]; stagnant?: number;
  baselineFrame?: number;
  observations?: Observation[];
  objective?: string;
  // A pending action is owned by its originating branch even across reconnect.
  pendingBranch?: string;
  // A single post-animation observation can close an already applied action.
  unsettled?: {before:Receipt; command:Command; frame:number; branch?:string};
  firstActionMs?: number; waitingMs?: number; waitingSince?: number; modelMs?: number; deviceMs?: number;
  failedActions: string[];
  page?: Receipt; pending?: Command; draft?: string; assistance?: 'unlock' | 'login';
  reopened?: { object: string; frame: number };
};

export function newMission(input: Pick<Mission, 'id' | 'conversation' | 'goal' | 'device' | 'app' | 'platform'>, now: number): Mission {
  const duration = /探索|看看有没有|有什么问题|随便|explore/i.test(input.goal) ? 300_000 : 120_000;
  return { ...input, tag: 'QA' + randomBytes(4).toString('hex'), created: now, deadline: now + duration,
    status: 'queued', progress: '等待测试设备', rounds: 0, actions: 0, reads: 0, facts: [], checks: [], branches: {}, history: [], failedActions: [] };
}

export class Missions {
  constructor(private db: DatabaseSync, private now: () => number = Date.now) {
    db.exec(`CREATE TABLE IF NOT EXISTS harness_goals (
      id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state TEXT NOT NULL
    )`);
  }

  load(id: string) {
    const row = this.db.prepare('SELECT revision,state FROM harness_goals WHERE id=?').get(id);
    return row && { revision: Number(row.revision), state: JSON.parse(String(row.state)) as Mission };
  }

  create(input: Pick<Mission, 'id' | 'conversation' | 'goal' | 'device' | 'app' | 'platform'>) {
    this.db.prepare('INSERT INTO harness_goals VALUES (?,0,?) ON CONFLICT DO NOTHING')
      .run(input.id, JSON.stringify(newMission(input, this.now())));
    const current = this.load(input.id)!;
    if (current.state.conversation !== input.conversation || current.state.goal !== input.goal
      || current.state.platform !== input.platform || current.state.app !== input.app || current.state.device !== input.device) throw new Error('目标与原任务不一致');
    return current;
  }

  update(id: string, revision: number, change: (state: Mission) => void) {
    const current = this.load(id);
    if (!current || current.revision !== revision || current.state.status === 'finished') return;
    const { state } = current;
    const deadline = state.deadline;
    change(state);
    state.deadline = deadline;
    if (this.now() >= deadline && state.status !== 'finished') {
      state.status = 'stopping';
      state.reason = '已到探索时限';
    }
    if (this.db.prepare('UPDATE harness_goals SET state=?, revision=revision+1 WHERE id=? AND revision=?')
      .run(JSON.stringify(state), id, revision).changes === 1) return { revision: revision + 1, state };
  }

  stop(id: string, conversation: string) {
    const current = this.load(id);
    if (!current || current.state.conversation !== conversation) return;
    return this.update(id, current.revision, state => {
      state.status = 'stopping';
      state.reason = '已停止';
    });
  }
}
