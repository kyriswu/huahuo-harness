import type { DatabaseSync } from 'node:sqlite';
import type { DeviceReport, Platform } from '../shared/protocol.js';

export interface WirelessChoice {
  // The connect endpoint accepts only these targets. Historical alternatives are display-only.
  nodes: { id: string; name: string }[];
  unavailableNodes?: { id: string; name: string; reason: 'offline' | 'manual' }[];
  shared: boolean;
  pending?: { nodeId: string; expiresAt: number };
}

type Route = {
  hash: string; nodeId: string; name: string; platform: Platform;
  connected: number; online: number; capable: number; owner: string | null;
  selected: string | null; expiresAt: number | null;
};

// Load peers of the requested hardware, including disconnected observations.
// Never take an IP, port, or hardware-to-Runner association from the browser.
export function wirelessRoutes(db: DatabaseSync, now: number, heartbeatMs: number, recoveryMs: number,
  scope: { nodeId: string } | { devices: string[] }): Map<string, Route[]> {
  const selected = 'nodeId' in scope
    ? 'SELECT hardware_hash FROM harness_device_observations WHERE node_id=? AND hardware_hash IS NOT NULL'
    : 'SELECT value FROM json_each(?)';
  const rows = db.prepare(`
    SELECT o.hardware_hash AS hash, o.node_id AS nodeId, COALESCE(n.node_name,n.node_id) AS name, d.platform,
      (o.connection='connected' AND o.last_seen_at>?) AS connected,
      (n.last_seen_at>?) AS online, n.wireless_reconnect AS capable,
      COALESCE(d.lease_owner,
        (SELECT r.node_id FROM harness_runs r WHERE r.assigned_hardware_hash=o.hardware_hash AND r.review_state='required'
          AND r.interruption_reason='lease-expired' AND r.lease_expires_at>? ORDER BY r.lease_expires_at DESC LIMIT 1),
        (SELECT s.node_id FROM harness_screen_restores s WHERE s.hardware_hash=o.hardware_hash AND s.expires_at>?),
        (SELECT c.node_id FROM harness_device_checks c WHERE c.hardware_hash=o.hardware_hash AND c.expires_at>?)) AS owner,
      w.node_id AS selected, w.expires_at AS expiresAt
    FROM harness_device_observations o JOIN harness_device_activity d ON d.hardware_hash=o.hardware_hash
    JOIN harness_runner_nodes n ON n.node_id=o.node_id
    LEFT JOIN harness_wireless_requests w ON w.hardware_hash=o.hardware_hash AND w.expires_at>?
    WHERE o.hardware_hash IN (${selected})
    ORDER BY o.hardware_hash,o.node_id
  `).all(now-heartbeatMs, now-heartbeatMs, now-recoveryMs, now, now, now,
    'nodeId' in scope ? scope.nodeId : JSON.stringify(scope.devices)) as Route[];
  const byDevice = new Map<string, Route[]>();
  for (const row of rows) {
    const routes = byDevice.get(row.hash);
    if (routes) routes.push(row);
    else byDevice.set(row.hash, [row]);
  }
  return byDevice;
}

export function wirelessAllowed(routes: Route[], nodeId: string): boolean {
  if (!routes.some(r => r.capable) && !routes[0]?.selected) return true;
  const pin = routes[0]?.owner ?? routes[0]?.selected;
  if (pin) return pin === nodeId;
  // Keep an established route, including devices already shared before the upgrade.
  // Once every route is lost, wait for the operator to choose a known Runner.
  return routes.length < 2 || routes.some(r => r.nodeId === nodeId && r.connected);
}

export function isWirelessReport(report: DeviceReport): boolean {
  if (report.debugTransport) return report.debugTransport === 'wireless';
  return report.platform === 'android' && (/:\d+$/.test(report.connectionId) || report.connectionId.includes('._adb-tls-connect._tcp'));
}

export function wirelessChoice(routes: Route[], scopeNode?: string): WirelessChoice | undefined {
  if (!routes.length || routes.some(r => r.connected)) return;
  const { owner, selected, expiresAt } = routes[0];
  if (scopeNode && selected && scopeNode !== selected) return;
  const shared = routes.length > 1 && !owner;
  const nodes: WirelessChoice['nodes'] = [];
  const unavailableNodes: NonNullable<WirelessChoice['unavailableNodes']> = [];
  for (const route of routes) {
    if ((owner && route.nodeId !== owner) || (scopeNode && route.nodeId !== scopeNode)) continue;
    const node = { id: route.nodeId, name: route.name };
    if (route.online && route.capable) nodes.push(node);
    else if (shared || route.nodeId === selected) unavailableNodes.push({ ...node, reason: route.online ? 'manual' : 'offline' });
  }
  if (!nodes.length && !unavailableNodes.length) return;
  return { nodes, shared, ...(unavailableNodes.length ? { unavailableNodes } : {}),
    ...(selected && expiresAt ? { pending: { nodeId: selected, expiresAt } } : {}) };
}
