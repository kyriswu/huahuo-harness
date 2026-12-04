import type { DatabaseSync } from 'node:sqlite';
import { invalidatePendingVisualActions } from './case-memory.js';

export type PhoneObservation = { at: number; value: 'connected' | 'disconnected' | 'locked' | 'unlocked' };

export function initializePhoneObservations(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS harness_run_phone_changes (
      id INTEGER PRIMARY KEY, run_id TEXT NOT NULL REFERENCES harness_runs(run_id),
      channel TEXT NOT NULL, value TEXT NOT NULL, observed_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS harness_run_phone_changes_latest ON harness_run_phone_changes(run_id,channel,id DESC);
  `);
}

// Use the inventory the store has accepted, including its ordering check for delayed screen events.
// Only changes on a phone currently owned by this node produce rows.
export function recordPhoneObservations(db: DatabaseSync, node: string, now: number, freshnessMs: number, device?: string) {
  const sessions = db.prepare(`
    SELECT r.run_id, o.connection, json_extract(o.report_json,'$.screen.lock') AS lock,
      json_extract(o.report_json,'$.screen.observedAt') AS screenAt, r.claimed_at AS claimedAt
    FROM harness_runs r JOIN harness_device_observations o
      ON o.hardware_hash=r.assigned_hardware_hash AND o.node_id=r.node_id AND o.device_id=o.hardware_hash
    WHERE r.status='running' AND r.node_id=? AND (? IS NULL OR o.hardware_hash=?)
  `).all(node, device ?? null, device ?? null) as {
    run_id: string; connection: string; lock: string | null; screenAt: number | null; claimedAt: number | null;
  }[];
  if (!sessions.length) return;
  const change = db.prepare(`
    INSERT INTO harness_run_phone_changes(run_id,channel,value,observed_at)
    SELECT ?,?,?,? WHERE ? IS NOT (
      SELECT value FROM harness_run_phone_changes WHERE run_id=? AND channel=? ORDER BY id DESC LIMIT 1)
  `);
  for (const { run_id: runId, connection, lock, screenAt, claimedAt } of sessions) {
    const status = connection === 'connected' ? 'connected' : 'disconnected';
    const connectionChanged = change.run(runId, 'connection', status, now, status, runId, 'connection').changes;
    let lockChanged = false;
    if (connection === 'connected' && (lock === 'locked' || lock === 'unlocked') && screenAt !== null &&
        screenAt >= (claimedAt ?? now) && Math.abs(now - screenAt) < freshnessMs) {
      lockChanged = Boolean(change.run(runId, 'lock', lock, screenAt, lock, runId, 'lock').changes);
    }
    if (connectionChanged || lockChanged) {
      invalidatePendingVisualActions(db, runId);
      // An initial online observation may arrive just after a valid window receipt.
      const reconnected = connectionChanged && status === 'connected' && db.prepare(
        "SELECT 1 FROM harness_run_phone_changes WHERE run_id=? AND channel='connection' AND value='disconnected' LIMIT 1"
      ).get(runId);
      if (status === 'disconnected' || reconnected || (lockChanged && lock === 'locked')) invalidateWindowObservations(db, runId);
    }
  }
}

// A saved window receipt belongs to the connection on which the Runner read it.
export function invalidateWindowObservations(db: DatabaseSync, runId: string) {
  db.prepare(`UPDATE harness_runs SET window_invalid_through=(
    SELECT max(sequence) FROM harness_events WHERE run_id=?
  ) WHERE run_id=?`).run(runId, runId);
}
