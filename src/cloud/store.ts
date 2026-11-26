import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { Batch, DeviceReport, Job, JobEvent, JobResult, Platform } from '../shared/protocol.js';

type RunStatus = 'queued' | 'running' | 'completed' | 'interrupted';
type DeviceStatus = DeviceReport['connection'] | DeviceReport['readiness'] | 'busy';
type InterruptionReason = 'lease-expired' | 'device-unreachable';
const preparationLifetimeMs = 5 * 60_000;
const recentEventLimit = 12;

export interface DevicePreparation {
  deviceId: string;
  requestId: string;
}

export interface DeviceState extends DeviceReport {
  nodeId: string;
  lastSeenAt: number;
  quarantined: boolean;
  status: Exclude<DeviceStatus, 'connected'>;
  preparationPending?: boolean;
  businessReviewPending?: boolean;
  canPrepare?: boolean;
}

export interface RunSummary {
  job: Job;
  status: RunStatus;
  createdAt: number;
  updatedAt: number;
  nodeId?: string;
  deviceId?: string;
  leaseExpiresAt?: number;
  interruptionReason?: InterruptionReason;
  result?: JobResult;
}

export interface RunRecord extends RunSummary {
  events: JobEvent[];
}

export interface BatchSummary {
  batchId: string;
  deviceId: string;
  title: string;
  platform: Platform;
  createdAt: number;
  status: 'queued' | 'running' | 'completed' | 'needs-review';
  total: number;
  finished: number;
}

export interface BatchRecord extends BatchSummary {
  runs: RunSummary[];
  cases: Array<{ case: Batch['cases'][number]; run: RunSummary | null; recoveryEvents?: JobEvent[] }>;
}

export interface Claim {
  job: Job;
  deviceId: string;
  leaseToken: string;
  leaseExpiresAt: number;
}

type StoreOptions = { leaseMs?: number; heartbeatMs?: number; now?: () => number };

type RunRow = {
  run_id: string;
  job_json: string;
  status: RunStatus;
  created_at: number;
  updated_at: number;
  node_id: string | null;
  assigned_device_id: string | null;
  lease_token: string | null;
  lease_expires_at: number | null;
  interruption_reason: InterruptionReason | null;
  result_json: string | null;
};

type DeviceRow = {
  node_id: string;
  last_seen_at: number;
  report_json: string;
  connection: DeviceReport['connection'];
  readiness: DeviceReport['readiness'];
  quarantine: number;
  busy: number;
  running: number;
  review_pending: number;
  preparation_pending: number;
};

type BatchRow = {
  batch_id: string;
  batch_json: string;
  created_at: number;
  started_at: number | null;
};

type BatchEntryRow = {
  position: number;
} & (RunRow | { run_id: null });

type EventRow = { event_json: string };

export class StoreConflict extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StoreConflict';
  }
}

function encodePayload(payload: Batch | Job | JobEvent | JobResult): string {
  return JSON.stringify(payload, (_key: string, value: unknown) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
    const entries = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(entries).sort().map((key) => [key, entries[key]]));
  });
}

function readSummary(row: RunRow, includeEvidence = false): RunSummary {
  const result = row.result_json === null ? undefined : JSON.parse(row.result_json) as JobResult;
  if (result && !includeEvidence) delete result.screenshot;
  return {
    job: JSON.parse(row.job_json) as Job,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.node_id === null ? {} : { nodeId: row.node_id }),
    ...(row.assigned_device_id === null ? {} : { deviceId: row.assigned_device_id }),
    ...(row.lease_expires_at === null ? {} : { leaseExpiresAt: row.lease_expires_at }),
    ...(row.interruption_reason === null ? {} : { interruptionReason: row.interruption_reason }),
    ...(result ? { result } : {}),
  };
}

export class HarnessStore {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly leaseMs: number;
  private readonly heartbeatMs: number;

