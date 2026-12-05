import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { allowsLiveNavigation, defaultHeartbeatMs, isLiveNavigationTab, handoffVisionGuidance, visualCloseLabel, visualNavigationLabels } from '../shared/protocol.js';
import type { HandoffState, Job, JobEvent, JobStep, VisualAssessment } from '../shared/protocol.js';

// A lost HTTP response can replay a stored recommendation. Once new input or a
// phone transition is accepted, an unverified action requires a fresh observation.
export function invalidatePendingVisualActions(db: DatabaseSync, runId: string) {
  db.prepare(`UPDATE harness_visual_turns SET decision='wait',label=NULL,page_index=NULL
    WHERE run_id=? AND outcome IS NULL AND (decision IN ('dismiss','navigate') OR (decision='report' AND label='pairing-button'))`).run(runId);
}

export const handoffReminderMs = 5 * 60_000;

type HandoffStep = Extract<JobStep, { action: 'handoff' }>;

function proofKey(job: Job, batchId: string | null, step: HandoffStep) {
  const scope = batchId ? ['batch', batchId] : ['run', job.runId];
  const proof = [scope, step.target, step.expectedText ?? null];
  if (step.verifyAction) {
    const start = job.steps[job.steps.findIndex(s => s.id === step.id) - 1];
    proof.push('observed-transition', step.prompt, start?.action === 'assertText' ? start.expectedText : null);
    if (start && (start.target.using !== step.target.using || start.target.value !== step.target.value)) proof.push(start.target);
  }
  return createHash('sha256').update(JSON.stringify(proof)).digest('hex');
}

type Situation = 'missing-target' | 'unexpected-alert';
type Outcome = 'target-still-missing' | 'alert-still-present' | 'screen-changed' | 'action-unavailable';
type Decision = 'wait' | 'dismiss' | 'navigate' | 'report';
type VisualSuggestion = Pick<VisualAssessment, 'decision' | 'targetText' | 'buttonLabel' | 'disposition'>;

const observedOutcomes = new Set<Outcome>(['target-still-missing', 'alert-still-present', 'screen-changed', 'action-unavailable']);
const maxRounds = 3;
const legacyReservationMs = 25_000; // A crashed worker cannot strand the round.

type TurnReservation = { state: 'reserved'; token: string } | { state: 'decided'; suggestion: VisualAssessment } |
  { state: 'in-flight' } | { state: 'conflict' };
type Turn = { id: number; round: number; batch_id: string | null; situation: Situation; decision: Decision | null;
  label: string | null; page_index: number | null; outcome: string | null; digest: string; reserved_until: number; review_reason: string | null };

function replaySuggestion(turn: Turn, job: Job): VisualAssessment | undefined {
  const reason = '恢复同一次请求的已保存建议。';
  if (turn.decision === 'navigate') {
    const targetText = turn.label ?? (turn.page_index === null ? undefined : job.recovery.navigationLabels?.[turn.page_index]);
    if (targetText) return { decision: 'navigate', targetText, reason };
  } else if (turn.decision === 'dismiss') {
    if (turn.label) return { decision: 'dismiss', buttonLabel: turn.label, reason };
  } else if (turn.decision === 'report' && turn.label === 'assertion-review' && turn.review_reason) {
    return { decision: 'report', disposition: 'assertion-review', reason: turn.review_reason };
  } else if (turn.decision === 'report' && (turn.label === 'needs-review' || turn.label === 'pairing-button')) {
    return { decision: 'report', disposition: turn.label, reason };
  } else if (turn.decision) {
    return { decision: turn.decision, reason };
  }
}