  constructor(path: string, { leaseMs = 30_000, heartbeatMs = 45_000, now = Date.now }: StoreOptions = {}) {
    if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0 || !Number.isSafeInteger(heartbeatMs) || heartbeatMs <= 0) {
      throw new RangeError('Lease and heartbeat durations must be positive integer milliseconds');
    }
    this.now = now;
    this.leaseMs = leaseMs;
    this.heartbeatMs = heartbeatMs;
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS harness_devices (
        node_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        connection TEXT NOT NULL,
        readiness TEXT NOT NULL,
        report_json TEXT NOT NULL,
        last_seen_at INTEGER NOT NULL,
        quarantine INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (node_id, device_id)
      );
      CREATE TABLE IF NOT EXISTS harness_device_preparations (
        node_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (node_id, device_id)
      );
      CREATE TABLE IF NOT EXISTS harness_runs (
        queue_position INTEGER PRIMARY KEY,
        run_id TEXT NOT NULL UNIQUE,
        job_json TEXT NOT NULL,
        platform TEXT NOT NULL,
        requested_device_id TEXT,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        node_id TEXT,
        assigned_device_id TEXT,
        lease_token TEXT,
        lease_expires_at INTEGER,
        interruption_reason TEXT,
        result_json TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS harness_device_lease
        ON harness_runs (node_id, assigned_device_id) WHERE status = 'running';
      CREATE INDEX IF NOT EXISTS harness_run_queue ON harness_runs (status, queue_position);
      CREATE TABLE IF NOT EXISTS harness_events (
        run_id TEXT NOT NULL REFERENCES harness_runs (run_id),
        sequence INTEGER NOT NULL,
        event_json TEXT NOT NULL,
        PRIMARY KEY (run_id, sequence)
      );
      CREATE TABLE IF NOT EXISTS harness_batches (
        batch_id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        batch_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        started_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS harness_batches_by_device ON harness_batches (device_id, started_at);
      CREATE TABLE IF NOT EXISTS harness_batch_entries (
        batch_id TEXT NOT NULL REFERENCES harness_batches (batch_id),
        position INTEGER NOT NULL,
        run_id TEXT UNIQUE REFERENCES harness_runs (run_id),
        review_state TEXT NOT NULL DEFAULT 'clear',
        PRIMARY KEY (batch_id, position)
      );
      CREATE VIEW IF NOT EXISTS harness_pending_batch_entries AS
        SELECT entry.batch_id, entry.position
        FROM harness_batch_entries entry JOIN harness_runs run ON run.run_id = entry.run_id
        WHERE run.status IN ('queued', 'running') OR entry.review_state = 'required';
      CREATE VIEW IF NOT EXISTS harness_device_review_holds AS
        SELECT run.node_id, run.assigned_device_id AS device_id
        FROM harness_batch_entries entry JOIN harness_runs run ON run.run_id = entry.run_id
        WHERE entry.review_state = 'required';
    `);
  }

  close(): void {
    this.db.close();
  }

  enqueue(job: Job): void {
    this.transact(() => this.insertJob(job, this.now()));
  }

  enqueueBatch(batch: Batch): void {
    this.transact(() => {
      const encoded = encodePayload(batch);
      const existing = this.db.prepare('SELECT batch_json FROM harness_batches WHERE batch_id = ?').get(batch.batchId);
      if (existing) {
        if (existing.batch_json !== encoded) throw new StoreConflict('This batch ID is already bound to a different batch');
        return;
      }

      const now = this.now();
      this.db.prepare(`
        INSERT INTO harness_batches (batch_id, device_id, batch_json, created_at) VALUES (?, ?, ?, ?)
      `).run(batch.batchId, batch.deviceId, encoded, now);
      const insertEntry = this.db.prepare(`
        INSERT INTO harness_batch_entries (batch_id, position, run_id) VALUES (?, ?, ?)
      `);
      for (const [position, testCase] of batch.cases.entries()) {
        const runId = testCase.beforeRunIssue || !testCase.steps.length ? null : randomUUID();
        if (runId) {
          this.insertJob({
            runId,
            platform: batch.platform,
            deviceId: batch.deviceId,
            appId: batch.appId,
            caseId: testCase.caseId,
            caseVersion: testCase.caseVersion,
            policyVersion: testCase.policyVersion,
            steps: testCase.steps,
            recovery: testCase.recovery,
          }, now);
        }
        insertEntry.run(batch.batchId, position, runId);
      }
    });
  }

  listBatches(): BatchSummary[] {
    return this.transact(() => {
      this.interruptExpiredRuns(this.now());
      const rows = this.db.prepare('SELECT * FROM harness_batches ORDER BY rowid DESC').all() as BatchRow[];
      return rows.map((row) => this.readBatchSummary(row));
    });
  }

  getBatch(batchId: string, { includeRecoveryEvents = false } = {}): BatchRecord | null {
    return this.transact(() => {
      this.interruptExpiredRuns(this.now());
      const row = this.db.prepare('SELECT * FROM harness_batches WHERE batch_id = ?').get(batchId) as BatchRow | undefined;
      if (!row) return null;

      const batch = JSON.parse(row.batch_json) as Batch;
      const entries = this.db.prepare(`
        SELECT entry.position, run.* FROM harness_batch_entries entry
        LEFT JOIN harness_runs run ON run.run_id = entry.run_id
        WHERE entry.batch_id = ? ORDER BY entry.position
      `).all(batchId) as BatchEntryRow[];
      const recoveryEvents = includeRecoveryEvents ? this.db.prepare(`
        SELECT event_json FROM harness_events WHERE run_id = ?
          AND json_extract(event_json, '$.kind') IN ('recovery', 'warning')
        ORDER BY sequence DESC LIMIT ?
      `) : undefined;
      const cases = entries.map((entry) => ({
        case: batch.cases[entry.position],
        run: entry.run_id === null ? null : readSummary(entry),
        ...(recoveryEvents && entry.run_id !== null ? {
          recoveryEvents: (recoveryEvents.all(entry.run_id, recentEventLimit) as EventRow[])
            .reverse().map(({ event_json }) => JSON.parse(event_json) as JobEvent),
        } : {}),
      }));
      return {
        ...this.readBatchSummary(row, batch),
        runs: cases.flatMap(({ run }) => run ? [run] : []),
        cases,
      };
    });
  }

  getRecentBatchEvents(batchId: string): { position: number; event: JobEvent }[] {
    const rows = this.db.prepare(`
      SELECT entry.position, event.event_json FROM harness_batch_entries entry
      JOIN harness_events event ON event.run_id = entry.run_id
      WHERE entry.batch_id = ? ORDER BY entry.position DESC, event.sequence DESC LIMIT ?
    `).all(batchId, recentEventLimit) as (EventRow & { position: number })[];
    return rows.reverse().map(({ position, event_json }) => ({ position, event: JSON.parse(event_json) as JobEvent }));
  }

  batchForRun(runId: string): string | null {
    const entry = this.db.prepare('SELECT batch_id FROM harness_batch_entries WHERE run_id = ?')
      .get(runId) as { batch_id: string } | undefined;
    return entry?.batch_id ?? null;
  }

  resolveBatch(batchId: string): boolean {
    return this.transact(() => {
      this.interruptExpiredRuns(this.now());
      return this.db.prepare(`
        UPDATE harness_batch_entries SET review_state = 'acknowledged'
        WHERE batch_id = ? AND review_state = 'required'
      `).run(batchId).changes > 0;
    });
  }

  acknowledgedReviews(nodeId: string, runIds: string[]) {
    const query = this.db.prepare(`
      SELECT 1 FROM harness_batch_entries entry JOIN harness_runs run ON run.run_id = entry.run_id
      WHERE run.run_id = ? AND run.node_id = ? AND entry.review_state = 'acknowledged'
    `);
    return runIds.filter((runId) => query.get(runId, nodeId) !== undefined);
  }

  requestDevicePreparation(nodeId: string, deviceId: string): DevicePreparation | null {
    return this.transact(() => {
      const now = this.now();
      this.interruptExpiredRuns(now);
      const device = this.db.prepare(`
        SELECT device.connection, device.last_seen_at, EXISTS (
          SELECT 1 FROM harness_runs run WHERE run.status = 'running'
            AND run.node_id = device.node_id AND run.assigned_device_id = device.device_id
        ) AS running, EXISTS (
          SELECT 1 FROM harness_device_review_holds review
          WHERE review.node_id = device.node_id AND review.device_id = device.device_id
        ) AS review_pending
        FROM harness_devices device WHERE device.node_id = ? AND device.device_id = ?
      `).get(nodeId, deviceId) as Pick<DeviceRow, 'connection' | 'last_seen_at' | 'running' | 'review_pending'> | undefined;
      if (!device) return null;
      if (device.connection !== 'connected' || device.last_seen_at <= now - this.heartbeatMs) {
        throw new StoreConflict('Device is not currently connected');
      }
      if (device.running) throw new StoreConflict('Device is running a task');
      if (device.review_pending) throw new StoreConflict('Device is awaiting business review');

      const existing = this.db.prepare(`
        SELECT request_id FROM harness_device_preparations WHERE node_id = ? AND device_id = ?
      `).get(nodeId, deviceId) as { request_id: string } | undefined;
      if (existing) return { deviceId, requestId: existing.request_id };

      const requestId = randomUUID();
      this.db.prepare(`
        INSERT INTO harness_device_preparations (node_id, device_id, request_id, expires_at) VALUES (?, ?, ?, ?)
      `).run(nodeId, deviceId, requestId, now + preparationLifetimeMs);
      return { deviceId, requestId };
    });
  }

  heartbeat(nodeId: string, reports: DeviceReport[], preparedRequests: DevicePreparation[] = []): DevicePreparation[] {
    const reportedIds = new Set(reports.map(({ id }) => id));
    if (reportedIds.size !== reports.length) throw new StoreConflict('Duplicate device in heartbeat');

    return this.transact(() => {
      const now = this.now();
      this.interruptExpiredRuns(now);
      const known = this.db.prepare('SELECT device_id FROM harness_devices WHERE node_id = ?').all(nodeId) as { device_id: string }[];
      const removeMissing = this.db.prepare(`
        UPDATE harness_devices SET connection = 'offline', readiness = 'unverified', quarantine = 1
        WHERE node_id = ? AND device_id = ? AND connection <> 'offline'
      `);
      for (const { device_id } of known) {
        if (!reportedIds.has(device_id)) removeMissing.run(nodeId, device_id);
      }

      // A cached ready heartbeat cannot end quarantine. The runner must report
      // a connected, unverified device before a later probe can mark it ready.
      const upsertDevice = this.db.prepare(`
        INSERT INTO harness_devices (node_id, device_id, platform, connection, readiness, report_json, last_seen_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (node_id, device_id) DO UPDATE SET
          platform = excluded.platform,
          connection = excluded.connection,
          readiness = excluded.readiness,
          report_json = excluded.report_json,
          last_seen_at = excluded.last_seen_at,
          quarantine = CASE
            WHEN harness_devices.connection = 'connected' AND excluded.connection <> 'connected' THEN 1
            WHEN harness_devices.quarantine = 0 THEN 0
            WHEN excluded.connection <> 'connected' OR excluded.readiness = 'blocked' THEN 1
            WHEN excluded.readiness = 'unverified' THEN 2
            WHEN harness_devices.quarantine = 2 AND excluded.readiness = 'ready' THEN 0
            ELSE harness_devices.quarantine
          END
      `);
      for (const report of reports) {
        upsertDevice.run(nodeId, report.id, report.platform, report.connection, report.readiness, JSON.stringify(report), now);
      }
      this.interruptExpiredRuns(now);

      const acknowledge = this.db.prepare(`
        DELETE FROM harness_device_preparations WHERE node_id = ? AND device_id = ? AND request_id = ?
      `);
      for (const { deviceId, requestId } of preparedRequests) acknowledge.run(nodeId, deviceId, requestId);

      return this.db.prepare(`
        SELECT device_id AS deviceId, request_id AS requestId FROM harness_device_preparations
        WHERE node_id = ? ORDER BY expires_at, device_id
      `).all(nodeId).map(({ deviceId, requestId }) => ({ deviceId: deviceId as string, requestId: requestId as string }));
    });
  }

  listDevices(): DeviceState[] {
    return this.transact(() => {
      const now = this.now();
      this.interruptExpiredRuns(now);
      const rows = this.db.prepare(`
        SELECT device.*, EXISTS (
          SELECT 1 FROM harness_runs run
          WHERE run.status = 'running' AND run.node_id = device.node_id AND run.assigned_device_id = device.device_id
        ) AS running, EXISTS (
          SELECT 1 FROM harness_batches batch
          JOIN harness_pending_batch_entries pending ON pending.batch_id = batch.batch_id
          WHERE batch.device_id = device.device_id AND batch.started_at IS NOT NULL
        ) AS busy, EXISTS (
          SELECT 1 FROM harness_device_review_holds review
          WHERE review.node_id = device.node_id AND review.device_id = device.device_id
        ) AS review_pending, EXISTS (
          SELECT 1 FROM harness_device_preparations preparation
          WHERE preparation.node_id = device.node_id AND preparation.device_id = device.device_id
        ) AS preparation_pending
        FROM harness_devices device ORDER BY device.node_id, device.device_id
      `).all() as DeviceRow[];

      return rows.map((row) => {
        const report = JSON.parse(row.report_json) as DeviceReport;
        const connection = row.last_seen_at <= now - this.heartbeatMs ? 'offline' : row.connection;
        const readiness = row.quarantine && row.readiness === 'ready' ? 'unverified' : row.readiness;
        const busy = row.running || row.busy || row.preparation_pending;
        const canPrepare = connection === 'connected' && !row.running && !row.review_pending && !row.preparation_pending;
        return {
          ...report,
          connection,
          readiness,
          nodeId: row.node_id,
          lastSeenAt: row.last_seen_at,
          quarantined: row.quarantine !== 0,
          status: connection === 'connected' ? (busy ? 'busy' : readiness) : connection,
          ...(row.preparation_pending ? { preparationPending: true } : {}),
          ...(row.review_pending ? { businessReviewPending: true } : {}),
          ...(canPrepare ? { canPrepare: true } : {}),
        };
      });
    });
  }

  claim(nodeId: string): Claim | null {
    return this.transact(() => {
      const now = this.now();
      this.interruptExpiredRuns(now);
      const assignment = this.db.prepare(`
        SELECT run.run_id, run.job_json, device.device_id, entry.batch_id
        FROM harness_runs run JOIN harness_devices device ON device.platform = run.platform
        LEFT JOIN harness_batch_entries entry ON entry.run_id = run.run_id
        WHERE run.status = 'queued' AND device.node_id = ? AND device.last_seen_at > ?
          AND device.connection = 'connected' AND device.readiness = 'ready' AND device.quarantine = 0
          AND (run.requested_device_id IS NULL OR run.requested_device_id = device.device_id)
          AND NOT EXISTS (
            SELECT 1 FROM harness_device_preparations preparation
            WHERE preparation.node_id = device.node_id AND preparation.device_id = device.device_id
          )
          AND NOT EXISTS (
            SELECT 1 FROM harness_runs active
            WHERE active.status = 'running' AND active.node_id = device.node_id AND active.assigned_device_id = device.device_id
          )
          AND NOT EXISTS (
            SELECT 1 FROM harness_pending_batch_entries previous
            WHERE previous.batch_id = entry.batch_id AND previous.position < entry.position
          )
          AND NOT EXISTS (
            SELECT 1 FROM harness_batches reserved
            JOIN harness_pending_batch_entries pending ON pending.batch_id = reserved.batch_id
            WHERE reserved.device_id = device.device_id AND reserved.started_at IS NOT NULL
              AND reserved.batch_id IS NOT entry.batch_id
          )
        ORDER BY run.queue_position, device.device_id LIMIT 1
      `).get(nodeId, now - this.heartbeatMs) as {
        run_id: string; job_json: string; device_id: string; batch_id: string | null;
      } | undefined;
      if (!assignment) return null;

      const leaseToken = randomUUID();
      const leaseExpiresAt = now + this.leaseMs;
      this.db.prepare(`
        UPDATE harness_runs SET status = 'running', node_id = ?, assigned_device_id = ?,
          lease_token = ?, lease_expires_at = ?, updated_at = ? WHERE run_id = ?
      `).run(nodeId, assignment.device_id, leaseToken, leaseExpiresAt, now, assignment.run_id);
      if (assignment.batch_id) {
        this.db.prepare('UPDATE harness_batches SET started_at = ? WHERE batch_id = ? AND started_at IS NULL')
          .run(now, assignment.batch_id);
      }
      return { job: JSON.parse(assignment.job_json) as Job, deviceId: assignment.device_id, leaseToken, leaseExpiresAt };
    });
  }

  activeJob(nodeId: string, runId: string, leaseToken: string): Job | null {
    return this.transact(() => {
      this.interruptExpiredRuns(this.now());
      const row = this.ownedRun(nodeId, runId, leaseToken);
      return row?.status === 'running' ? JSON.parse(row.job_json) as Job : null;
    });
  }

  renew(nodeId: string, runId: string, leaseToken: string): { leaseExpiresAt: number } | null {
    return this.transact(() => {
      const now = this.now();
      this.interruptExpiredRuns(now);
      const leaseExpiresAt = now + this.leaseMs;
      const update = this.db.prepare(`
        UPDATE harness_runs SET lease_expires_at = ?, updated_at = ?
        WHERE run_id = ? AND node_id = ? AND lease_token = ? AND status = 'running'
      `).run(leaseExpiresAt, now, runId, nodeId, leaseToken);
      return update.changes === 1 ? { leaseExpiresAt } : null;
    });
  }

  appendEvent(nodeId: string, runId: string, leaseToken: string, event: JobEvent): boolean {
    return this.transact(() => {
      const now = this.now();
      this.interruptExpiredRuns(now);
      if (!this.ownedRun(nodeId, runId, leaseToken)) return false;

      const encoded = encodePayload(event);
      this.db.prepare(`
        INSERT INTO harness_events (run_id, sequence, event_json) VALUES (?, ?, ?)
        ON CONFLICT (run_id, sequence) DO NOTHING
      `).run(runId, event.sequence, encoded);
      const saved = this.db.prepare('SELECT event_json FROM harness_events WHERE run_id = ? AND sequence = ?')
        .get(runId, event.sequence);
      return saved?.event_json === encoded;
    });
  }

  complete(nodeId: string, runId: string, leaseToken: string, result: JobResult): boolean {
    return this.transact(() => {
      const now = this.now();
      this.interruptExpiredRuns(now);
      const row = this.ownedRun(nodeId, runId, leaseToken);
      if (!row) return false;

      const encoded = encodePayload(result);
      if (row.result_json !== null) return row.result_json === encoded;

      // A late report belongs to the interrupted run. Its device may already
      // have been re-probed and claimed under another run ID.
      const status = row.status === 'running' ? 'completed' : row.status;
      this.db.prepare('UPDATE harness_runs SET status = ?, result_json = ?, updated_at = ? WHERE run_id = ?')
        .run(status, encoded, now, runId);
      this.setBatchReview(runId, result.verdict === 'needs-review');
      if (row.status === 'running' && result.verdict === 'needs-review') {
        this.quarantineDevice(nodeId, row.assigned_device_id);
      }
      return true;
    });
  }

  getRun(runId: string): RunRecord | null {
    return this.transact(() => {
      this.interruptExpiredRuns(this.now());
      const row = this.runRow(runId);
      if (!row) return null;

      const events = this.db.prepare('SELECT event_json FROM harness_events WHERE run_id = ? ORDER BY sequence')
        .all(runId) as EventRow[];
      return { ...readSummary(row, true), events: events.map(({ event_json }) => JSON.parse(event_json) as JobEvent) };
    });
  }

  listRuns(): RunSummary[] {
    return this.transact(() => {
      this.interruptExpiredRuns(this.now());
      const rows = this.db.prepare('SELECT * FROM harness_runs ORDER BY queue_position DESC').all() as RunRow[];
      return rows.map((row) => readSummary(row));
    });
  }

  private transact<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private insertJob(job: Job, now: number): void {
    const encoded = encodePayload(job);
    this.db.prepare(`
      INSERT INTO harness_runs (run_id, job_json, platform, requested_device_id, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'queued', ?, ?) ON CONFLICT (run_id) DO NOTHING
    `).run(job.runId, encoded, job.platform, job.deviceId ?? null, now, now);
    if (this.runRow(job.runId)?.job_json !== encoded) {
      throw new StoreConflict('This run ID is already bound to a different job');
    }
  }

  private readBatchSummary(row: BatchRow, batch = JSON.parse(row.batch_json) as Batch): BatchSummary {
    const counts = this.db.prepare(`
      SELECT count(*) AS finished,
        coalesce(sum(entry.review_state = 'required'), 0) AS needs_review
      FROM harness_batch_entries entry LEFT JOIN harness_runs run ON run.run_id = entry.run_id
      WHERE entry.batch_id = ? AND (run.run_id IS NULL OR run.status NOT IN ('queued', 'running'))
    `).get(row.batch_id) as { finished: number; needs_review: number };
    const total = batch.cases.length;
    let status: BatchSummary['status'] = row.started_at === null ? 'queued' : 'running';
    if (counts.needs_review) status = 'needs-review';
    else if (counts.finished === total) status = 'completed';
    return {
      batchId: row.batch_id,
      deviceId: batch.deviceId,
      title: batch.title,
      platform: batch.platform,
      createdAt: row.created_at,
      status,
      total,
      finished: counts.finished,
    };
  }

  private setBatchReview(runId: string, needsReview: boolean): void {
    this.db.prepare(`
      UPDATE harness_batch_entries SET review_state = ? WHERE run_id = ? AND review_state <> 'acknowledged'
    `).run(needsReview ? 'required' : 'clear', runId);
  }

  private runRow(runId: string): RunRow | undefined {
    return this.db.prepare('SELECT * FROM harness_runs WHERE run_id = ?').get(runId) as RunRow | undefined;
  }

  private ownedRun(nodeId: string, runId: string, leaseToken: string): RunRow | undefined {
    const row = this.runRow(runId);
    return row?.node_id === nodeId && row.lease_token === leaseToken ? row : undefined;
  }

  private quarantineDevice(nodeId: string, deviceId: string | null): void {
    this.db.prepare('UPDATE harness_devices SET quarantine = 1 WHERE node_id = ? AND device_id = ?').run(nodeId, deviceId);
  }

  private interruptExpiredRuns(now: number): void {
    const freshAfter = now - this.heartbeatMs;
    const expired = this.db.prepare(`
      SELECT run.run_id, run.node_id, run.assigned_device_id,
        CASE WHEN run.lease_expires_at <= ? THEN 'lease-expired' ELSE 'device-unreachable' END AS reason
      FROM harness_runs run LEFT JOIN harness_devices device
        ON device.node_id = run.node_id AND device.device_id = run.assigned_device_id
      WHERE run.status = 'running' AND (run.lease_expires_at <= ? OR device.last_seen_at IS NULL
        OR device.last_seen_at <= ? OR device.connection <> 'connected')
    `).all(now, now, freshAfter) as { run_id: string; node_id: string; assigned_device_id: string; reason: InterruptionReason }[];
    const interrupt = this.db.prepare(`
      UPDATE harness_runs SET status = 'interrupted', interruption_reason = ?, updated_at = ? WHERE run_id = ?
    `);
    for (const run of expired) {
      interrupt.run(run.reason, now, run.run_id);
      this.setBatchReview(run.run_id, true);
      this.quarantineDevice(run.node_id, run.assigned_device_id);
    }
    this.db.prepare(`
      UPDATE harness_devices SET quarantine = 1
      WHERE connection = 'connected' AND last_seen_at <= ? AND quarantine <> 1
    `).run(freshAfter);
    this.db.prepare(`
      DELETE FROM harness_device_preparations AS preparation WHERE expires_at <= ? OR NOT EXISTS (
        SELECT 1 FROM harness_devices device
        WHERE device.node_id = preparation.node_id AND device.device_id = preparation.device_id
          AND device.connection = 'connected' AND device.last_seen_at > ?
      ) OR EXISTS (
        SELECT 1 FROM harness_device_review_holds review
        WHERE review.node_id = preparation.node_id AND review.device_id = preparation.device_id
      )
    `).run(now, freshAfter);
  }
}