export function initializeVisualMemory(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS harness_handoff_vision (
      request_id TEXT NOT NULL, revision INTEGER NOT NULL, digest TEXT NOT NULL, captured_at INTEGER NOT NULL, page_index INTEGER, cue TEXT,
      PRIMARY KEY(request_id,revision,digest)
    );
    CREATE TABLE IF NOT EXISTS harness_visual_turns (
      id INTEGER PRIMARY KEY, run_id TEXT NOT NULL, step_id TEXT NOT NULL, round INTEGER NOT NULL,
      batch_id TEXT, situation TEXT NOT NULL, decision TEXT, label TEXT, outcome TEXT, page_index INTEGER,
      digest TEXT NOT NULL, token TEXT, reserved_until INTEGER NOT NULL, review_reason TEXT, review_screenshot TEXT,
      UNIQUE (run_id,step_id,round)
    );
    CREATE INDEX IF NOT EXISTS harness_visual_thread ON harness_visual_turns(run_id,id DESC);
    CREATE INDEX IF NOT EXISTS harness_visual_verified_batch ON harness_visual_turns(batch_id,id DESC)
      WHERE batch_id IS NOT NULL AND outcome='verified';
  `);
  const columns = () => new Set(db.prepare('PRAGMA table_info(harness_visual_turns)').all().map(({ name }) => name));
  if (columns().has('review_screenshot')) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    const present = columns();
    for (const name of ['review_reason', 'review_screenshot']) {
      if (!present.has(name)) db.exec(`ALTER TABLE harness_visual_turns ADD COLUMN ${name} TEXT`);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function readHandoffVisionGuidance(db: DatabaseSync, requestId: string, revision = 0): string | undefined {
  const cue = db.prepare(`
    SELECT cue FROM harness_handoff_vision WHERE request_id=? AND revision=? AND cue IS NOT NULL ORDER BY captured_at DESC LIMIT 1
  `).get(requestId, revision)?.cue;
  if (typeof cue === 'string' && cue !== 'wait' && Object.hasOwn(handoffVisionGuidance, cue)) {
    return handoffVisionGuidance[cue as keyof typeof handoffVisionGuidance];
  }
}

// Called inside the same SQLite transaction that accepts this exact success event.
export function verifyVisualReceipt(db: DatabaseSync, runId: string, stepId: string, round: number) {
  db.prepare(`
    UPDATE harness_visual_turns SET outcome='verified'
    WHERE run_id=? AND step_id=? AND round=? AND outcome IS NULL AND decision IN ('wait','dismiss','navigate')
      AND NOT EXISTS (SELECT 1 FROM harness_visual_turns WHERE run_id=? AND step_id=? AND round>?)
  `).run(runId, stepId, round, runId, stepId, round);
}

export class HarnessCaseMemory {
  private readonly db: DatabaseSync;

  constructor(path: string, private readonly now = Date.now) {
    this.db = new DatabaseSync(path, { timeout: 5_000 });
    initializeVisualMemory(this.db);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS harness_verified_handoffs (
        request_id TEXT PRIMARY KEY, app_id TEXT NOT NULL, platform TEXT NOT NULL, case_id TEXT NOT NULL,
        case_version TEXT NOT NULL, policy_version TEXT NOT NULL, proof TEXT NOT NULL, observed_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS harness_handoff_memory_scope ON harness_verified_handoffs (app_id,platform,policy_version,proof,observed_at);
      CREATE TABLE IF NOT EXISTS harness_handoff_notices (
        request_id TEXT PRIMARY KEY, next_attempt_at INTEGER NOT NULL, sent_at INTEGER
      );
    `);
  }

  rememberHandoff(job: Job, step: HandoffStep, requestId: string, batchId: string | null = null, source?: JobEvent['completionSource']) {
    if (step.verifyAction && source !== 'observed-transition') return;
    this.db.prepare(`
      INSERT INTO harness_verified_handoffs (request_id,app_id,platform,case_id,case_version,policy_version,proof,observed_at)
      VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(request_id) DO UPDATE SET proof=excluded.proof WHERE proof<>excluded.proof
    `).run(requestId, job.appId, job.platform, job.caseId, job.caseVersion, job.policyVersion, proofKey(job, batchId, step), Date.now());
  }

  // At most three different screens per accepted human recheck. A replay consumes no
  // inference and never returns a navigation command for the second time.
  reserveHandoffFrame(requestId: string, revision: number, digest: string, capturedAt: number, maxFrames: number) {
    return this.db.prepare(`
      INSERT OR IGNORE INTO harness_handoff_vision(request_id,revision,digest,captured_at)
      SELECT ?,?,?,? WHERE (SELECT count(*) FROM harness_handoff_vision WHERE request_id=? AND revision=?) < ?
        AND NOT EXISTS (SELECT 1 FROM harness_handoff_vision WHERE request_id=? AND captured_at>=?)
    `).run(requestId, revision, digest, capturedAt, requestId, revision, maxFrames, requestId, capturedAt).changes === 1;
  }

  handoffSuggestions(requestId: string, pages: readonly string[]) {
    const rows = this.db.prepare(`SELECT cue,page_index FROM harness_handoff_vision WHERE request_id=? AND cue IS NOT NULL
      ORDER BY captured_at DESC LIMIT 5`).all(requestId);
    return rows.reverse().flatMap(row => {
      if (typeof row.cue !== 'string' || !Object.hasOwn(handoffVisionGuidance, row.cue)) return [];
      const page = typeof row.page_index === 'number' ? pages[row.page_index] : undefined;
      return [{ cue: row.cue, ...(page && { suggestedPage: page }) }];
    });
  }

  latestHandoffGuidance(requestId: string, revision = 0) {
    return readHandoffVisionGuidance(this.db, requestId, revision);
  }

  finishHandoffFrame(requestId: string, revision: number, digest: string, cue: keyof typeof handoffVisionGuidance, pageIndex?: number) {
    return this.db.prepare(`
      UPDATE harness_handoff_vision SET cue=?,page_index=?
      WHERE request_id=? AND revision=? AND digest=?
        AND captured_at=(SELECT max(captured_at) FROM harness_handoff_vision WHERE request_id=?)
        AND NOT EXISTS (SELECT 1 FROM harness_handoff_vision WHERE request_id=? AND revision=? AND page_index=?)
    `).run(cue, pageIndex ?? null, requestId, revision, digest, requestId, requestId, revision, pageIndex ?? null).changes === 1;
  }

  reserveVisualTurn(job: Job, stepId: string, round: number, previousOutcome: Outcome | undefined,
    batchId: string | null, kind: Situation, digest: string, reservationMs = legacyReservationMs): TurnReservation {
    if (!Number.isInteger(round) || round < 1 || round > maxRounds || !job.steps.some(step => step.id === stepId)
        || !/^[a-f0-9]{64}$/.test(digest)
        || (round === 1 ? previousOutcome !== undefined : !previousOutcome || !observedOutcomes.has(previousOutcome))) {
      return { state: 'conflict' };
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.db.prepare(`
        SELECT id,round,batch_id,situation,decision,label,outcome,page_index,digest,reserved_until,review_reason
        FROM harness_visual_turns WHERE run_id=? AND step_id=? ORDER BY round DESC LIMIT 1
      `).get(job.runId, stepId) as Turn | undefined;
      const now = this.now();
      let result: TurnReservation = { state: 'conflict' };
      if (current && current.round === round && current.batch_id === batchId && current.outcome === null &&
          current.situation === kind && current.digest === digest) {
        if (current.decision) {
          const suggestion = replaySuggestion(current, job);
          if (suggestion) result = { state: 'decided', suggestion };
        } else if (current.reserved_until > now) {
          result = { state: 'in-flight' };
        } else {
          const token = randomUUID();
          this.db.prepare('UPDATE harness_visual_turns SET token=?, reserved_until=? WHERE id=?')
            .run(token, now + reservationMs, current.id);
          result = { state: 'reserved', token };
        }
      } else if (current ? round === current.round + 1 && current.batch_id === batchId && current.outcome === null
          && current.decision !== 'report' && (current.decision !== null || (previousOutcome === 'action-unavailable' && current.reserved_until <= now))
          : round === 1) {
        if (current && previousOutcome) {
          this.db.prepare('UPDATE harness_visual_turns SET outcome=?,token=NULL WHERE id=?').run(previousOutcome, current.id);
        }
        const token = randomUUID();
        this.db.prepare(`
          INSERT INTO harness_visual_turns(run_id,step_id,round,batch_id,situation,digest,token,reserved_until) VALUES (?,?,?,?,?,?,?,?)
        `).run(job.runId, stepId, round, batchId, kind, digest, token, now + reservationMs);
        result = { state: 'reserved', token };
      }
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  releaseVisualReservation(job: Job, stepId: string, round: number, token: string) {
    // Keep the receipt for the preceding observation and this round's fingerprint on a temporary provider error.
    return this.db.prepare(`
      UPDATE harness_visual_turns SET token=NULL,reserved_until=0
      WHERE run_id=? AND step_id=? AND round=? AND decision IS NULL AND outcome IS NULL AND token=?
    `).run(job.runId, stepId, round, token).changes === 1;
  }

  finishVisualTurn(job: Job, stepId: string, round: number, suggestion: VisualSuggestion, token: string,
    review?: { reason: string; screenshot?: string }) {
    // Only a reviewed assertion keeps evidence for its operator request.
    if (suggestion.disposition !== 'assertion-review') review = undefined;
    const { decision, targetText, buttonLabel } = suggestion;
    const step = job.steps.find(item => item.id === stepId);
    const publicRoute = targetText && (visualNavigationLabels.some(known => known === targetText) ||
      (step && allowsLiveNavigation(job, step) && isLiveNavigationTab(targetText)));
    const label = decision === 'navigate' && publicRoute ? targetText
      : decision === 'dismiss' && buttonLabel && visualCloseLabel(buttonLabel) ? buttonLabel
      : decision === 'report' ? suggestion.disposition : null;
    const index = decision === 'navigate' && !label && targetText ? job.recovery.navigationLabels?.indexOf(targetText) : undefined;
    return this.db.prepare(`
      UPDATE harness_visual_turns SET decision=?,label=?,page_index=?,token=NULL,review_reason=?,review_screenshot=?
      WHERE run_id=? AND step_id=? AND round=? AND decision IS NULL AND outcome IS NULL AND token=? AND reserved_until>?
    `).run(decision, label ?? null, index !== undefined && index >= 0 ? index : null,
      review?.reason ?? null, review?.screenshot ?? null, job.runId, stepId, round, token, this.now()).changes === 1;
  }

  context(job: Job, stepId: string, events: JobEvent[], batchId: string | null = null) {
    const stepIndex = job.steps.findIndex(({ id }) => id === stepId);
    const nextSteps = job.steps.slice(stepIndex + 1, stepIndex + 3);
    const verified = this.db.prepare(`
      SELECT case_id,case_version FROM harness_verified_handoffs
      WHERE app_id=? AND platform=? AND policy_version=? AND proof=?
      ORDER BY observed_at DESC LIMIT 20
    `);
    // Previous releases stored an unscoped proof hash. Its authoritative handoff record retains the run ID.
    const hasHandoffs = nextSteps.some(step => step.action === 'handoff') &&
      this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='harness_batch_entries'").get();
    const legacyScope = batchId
      ? 'h.run_id IN (SELECT run_id FROM harness_batch_entries WHERE batch_id=?)'
      : 'h.run_id=?';
    const legacy = hasHandoffs && this.db.prepare(`
      SELECT m.case_id,m.case_version FROM harness_handoffs h CROSS JOIN harness_verified_handoffs m ON m.request_id=h.request_id
      WHERE ${legacyScope} AND h.state='completed' AND m.app_id=? AND m.platform=? AND m.policy_version=? AND m.proof=? LIMIT 20
    `);
    return {
      runId: job.runId, caseId: job.caseId, caseVersion: job.caseVersion,
      // A run is one concrete execution, including if another run reuses the exact same case and version.
      visualTurns: this.db.prepare(`
        SELECT step_id AS stepId,round,situation,decision,label,outcome FROM harness_visual_turns
        WHERE run_id=? ORDER BY id DESC LIMIT 12
      `).all(job.runId).reverse(),
      batchVerified: batchId ? this.db.prepare(`
        SELECT situation,decision,label FROM harness_visual_turns
        WHERE batch_id=? AND run_id<>? AND outcome='verified' ORDER BY id DESC LIMIT 6
      `).all(batchId, job.runId) : [],
      recentSteps: events.slice(-12).map(({ kind, stepId: id }) => ({ kind, id })),
      upcoming: nextSteps.map((step) => {
        const history = step.action === 'handoff'
          ? verified.all(job.appId, job.platform, job.policyVersion, proofKey(job, batchId, step)) as { case_id: string; case_version: string }[]
          : [];
        if (legacy && step.action === 'handoff' && !step.verifyAction) {
          const oldProof = createHash('sha256').update(JSON.stringify([step.target, step.expectedText ?? null])).digest('hex');
          history.push(...legacy.all(batchId ?? job.runId, job.appId, job.platform, job.policyVersion, oldProof) as typeof history);
        }
        return {
          id: step.id, action: step.action,
          ...(history.length ? {
            previouslyVerifiedInThisCaseVersion: history.some(({ case_id, case_version }) => case_id === job.caseId && case_version === job.caseVersion),
            previouslyVerifiedInAnotherCase: history.some(({ case_id }) => case_id !== job.caseId),
          } : {}),
        };
      }),
    };
  }

  claimNotice(requestId: string, now = Date.now()) {
    return this.db.prepare(`
      INSERT INTO harness_handoff_notices (request_id,next_attempt_at) VALUES (?,?)
      ON CONFLICT (request_id) DO UPDATE SET next_attempt_at=excluded.next_attempt_at
      WHERE sent_at IS NULL AND next_attempt_at <= ?
    `).run(requestId, now + 60_000, now).changes === 1;
  }

  // Check the durable request again after any asynchronous bot-token exchange.
  handoffNoticeCurrent(handoff: HandoffState, now = this.now()): boolean {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM harness_handoffs h JOIN harness_runs r ON r.run_id=h.run_id
      JOIN harness_verified_device_observations d ON d.node_id=r.node_id AND d.hardware_hash=h.hardware_hash AND d.connection_id=r.assigned_connection_id
      WHERE h.request_id=? AND h.state='waiting' AND h.expires_at>? AND r.status='running' AND r.lease_expires_at>?
        AND d.connection='connected' AND d.last_seen_at>?
        AND h.recheck_revision=? AND h.reminder_count=?
        AND ((h.reminder_count=0 AND h.reply_json IS NULL AND h.recheck_revision=0
          AND NOT EXISTS(SELECT 1 FROM harness_handoff_observations o WHERE o.request_id=h.request_id))
          OR (h.reminder_count>0 AND h.last_progress_at<h.last_reminder_at
          AND COALESCE(json_extract(h.reply_json,'$.decision'),'')<>'blocked'))
    `).get(handoff.requestId, now, now, now - defaultHeartbeatMs, handoff.recheckRevision ?? 0, handoff.reminderCount ?? 0));
  }

  claimHandoffNotice(handoff: HandoffState, now = this.now()): 'initial' | 'reminder' | undefined {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!this.handoffNoticeCurrent(handoff, now)) return;
      const ordinal = handoff.reminderCount ?? 0;
      if (ordinal === 0) return this.claimNotice(handoff.requestId, now) ? 'initial' : undefined;
      // One external attempt per reminder even if the transport lost its acknowledgement.
      const result = this.db.prepare(`
        INSERT OR IGNORE INTO harness_handoff_notices(request_id,next_attempt_at)
        SELECT ?,? WHERE NOT EXISTS (
          SELECT 1 FROM harness_handoff_notices WHERE request_id=? AND COALESCE(sent_at,next_attempt_at-60000)>?
        )
      `).run(handoff.requestId + '/reminder/' + ordinal, now, handoff.requestId, now - handoffReminderMs);
      if (result.changes === 1) return 'reminder';
    } finally {
      this.db.exec('COMMIT');
    }
  }

  markNoticeSent(requestId: string, now = Date.now()) {
    this.db.prepare('UPDATE harness_handoff_notices SET sent_at=? WHERE request_id=?')
      .run(now, requestId);
  }

  close() { this.db.close(); }
}
