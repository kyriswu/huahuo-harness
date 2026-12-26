import { render } from './goal/runtime.js';
import { Missions, type Mission } from './goal/state.js';
import { goalJobSchema } from '../shared/protocol.js';
import { summarizeExecutions, type ExecutionSample } from './execution-summary.js';
import { modelSafeText } from './model-context.js';
import { permissionDescription, pickerDescription } from './case-system-surface.js';
import { locatorDisplayText } from './chat-case-document.js';
import type { AndroidBuild, AndroidManifest } from './android-builds.js';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { branchArm, allowedVisualNavigation, allowsLiveNavigation, defaultHeartbeatMs, handoffWaitMs, iosConnectionCheckMode, isLiveNavigationTab, isLiveTabKey, isReadOnlyStep, maxCaseSteps, type IosCheckMode } from '../shared/protocol.js';
import { handoffReminderMs, initializeVisualMemory, invalidatePendingVisualActions, readHandoffVisionGuidance, verifyVisualReceipt } from './case-memory.js';
import type { FieldContext, FieldObservation } from './handoff-guidance.js';
import type { FeishuNotificationRecipient } from './feishu-login.js';
import type {
  Batch, CheckpointRequest, DeviceReport, HandoffMode, HandoffReply, HandoffReplySource, HandoffState, HumanChallenge,
  Job, JobEvent, JobResult, JobStep, Locator, Platform, RunnerBuildScope, RunnerDiagnostic, VersionConfig,
} from '../shared/protocol.js';

import { initializePhoneObservations, invalidateWindowObservations, recordPhoneObservations, type PhoneObservation } from './phone-observations.js';
import { knownBlockingFailure } from './failure-diagnosis.js';
import { isWirelessReport, wirelessAllowed, wirelessChoice, wirelessRoutes, type WirelessChoice } from './wireless-reconnect.js';

type RunStatus = 'queued' | 'running' | 'completed' | 'interrupted';
type DeviceStatus = DeviceReport['connection'] | DeviceReport['readiness'] | 'busy';
type InterruptionReason = 'lease-expired' | 'build-preparation-interrupted';
const preparationLifetimeMs = 5 * 60_000;
const checkpointGraceMs = 5 * 60_000;
const recentEventLimit = 12;
const legacyUnreadablePage = '控件读取不可用或超时，无法核实当前页面。';
const pendingRecoveryNavigation = '中断前已记录导航操作，未能核实原步骤的目标，请人工确认。';
const challengeInstructions: Record<HumanChallenge, string> = {
  permission: '请按用例要求选择是否允许。不确定时，保留弹窗并告诉我们它写了什么。',
  picker: '请选这次测试需要的照片或文件。',
  biometric: '请在测试手机上按提示完成指纹或人脸验证。',
  membership: '请保持账号现状，告诉我们页面显示的会员状态。',
  'manual-verification': '请看看手机上的结果，确认后点「确认并继续」。',
  'assertion-review': '请看看手机现在显示什么。',
  'pairing-button': '请核对手机上显示的设备编号。对得上，就按一次这台设备的配对键。',
  'unexpected-prompt': '请保留弹窗，告诉我们它的标题和有哪些选项。',
};
const hardwareHashPattern = /^[a-f0-9]{64}$/;
const androidOSSDeliveries: Partial<Record<RunnerBuildScope, readonly string[]>> = {
  'android-oss-runner': ['runner'],
  'android-oss': ['runner', 'phone'],
  'android-oss-phone': ['phone'],
};

export interface DevicePreparation {
  deviceId: string;
  requestId: string;
}

export interface DeviceState extends DeviceReport {
  wirelessReconnect?: WirelessChoice;
  nodeId: string;
  lastSeenAt: number;
  nodes?: Array<{ id: string; name?: string }>;
  quarantined: boolean;
  status: Exclude<DeviceStatus, 'connected'>;
  preparationPending?: boolean;
  businessReviewPending?: boolean;
  pendingReview?: {
    runId: string; batchId?: string; caseTitle: string; stepId?: string;
    stepLabel?: string; expected?: string; caseCondition?: string; message?: string; observation?: string;
    hasScreenshot: boolean; screenshotScope?: JobResult['screenshotScope']; publicDocumentScreenshot?: Job['publicDocumentScreenshot']; updatedAt: number;
  };
  activeBatchId?: string;
  canPrepare?: boolean;
  preparationHold?: 'unlock' | 'wake' | 'auto-recheck';
  canInstallBuild?: boolean;
  canInstallHostedApk?: boolean;
  testConnection?: IosConnectionGuide;
}

// Also fence retries of offers made before a Runner downgrade. A client with
// the old strict job schema cannot consume a case-level wait field.
function compatibleHandoffWait(job: 'r.job_json' | 'run.job_json') {
  return `(? OR (json_type(${job}, '$.humanWaitMs') IS NULL AND NOT EXISTS (
    SELECT 1 FROM json_each(${job}, '$.steps') WHERE json_extract(value, '$.action')='handoff'
      AND json_extract(value, '$.waitMs')>${handoffWaitMs})))`;
}

type IosConnectionSource = {
  sourceRunId: string; appId: string; checkedAt: number;
  reason: 'handshake' | 'startup-timeout' | 'usb-passed' | 'usb-failed' | 'wifi-failed' | 'probe-failed';
  lastMode?: IosCheckMode; diagnostic?: RunnerDiagnostic;
};
type IosConnectionGuide = IosConnectionSource & { state: 'offline' | 'unlock' | 'prepare' | 'busy' | 'ready' | 'pending'; pendingRunId?: string };

// Older Go Runners publish ErrUnlockRequired as detail (iOS may append the passcode error).
function preparationHold(report: DeviceReport, now: number, heartbeatMs: number): DeviceState['preparationHold'] {
  const screen = report.screen;
  if (!screen || Math.abs(now - screen.observedAt) >= heartbeatMs) return;
  if (screen.lock === 'locked' || screen.passcodeRequired || screen.unlockedSinceBoot === false) return 'unlock';
  const unlockDetail = '请解锁测试手机并保持亮屏';
  if (report.readiness !== 'blocked' || !(report.detail === unlockDetail || report.detail?.startsWith(unlockDetail + ' '))) return;
  const age = now - screen.observedAt;
  if (age >= 0 && age < 30_000) {
    const awake = report.platform === 'ios' ? screen.passcodeRequired === false || screen.lock === 'unlocked'
      : screen.lock === 'unlocked' && screen.display === 'on';
    if (awake) return 'auto-recheck';
  }
  if (screen.display === 'off') return 'wake';
}

function iosCheckId(sourceRunId: string) {
  return 'ios-wda-check-' + createHash('sha256').update(sourceRunId).digest('hex').slice(0, 32);
}

const deviceStatusPriority: Record<DeviceState['status'], number> = {
  offline: 0, unauthorized: 1, blocked: 2, unverified: 3, ready: 4, busy: 5,
};

function deviceDisplayPriority(device: DeviceState): number {
  return device.businessReviewPending ? 6 : deviceStatusPriority[device.status];
}

export interface RunSummary {
  batchId?: string;
  completedSteps?: number;
  claimedAt?: number;
  caseStartedAt?: number;
  humanRequests?: number;
  humanWaitMs?: number | null;
  stepMonitoring?: {stepId: string; sequence: number; message: string; windowRecovery?: 'waiting' | 'verified'};
  installPrompt?: { kind: NonNullable<JobEvent['installPrompt']>; instruction: string };
  job: Job;
  status: RunStatus;
  createdAt: number;
  updatedAt: number;
  nodeId?: string;
  deviceId?: string;
  leaseExpiresAt?: number;
  interruptionReason?: InterruptionReason;
  reviewPending?: boolean;
  result?: JobResult;
}

export interface RunRecord extends RunSummary {
  events: JobEvent[];
}

export interface BatchSummary {
  batchId: string;
  appId: string;
  parentBatchId?: string;
  deviceId: string;
  title: string;
  platform: Platform;
  apkId?: string;
  androidBuild?: string;
  hostedBuild?: AndroidBuild;
  versionConfig?: VersionConfig;
  createdAt: number;
  status: 'queued' | 'running' | 'completed' | 'needs-review';
  total: number;
  finished: number;
}

type WaitActivity = { stepId: string; rechecks: number; reminders: number; hasReviewScreenshot?: true };

export interface BatchRecord extends BatchSummary {
  children?: Array<Pick<BatchSummary, 'batchId' | 'deviceId' | 'platform' | 'createdAt'>>;
  runs: RunSummary[];
  cases: Array<{ case: Batch['cases'][number]; run: RunSummary | null; recoveryEvents?: JobEvent[]; phoneChanges?: PhoneObservation[]; waitActivity?: WaitActivity[] }>;
}

export interface Claim {
  job: Job;
  deviceId: string;
  connectionId: string;
  hardwareHash: string;
  leaseToken: string;
  leaseExpiresAt: number;
  buildPhaseManaged?: true;
  claimRequestId?: string;
}

type StoreOptions = { leaseMs?: number; heartbeatMs?: number; now?: () => number };

type RunRow = {
  batch_id?: string | null;
  completed_steps?: number | null;
  window_invalid_through: number | null;
  claimed_at: number | null;
  case_started_at: number | null;
  human_requests: number;
  human_wait_ms: number | null;
  run_id: string;
  platform: Platform;
  job_json: string;
  status: RunStatus;
  created_at: number;
  updated_at: number;
  node_id: string | null;
  assigned_hardware_hash: string | null;
  assigned_connection_id: string | null;
  review_state: 'clear' | 'required' | 'acknowledged';
  lease_token: string | null;
  lease_expires_at: number | null;
  interruption_reason: InterruptionReason | null;
  result_json: string | null;
};

type DeviceRow = {
  node_id: string;
  device_id: string;
  hardware_hash: string;
  hardware_name: string | null;
  identity_pending: number;
  connection_id: string | null;
  last_seen_at: number;
  report_json: string;
  connection: DeviceReport['connection'];
  readiness: DeviceReport['readiness'];
  checking: number;
  quarantine: number;
  hardware_quarantine: number;
  reserved_batch_id: string | null;
  lease_owner: string | null;
  review_pending: number;
  preparation_pending: number;
  preparation_owner: number;
  recheck_pending: number;
};

type BatchRow = {
  batch_id: string;
  parent_batch_id: string | null;
  batch_json: string;
  hardware_hash: string;
  created_at: number;
  started_at: number | null;
};

type SummaryRunRow = Omit<RunRow, 'platform' | 'assigned_connection_id' | 'lease_token'> & { has_screenshot?: number | null };

type BatchEntryRow = {
  position: number;
} & (SummaryRunRow | { run_id: null });

// Lists and reports need only the coverage label. Keep the image in SQLite until
// the operator opens one run or its screenshot, including for pre-scope results.
const batchNodeFilter = `(:node IS NULL OR EXISTS (
          SELECT 1 FROM harness_batch_entries entry JOIN harness_runs run ON run.run_id = entry.run_id
          WHERE entry.batch_id = batch.batch_id AND run.node_id = :node
        ) OR (
          NOT EXISTS (
            SELECT 1 FROM harness_batch_entries entry JOIN harness_runs run ON run.run_id = entry.run_id
            WHERE entry.batch_id = batch.batch_id AND run.node_id IS NOT NULL
          ) AND EXISTS (
            SELECT 1 FROM harness_device_observations observation
            WHERE observation.hardware_hash = batch.hardware_hash AND observation.node_id = :node
          )
        ))`;

const liveProgressColumn = `CASE WHEN run.status = 'running' THEN (
  SELECT count(*) FROM json_each(run.job_json, '$.steps') step WHERE EXISTS (
    SELECT 1 FROM harness_events receipt WHERE receipt.run_id=run.run_id
      AND json_extract(receipt.event_json,'$.kind')='step'
      AND json_extract(receipt.event_json,'$.stepId')=json_extract(step.value,'$.id')
  )
) END AS completed_steps`;

const summaryRunColumns = `
  ${liveProgressColumn},
  run.run_id, run.job_json, run.status, run.created_at, run.updated_at, run.node_id,
  run.assigned_hardware_hash, run.lease_expires_at, run.review_state, run.interruption_reason, run.window_invalid_through,
  run.claimed_at, run.case_started_at, run.human_requests, run.human_wait_ms,
  json_remove(run.result_json, '$.screenshot') AS result_json,
  CASE WHEN json_type(run.result_json, '$.screenshotScope') IS 'text'
    THEN json_type(run.result_json, '$.screenshot') IS 'text'
    ELSE substr(json_extract(run.result_json, '$.screenshot'), 1, 11) = 'iVBORw0KGgo' END AS has_screenshot`;

type EventRow = { event_json: string };

// Existing Go Runners emit this checkpoint warning only when execution has paused for unlock.
const unlockPauseMessage = '检测到手机已锁屏，保留当前步骤，等待解锁。';
const unlockPauseEvent = `json_extract(event_json,'$.kind')='warning' AND json_extract(event_json,'$.message')=?`;

type DiagnosticContext = { nodeId: string; deviceId: string; platform: Platform; caseId?: string; caseVersion?: string;
  model?: string; osVersion?: string; runnerVersion?: string; runnerArch?: string };
type DiagnosticFilters = Partial<Pick<DiagnosticContext, 'deviceId' | 'platform' | 'model' | 'osVersion' | 'runnerVersion'>
  & Pick<RunnerDiagnostic, 'component' | 'code'> & { runId: string }>;

const handoffTables = `
      CREATE TABLE IF NOT EXISTS harness_handoffs (
        request_id TEXT PRIMARY KEY NOT NULL,
        run_id TEXT NOT NULL REFERENCES harness_runs (run_id),
        case_id TEXT NOT NULL,
        step_id TEXT NOT NULL,
        hardware_hash TEXT NOT NULL REFERENCES harness_devices (hardware_hash),
        prompt TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('waiting', 'completed', 'expired', 'blocked')),
        expires_at INTEGER NOT NULL,
        opened_at INTEGER,
        resolved_at INTEGER,
        reply_json TEXT,
        challenge TEXT,
        previous_request_id TEXT UNIQUE,
        last_progress_at INTEGER, last_reminder_at INTEGER,
        reminder_count INTEGER NOT NULL DEFAULT 0, recheck_revision INTEGER NOT NULL DEFAULT 0, operator_controls INTEGER NOT NULL DEFAULT 0
      );
      CREATE UNIQUE INDEX IF NOT EXISTS harness_handoff_waiting ON harness_handoffs (run_id) WHERE state = 'waiting';
      CREATE INDEX IF NOT EXISTS harness_handoff_deadlines ON harness_handoffs (expires_at) WHERE state = 'waiting';
`;

type HandoffRow = {
  request_id: string;
  run_id: string;
  case_id: string;
  step_id: string;
  hardware_hash: string;
  prompt: string;
  challenge: HumanChallenge | null;
  last_progress_at: number | null;
  last_reminder_at: number | null;
  reminder_count: number;
  recheck_revision: number;
  operator_controls: number;
  state: HandoffState['state'];
  opened_at: number | null;
  resolved_at: number | null;
  expires_at: number;
  reply_json: string | null;
};

function matchesHandoffObservation(row: HandoffRow | undefined, proof: NonNullable<CheckpointRequest['handoffObservation']>, now: number): row is HandoffRow {
  return !!row && row.request_id === proof.requestId && row.opened_at !== null && Number.isSafeInteger(proof.observedAt)
    && proof.observedAt >= row.opened_at && proof.observedAt < row.expires_at && proof.observedAt <= now
    && (row.state === 'waiting' || row.state === 'expired' || (row.state === 'completed' && row.resolved_at === proof.observedAt));
}

function declaresHandoffTransition(start: JobStep | undefined, end: JobStep) {
  if (end.action !== 'handoff' || !end.verifyAction || (start?.action !== 'assertVisible' && start?.action !== 'assertText')) return false;
  if (start.target.using === end.target.using && start.target.value === end.target.value) {
    return (end.target.using === 'id' || end.target.using === 'accessibility id') && start.action === 'assertText'
      && !!end.expectedText && start.expectedText !== end.expectedText;
  }
  // A unique-count XPath and its unwrapped variant identify the same marker.
  const marker = (target: Locator) => {
    if (target.using === 'id') return 'id:' + target.value;
    const label = locatorDisplayText(target);
    return label && 'label:' + label;
  };
  const origin = marker(start.target), destination = marker(end.target);
  return !!origin && !!destination && origin !== destination;
}

// Go Runner recovery events update the existing picker request, including on older wire versions.
const pickerReturnHints = new Map([
  ['应用已提示选择已取消，请重新打开选择器，完成原来的选择。', '选择已取消。如果手机已回到应用，请重新打开选择器。'],
  ['应用提示所选项目不符合要求，请重新打开选择器，按原用例重新选择。', '刚选的项目不符合要求。请回到应用重新打开选择器。'],
  ['已重新看到系统选择器，继续等待原来要求的项目。', '选择器已打开。'],
]);

// Fixed messages emitted by explicit_handoff.go; raw alert text stays on the phone.
const permissionButtons = ['不允许', '仅此一次', '使用期间允许', '允许'];
const permissionChoices = Array.from({ length: (1 << permissionButtons.length) - 1 }, (_, i) =>
  permissionButtons.filter((_, bit) => ((i + 1) & (1 << bit))).join('」、「'));
const explicitOverlayHints = [
  ...['相机', '麦克风', '位置', '照片'].flatMap(name => [
    '手机正在请求' + name + '权限。请在手机上核对选项并按用例选择。',
    ...permissionChoices.map(choices => '手机正在请求' + name + '权限，可选「' + choices + '」。请按用例在手机上选择。'),
  ]),
  '手机正在请求读取剪贴板。请在手机上选择「允许粘贴」或「不允许粘贴」，Runner 会继续核对原步骤。',
  '手机出现未识别的弹窗，挡住了本步目标。请查看手机上的提示和选项，按用例决定后继续。',
  '手机出现授权或同意请求。请按用例核对。如果没有指定选项，请保留弹窗并反馈。',
  '手机正在等待本人验证。请按用例处理指纹或人脸提示，再继续原操作。',
];
const monitoringHints = ['Runner 正在核验当前页面是否达到本步目标。', '仍未看到本步完成标志，Runner 正在再次核验。'];
function monitoringHint(message: string) {
  return monitoringHints.some(hint => message === hint || message.startsWith(hint + ' 当前'));
}
const partialHandoffHint = '已进入另一页面，页面上仍有输入控件。请查看当前步骤还需要完成什么。';
const originalHandoffHint = '已回到人工操作开始时的页面。';
const waitingAfterRecheckHint = '还没看到完成标志，继续等待。';
const explicitOverlayCleared = '刚才的授权或验证提示已消失，继续核对原操作。';

const overlayEventMessages = JSON.stringify([...explicitOverlayHints, explicitOverlayCleared]);

function readHandoff(row: HandoffRow): HandoffState {
  return {
    requestId: row.request_id, runId: row.run_id, caseId: row.case_id, stepId: row.step_id,
    deviceId: row.hardware_hash, prompt: row.prompt, state: row.state, expiresAt: row.expires_at,
    recheckRevision: row.recheck_revision, reminderCount: row.reminder_count,
    ...(row.last_reminder_at !== null ? { lastReminderAt: row.last_reminder_at } : {}),
    ...(row.challenge ? { challenge: row.challenge } : {}),
    ...(row.reply_json === null ? {} : { reply: JSON.parse(row.reply_json) as NonNullable<HandoffState['reply']> }),
  };
}

export class StoreConflict extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StoreConflict';
  }
}

export class StaleInventory extends StoreConflict {
  constructor(readonly currentRevision: number) {
    super('A newer device inventory has already been accepted');
  }
}

function encodePayload(payload: Batch | Job | JobEvent | JobResult): string {
  return JSON.stringify(payload, (_key: string, value: unknown) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
    const entries = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(entries).sort().map((key) => [key, entries[key]]));
  });
}

export class HarnessStore {
  readonly goals: Missions;
  private readonly db: DatabaseSync;
  private readonly uploadedApkNodes = new Set<string>();
  private readonly latestIosOutcome = new Map<string, { runId: string; source?: IosConnectionSource }>();
  private readonly now: () => number;
  private readonly leaseMs: number;
  private readonly heartbeatMs: number;

  constructor(path: string, { leaseMs = 30_000, heartbeatMs = defaultHeartbeatMs, now = Date.now }: StoreOptions = {}) {
    if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0 || !Number.isSafeInteger(heartbeatMs) || heartbeatMs <= 0) {
      throw new RangeError('Lease and heartbeat durations must be positive integer milliseconds');
    }
    this.now = now;
    this.leaseMs = leaseMs;
    this.heartbeatMs = heartbeatMs;
    this.db = new DatabaseSync(path, { timeout: 5_000 });
    // Keep the same Unicode case folding as the admin search box.
    this.goals = new Missions(this.db, this.now);
    this.db.function('harness_lower', { deterministic: true }, value => typeof value === 'string' ? value.toLowerCase() : '');
    initializeVisualMemory(this.db);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS harness_runner_nodes (
        node_id TEXT PRIMARY KEY NOT NULL,
        node_name TEXT,
        last_seen_at INTEGER NOT NULL,
        inventory_revision INTEGER
      );
      CREATE TABLE IF NOT EXISTS harness_mac_builds (node_id TEXT PRIMARY KEY NOT NULL, version TEXT NOT NULL, arch TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS harness_runner_enrollments (
        installation_hash TEXT PRIMARY KEY NOT NULL, request_id TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL, token_hash TEXT UNIQUE NOT NULL,
        expires_at INTEGER NOT NULL, approved_by TEXT
      );
      CREATE INDEX IF NOT EXISTS harness_pending_runner_enrollments ON harness_runner_enrollments(expires_at) WHERE approved_by IS NULL;
      CREATE TABLE IF NOT EXISTS harness_apk_publishers (
        token_hash TEXT PRIMARY KEY NOT NULL, request_id TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL, expires_at INTEGER NOT NULL, approved_by TEXT
      );
      CREATE INDEX IF NOT EXISTS harness_pending_apk_publishers ON harness_apk_publishers(expires_at) WHERE approved_by IS NULL;
      CREATE TABLE IF NOT EXISTS harness_devices (
        hardware_hash TEXT PRIMARY KEY NOT NULL,
        platform TEXT NOT NULL,
        name TEXT,
        quarantine INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS harness_device_observations (
        node_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        hardware_hash TEXT REFERENCES harness_devices (hardware_hash),
        connection_id TEXT NOT NULL,
        connection TEXT NOT NULL,
        readiness TEXT NOT NULL,
        report_json TEXT NOT NULL,
        last_seen_at INTEGER NOT NULL,
        quarantine INTEGER NOT NULL DEFAULT 0,
        identity_pending INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (node_id, device_id)
      );
      CREATE INDEX IF NOT EXISTS harness_observations_hardware ON harness_device_observations (hardware_hash, node_id);
      CREATE TABLE IF NOT EXISTS harness_wireless_requests (
        hardware_hash TEXT PRIMARY KEY REFERENCES harness_devices(hardware_hash) ON DELETE CASCADE,
        node_id TEXT NOT NULL REFERENCES harness_runner_nodes(node_id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS harness_device_checks (
        hardware_hash TEXT PRIMARY KEY NOT NULL REFERENCES harness_devices (hardware_hash),
        node_id TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        request_id TEXT,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS harness_screen_restores (
        hardware_hash TEXT PRIMARY KEY NOT NULL REFERENCES harness_devices (hardware_hash),
        node_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        token TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS harness_runs (
        queue_position INTEGER PRIMARY KEY,
        run_id TEXT NOT NULL UNIQUE,
        job_json TEXT NOT NULL,
        platform TEXT NOT NULL,
        requested_hardware_hash TEXT,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        node_id TEXT,
        assigned_hardware_hash TEXT REFERENCES harness_devices (hardware_hash),
        assigned_connection_id TEXT,
        lease_token TEXT,
        lease_expires_at INTEGER,
        interruption_reason TEXT,
        result_json TEXT,
        review_state TEXT NOT NULL DEFAULT 'clear'
      );
      CREATE UNIQUE INDEX IF NOT EXISTS harness_device_lease
        ON harness_runs (assigned_hardware_hash) WHERE status = 'running';
      CREATE INDEX IF NOT EXISTS harness_run_queue ON harness_runs (status, queue_position);
      CREATE INDEX IF NOT EXISTS harness_ios_latest_outcome ON harness_runs(assigned_hardware_hash, updated_at DESC, queue_position DESC)
        WHERE platform='ios' AND status IN ('completed','interrupted');
      CREATE INDEX IF NOT EXISTS harness_target_queue ON harness_runs(requested_hardware_hash) WHERE status='queued';
      CREATE INDEX IF NOT EXISTS harness_run_review ON harness_runs (assigned_hardware_hash) WHERE review_state = 'required';
      CREATE TABLE IF NOT EXISTS harness_claim_receipts (
        run_id TEXT PRIMARY KEY NOT NULL REFERENCES harness_runs(run_id) ON DELETE CASCADE,
        node_id TEXT NOT NULL, hardware_hash TEXT NOT NULL, request_id TEXT NOT NULL,
        offer_token TEXT NOT NULL UNIQUE, accepted INTEGER NOT NULL DEFAULT 0,
        UNIQUE(node_id, hardware_hash, request_id)
      );
      CREATE INDEX IF NOT EXISTS harness_open_claim_receipts ON harness_claim_receipts(run_id) WHERE accepted=0;
      CREATE TABLE IF NOT EXISTS harness_checkpoint_resumes (
        run_id TEXT PRIMARY KEY NOT NULL REFERENCES harness_runs (run_id),
        resume_id TEXT NOT NULL, previous_token_digest TEXT NOT NULL, step_id TEXT NOT NULL, retry_until INTEGER
      );
      CREATE TABLE IF NOT EXISTS harness_build_preparations (
        run_id TEXT PRIMARY KEY NOT NULL REFERENCES harness_runs (run_id),
        execution_started INTEGER NOT NULL DEFAULT 0 CHECK (execution_started IN (0, 1))
      );
      CREATE TABLE IF NOT EXISTS harness_run_inputs (
        seq INTEGER PRIMARY KEY, run_id TEXT NOT NULL REFERENCES harness_runs(run_id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL, note TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(run_id, turn_id)
      );
      CREATE INDEX IF NOT EXISTS harness_run_inputs_sequence ON harness_run_inputs(run_id, seq);
      CREATE TABLE IF NOT EXISTS harness_events (
        run_id TEXT NOT NULL REFERENCES harness_runs (run_id),
        sequence INTEGER NOT NULL,
        event_json TEXT NOT NULL,
        PRIMARY KEY (run_id, sequence)
      );
      CREATE INDEX IF NOT EXISTS harness_events_completed_step ON harness_events(run_id,json_extract(event_json,'$.stepId'))
        WHERE json_extract(event_json,'$.kind')='step';
${handoffTables}      CREATE TABLE IF NOT EXISTS harness_handoff_observations (
        request_id TEXT NOT NULL REFERENCES harness_handoffs(request_id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL, note TEXT NOT NULL, guidance TEXT NOT NULL, created_at INTEGER NOT NULL,
        PRIMARY KEY(request_id, turn_id)
      );
      CREATE TABLE IF NOT EXISTS harness_handoff_rechecks (
        request_id TEXT NOT NULL REFERENCES harness_handoffs(request_id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL, PRIMARY KEY(request_id,turn_id)
      );
      CREATE TABLE IF NOT EXISTS harness_android_builds (
        apkId TEXT PRIMARY KEY, appId TEXT NOT NULL, versionName TEXT NOT NULL,
        versionCode INTEGER NOT NULL, publishedAt INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS harness_build_versions ON harness_android_builds(appId, versionCode DESC, publishedAt DESC, apkId DESC);
      CREATE TABLE IF NOT EXISTS harness_batches (
        batch_id TEXT PRIMARY KEY,
        hardware_hash TEXT NOT NULL,
        batch_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        started_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS harness_batches_by_hardware ON harness_batches (hardware_hash, started_at);
      CREATE TABLE IF NOT EXISTS harness_batch_feishu_recipients (
        batch_id TEXT PRIMARY KEY REFERENCES harness_batches(batch_id) ON DELETE CASCADE,
        open_id TEXT NOT NULL, tenant_key TEXT NOT NULL, app_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS harness_batch_entries (
        batch_id TEXT NOT NULL REFERENCES harness_batches (batch_id),
        position INTEGER NOT NULL,
        run_id TEXT UNIQUE REFERENCES harness_runs (run_id),
        PRIMARY KEY (batch_id, position)
      );
      CREATE VIEW IF NOT EXISTS harness_pending_batch_entries AS
        SELECT entry.batch_id, entry.position
        FROM harness_batch_entries entry JOIN harness_runs run ON run.run_id = entry.run_id
        WHERE run.status IN ('queued', 'running') OR run.review_state = 'required';
      CREATE VIEW IF NOT EXISTS harness_device_activity AS
        SELECT device.*,
          (SELECT run.node_id FROM harness_runs run
            WHERE run.assigned_hardware_hash = device.hardware_hash AND run.status = 'running') AS lease_owner,
          EXISTS (
            SELECT 1 FROM harness_runs run
            WHERE run.assigned_hardware_hash = device.hardware_hash AND run.review_state = 'required'
          ) AS review_pending,
          (SELECT batch.batch_id FROM harness_batches batch
            WHERE batch.hardware_hash = device.hardware_hash AND batch.started_at IS NOT NULL
              AND EXISTS (SELECT 1 FROM harness_pending_batch_entries pending WHERE pending.batch_id = batch.batch_id)
            ORDER BY batch.started_at, batch.rowid LIMIT 1) AS reserved_batch_id,
          (checks.request_id IS NOT NULL) AS preparation_pending,
          (checks.hardware_hash IS NOT NULL AND checks.request_id IS NULL) AS recheck_granted
        FROM harness_devices device
        LEFT JOIN harness_device_checks checks ON checks.hardware_hash = device.hardware_hash;

    `);
    initializePhoneObservations(this.db);
    this.migrateChallengeRequests();
    if (!this.db.prepare('PRAGMA table_info(harness_runs)').all().some(c => c.name === 'kind')) {
      this.db.exec("ALTER TABLE harness_runs ADD COLUMN kind TEXT NOT NULL DEFAULT 'case'");
    }
    this.transact(() => {
      if (!this.db.prepare('PRAGMA table_info(harness_runner_enrollments)').all().some(({ name }) => name === 'stable_node_id')) {
        this.db.exec('ALTER TABLE harness_runner_enrollments ADD COLUMN stable_node_id TEXT; ALTER TABLE harness_runner_enrollments ADD COLUMN reconfirm_from TEXT;');
      }
      if (!this.db.prepare('PRAGMA table_info(harness_device_observations)').all().some(({ name }) => name === 'identity_pending')) {
        this.db.exec('ALTER TABLE harness_device_observations ADD COLUMN identity_pending INTEGER NOT NULL DEFAULT 0');
      }
      this.db.exec(`CREATE VIEW IF NOT EXISTS harness_verified_device_observations AS
        SELECT * FROM harness_device_observations WHERE hardware_hash IS NOT NULL AND identity_pending = 0`);
      if (!this.db.prepare('PRAGMA table_info(harness_runner_nodes)').all().some(({ name }) => name === 'inventory_revision')) {
        this.db.exec('ALTER TABLE harness_runner_nodes ADD COLUMN inventory_revision INTEGER');
      }
      if (!this.db.prepare('PRAGMA table_info(harness_runner_nodes)').all().some(({ name }) => name === 'wireless_reconnect')) {
        this.db.exec('ALTER TABLE harness_runner_nodes ADD COLUMN wireless_reconnect INTEGER NOT NULL DEFAULT 0');
      }
      if (!this.db.prepare('PRAGMA table_info(harness_checkpoint_resumes)').all().some(({ name }) => name === 'retry_until')) {
        this.db.exec('ALTER TABLE harness_checkpoint_resumes ADD COLUMN retry_until INTEGER');
      }
      const handoffColumns = this.db.prepare('PRAGMA table_info(harness_handoffs)').all();
      for (const [name, definition] of [
        ['opened_at', 'INTEGER'], ['last_progress_at', 'INTEGER'], ['last_reminder_at', 'INTEGER'],
        ['reminder_count', 'INTEGER NOT NULL DEFAULT 0'], ['recheck_revision', 'INTEGER NOT NULL DEFAULT 0'], ['operator_controls', 'INTEGER NOT NULL DEFAULT 0'],
      ]) {
        if (!handoffColumns.some(c => c.name === name)) this.db.exec(`ALTER TABLE harness_handoffs ADD COLUMN ${name} ${definition}`);
      }
      if (!this.db.prepare('PRAGMA table_info(harness_events)').all().some(({ name }) => name === 'diagnostic_context')) {
        this.db.exec('ALTER TABLE harness_events ADD COLUMN diagnostic_context TEXT');
      }
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS harness_diagnostics_recent ON harness_events(
          json_extract(event_json,'$.diagnostic.observedAt') DESC,run_id,sequence DESC) WHERE diagnostic_context IS NOT NULL;
        CREATE INDEX IF NOT EXISTS harness_diagnostics_by_device ON harness_events(
          json_extract(diagnostic_context,'$.deviceId'),json_extract(event_json,'$.diagnostic.observedAt') DESC,run_id,sequence DESC)
          WHERE diagnostic_context IS NOT NULL;
      `);
      if (!this.db.prepare('PRAGMA table_info(harness_batches)').all().some(({ name }) => name === 'parent_batch_id')) {
        this.db.exec('ALTER TABLE harness_batches ADD COLUMN parent_batch_id TEXT REFERENCES harness_batches(batch_id)');
      }
      this.db.exec('CREATE INDEX IF NOT EXISTS harness_batches_by_parent ON harness_batches(parent_batch_id) WHERE parent_batch_id IS NOT NULL');
      const columns = this.db.prepare("PRAGMA table_info(harness_runs)").all();
      if (!columns.some(column => column.name === 'window_invalid_through')) {
        this.db.exec('ALTER TABLE harness_runs ADD COLUMN window_invalid_through INTEGER');
      }
      if (!columns.some((column) => column.name === 'claimed_at')) this.db.exec(`
        ALTER TABLE harness_runs ADD COLUMN claimed_at INTEGER;
        ALTER TABLE harness_runs ADD COLUMN human_requests INTEGER NOT NULL DEFAULT 0;
        -- Only the first runnable case in an older batch has a provable claim time.
        UPDATE harness_runs AS r SET claimed_at = (
          SELECT b.started_at FROM harness_batch_entries e JOIN harness_batches b ON b.batch_id=e.batch_id
          WHERE e.run_id=r.run_id AND e.position=(
            SELECT min(position) FROM harness_batch_entries WHERE batch_id=e.batch_id AND run_id IS NOT NULL
          )
        ), human_requests = (
          SELECT count(*) FROM harness_handoffs h WHERE h.run_id=r.run_id AND (
            h.state<>'completed' OR h.reply_json IS NOT NULL OR EXISTS (
              SELECT 1 FROM json_each(r.job_json,'$.steps') step
              WHERE json_extract(step.value,'$.id')=h.step_id
                AND h.resolved_at > h.expires_at - coalesce(json_extract(step.value,'$.waitMs'),1800000)
            )
          )
        ) WHERE r.node_id IS NOT NULL;
      `);
      if (!columns.some(column => column.name === 'case_started_at')) {
        this.db.exec('ALTER TABLE harness_runs ADD COLUMN case_started_at INTEGER');
      }
      if (!columns.some(column => column.name === 'human_wait_ms')) this.migrateHumanWaitTiming();
      // Older servers held the whole phone for an unverified, reversible page change.
      const navigationHolds = this.db.prepare(`
        SELECT run_id, job_json, result_json FROM harness_runs
        WHERE review_state='required' AND status='completed' AND json_extract(result_json,'$.message')=?
      `).all(pendingRecoveryNavigation);
      for (const row of navigationHolds) {
        const result = this.classifyObservation(JSON.parse(String(row.job_json)), JSON.parse(String(row.result_json)), 'completed');
        if (result.verdict === 'inconclusive') this.db.prepare(
          "UPDATE harness_runs SET review_state='acknowledged', result_json=? WHERE run_id=?"
        ).run(encodePayload(result), row.run_id);
      }
      // Only a transition out of waiting contributes time. Heartbeats, reminders,
      // repeated replies and an already satisfied handoff do not run this update.
      this.db.exec(`
        CREATE TRIGGER IF NOT EXISTS harness_accumulate_human_wait AFTER UPDATE OF state ON harness_handoffs
        WHEN OLD.state='waiting' AND NEW.state<>'waiting' BEGIN
          UPDATE harness_runs SET human_wait_ms = human_wait_ms + CASE
            WHEN MIN(NEW.resolved_at, NEW.expires_at) >= NEW.opened_at
            THEN MIN(NEW.resolved_at, NEW.expires_at) - NEW.opened_at END
          WHERE run_id=NEW.run_id;
        END;
      `);
    });
  }

  close(): void {
    this.db.close();
  }

  startRunnerEnrollment(installationSecret: string, name: string, reconfirmFrom?: string) {
    const digest = (value: string) => createHash('sha256').update(value).digest('hex');
    const installationHash = digest(installationSecret);
    const tokenFor = (requestId: string) => 'hhr_' + createHmac('sha256', installationSecret)
      .update('harness/runner/v1/' + requestId).digest('hex');
    const current = () => {
      const row = this.db.prepare('SELECT request_id, expires_at, approved_by, stable_node_id, reconfirm_from FROM harness_runner_enrollments WHERE installation_hash=?')
        .get(installationHash);
      if (!row) return;
      const requestId = String(row.request_id);
      if (reconfirmFrom && row.reconfirm_from !== reconfirmFrom) return;
      if (row.approved_by !== null) return { status: 'approved' as const, nodeId: String(row.stable_node_id ?? 'mac-' + requestId), token: tokenFor(requestId) };
      const expiresAt = Number(row.expires_at);
      if (expiresAt > this.now()) return { status: 'pending' as const, requestId, expiresAt };
    };
    // Polls are read-only. Recheck under the write lock only when opening a new request.
    return current() ?? this.transact(() => {
      const concurrentRequest = current();
      if (concurrentRequest) return concurrentRequest;
      const now = this.now();
      this.db.prepare('DELETE FROM harness_runner_enrollments WHERE approved_by IS NULL AND stable_node_id IS NULL AND expires_at<=?').run(now);
      // /start is public. Bound the number of live, unapproved requests even if callers abandon them.
      const pending = this.db.prepare('SELECT COUNT(*) AS n FROM harness_runner_enrollments WHERE approved_by IS NULL AND expires_at>?').get(now);
      if (Number(pending!.n) >= 256) return null;
      const requestId = randomUUID();
      const expiresAt = now + 10 * 60_000;
      // The installation secret proves continuity. Only the pending challenge and token rotate.
      this.db.prepare(`INSERT INTO harness_runner_enrollments (installation_hash,request_id,name,token_hash,expires_at,reconfirm_from)
        VALUES (?,?,?,?,?,?) ON CONFLICT(installation_hash) DO UPDATE SET
        stable_node_id=COALESCE(stable_node_id, CASE WHEN approved_by IS NOT NULL THEN 'mac-' || request_id END),
        request_id=excluded.request_id, name=excluded.name,
        token_hash=excluded.token_hash, expires_at=excluded.expires_at, reconfirm_from=excluded.reconfirm_from, approved_by=NULL`)
        .run(installationHash, requestId, name, digest(tokenFor(requestId)), expiresAt, reconfirmFrom ?? null);
      return { status: 'pending' as const, requestId, expiresAt };
    });
  }

  startApkPublisher(token: string, name: string) {
    const hash = createHash('sha256').update(token).digest('hex');
    const current = () => {
      const row = this.db.prepare('SELECT request_id,expires_at,approved_by FROM harness_apk_publishers WHERE token_hash=?').get(hash);
      if (row?.approved_by) return { status: 'approved' as const };
      if (row && Number(row.expires_at) > this.now()) {
        return { status: 'pending' as const, requestId: String(row.request_id), expiresAt: Number(row.expires_at) };
      }
    };
    return current() ?? this.transact(() => {
      const existing = current();
      if (existing) return existing;
      const now = this.now();
      this.db.prepare('DELETE FROM harness_apk_publishers WHERE approved_by IS NULL AND expires_at<=?').run(now);
      if (Number(this.db.prepare('SELECT count(*) AS n FROM harness_apk_publishers WHERE approved_by IS NULL').get()!.n) >= 256) return null;
      const requestId = randomUUID(), expiresAt = now + 10 * 60_000;
      this.db.prepare('INSERT INTO harness_apk_publishers(token_hash,request_id,name,expires_at) VALUES (?,?,?,?)').run(hash, requestId, name, expiresAt);
      return { status: 'pending' as const, requestId, expiresAt };
    });
  }

  apkPublisherAccount(token: string): { openId: string; tenantKey: string } | undefined {
    const hash = createHash('sha256').update(token).digest('hex');
    const row = this.db.prepare('SELECT approved_by FROM harness_apk_publishers WHERE token_hash=? AND approved_by IS NOT NULL').get(hash);
    if (row) return JSON.parse(String(row.approved_by));
  }

  runnerEnrollment(requestId: string, kind: 'runner' | 'apk' = 'runner') {
    const table = kind === 'apk' ? 'harness_apk_publishers' : 'harness_runner_enrollments';
    const row = this.db.prepare(`SELECT name,approved_by,expires_at FROM ${table} WHERE request_id=? AND expires_at>?`)
      .get(requestId, this.now());
    if (!row) return;
    return { requestId, name: String(row.name), expiresAt: Number(row.expires_at),
      status: row.approved_by === null ? 'pending' as const : 'approved' as const };
  }

  approveRunnerEnrollment(requestId: string, account: string, kind: 'runner' | 'apk' = 'runner') {
    const table = kind === 'apk' ? 'harness_apk_publishers' : 'harness_runner_enrollments';
    return this.transact(() => {
      this.db.prepare(`UPDATE ${table} SET approved_by=? WHERE request_id=? AND approved_by IS NULL AND expires_at>?`)
        .run(account, requestId, this.now());
      return this.runnerEnrollment(requestId, kind);
    });
  }

  enrolledRunnerNode(token: string) {
    const hash = createHash('sha256').update(token).digest('hex');
    const row = this.db.prepare("SELECT COALESCE(stable_node_id, 'mac-' || request_id) AS node_id FROM harness_runner_enrollments WHERE token_hash=? AND approved_by IS NOT NULL").get(hash);
    return row ? String(row.node_id) : undefined;
  }

  private migrateHumanWaitTiming() {
    // Root requests used their own immutable timeout. A successor could start
    // later while sharing that same deadline, so its old start is unknown.
    this.db.exec(`
      ALTER TABLE harness_runs ADD COLUMN human_wait_ms INTEGER DEFAULT 0;
      UPDATE harness_handoffs AS h SET opened_at = expires_at - CASE
        WHEN challenge IS NOT NULL THEN ${handoffWaitMs}
        ELSE (SELECT coalesce(json_extract(step.value,'$.waitMs'), ${handoffWaitMs})
              FROM harness_runs r, json_each(r.job_json,'$.steps') step
              WHERE r.run_id=h.run_id AND json_extract(step.value,'$.id')=h.step_id
                AND json_extract(step.value,'$.action')='handoff') END
      WHERE previous_request_id IS NULL AND opened_at IS NULL;
      WITH waits AS MATERIALIZED (
        SELECT run_id, count(*) AS receipts,
          CASE WHEN count(*) FILTER (WHERE state<>'waiting' AND
            (opened_at IS NULL OR resolved_at IS NULL OR MIN(resolved_at,expires_at)<opened_at))=0
          THEN sum(CASE WHEN state='waiting' THEN 0 ELSE MIN(resolved_at,expires_at)-opened_at END) END AS elapsed
        FROM harness_handoffs GROUP BY run_id
      )
      UPDATE harness_runs AS r SET human_wait_ms = (
        SELECT elapsed FROM waits WHERE waits.run_id=r.run_id AND receipts>=r.human_requests
      ) WHERE human_requests>0 OR run_id IN (SELECT run_id FROM waits);
    `);
    const paused = this.db.prepare(`SELECT DISTINCT r.run_id, r.updated_at FROM harness_runs r JOIN harness_events e ON e.run_id=r.run_id
      WHERE r.status IN ('completed','interrupted') AND ${unlockPauseEvent}`).all(unlockPauseMessage) as { run_id: string; updated_at: number }[];
    for (const row of paused) this.reconcileHumanWait(row.run_id, row.updated_at);
  }

  private reconcileHumanWait(runId: string, endAt: number) {
    // A locked screen by itself does not mean the test stopped for a person.
    const { pauses } = this.db.prepare(`SELECT count(*) AS pauses FROM harness_events WHERE run_id=? AND ${unlockPauseEvent}`)
      .get(runId, unlockPauseMessage) as { pauses: number };
    const changes = this.db.prepare(`SELECT json_extract(event_json,'$.handoffRead') AS mark FROM harness_events
      WHERE run_id=? AND json_extract(event_json,'$.handoffRead') IS NOT NULL ORDER BY sequence`).all(runId) as {mark: string}[];
    if (!pauses && !changes.length) return;
    const row = this.runRow(runId)!;
    if (row.human_wait_ms === null) return;
    const began = row.case_started_at ?? row.claimed_at;
    const screen = pauses ? this.db.prepare(`SELECT value,observed_at AS at FROM harness_run_phone_changes
      WHERE run_id=? AND channel='lock' ORDER BY id`).all(runId) as PhoneObservation[] : [];
    const handoffs = this.db.prepare(`SELECT request_id AS id, opened_at AS start, MIN(resolved_at, expires_at) AS end FROM harness_handoffs
      WHERE run_id=? AND opened_at IS NOT NULL AND resolved_at IS NOT NULL`).all(runId) as {id: string; start: number; end: number}[];
    const intervals: {start: number; end: number}[] = [];
    const marks = changes.map(({mark}) => JSON.parse(mark) as NonNullable<JobEvent['handoffRead']>);
    for (const handoff of handoffs) {
      let waiting = true;
      let from = handoff.start;
      for (const mark of marks) {
        if (mark.requestId !== handoff.id) continue;
        const at = Math.max(from, Math.min(mark.at, handoff.end));
        if (waiting) intervals.push({start: from, end: at});
        from = at;
        waiting = mark.phase === 'waiting';
      }
      if (waiting) intervals.push({start: from, end: handoff.end});
    }
    let locks = 0;
    let complete = began !== null;
    for (const [index, change] of screen.entries()) {
      if (change.value !== 'locked') continue;
      locks++;
      const next = screen[index + 1];
      if (next?.value !== 'unlocked' || next.at < change.at || next.at > endAt) complete = false;
      else intervals.push({ start: change.at, end: next.at });
    }
    let total: number | null = null;
    if (complete && began !== null && locks === pauses) {
      let coveredUntil = began;
      total = 0;
      for (const interval of intervals.sort((a, b) => a.start - b.start)) {
        const end = Math.min(interval.end, endAt);
        total += Math.max(0, end - Math.max(coveredUntil, interval.start));
        coveredUntil = Math.max(coveredUntil, end);
      }
    }
    this.db.prepare('UPDATE harness_runs SET human_wait_ms=? WHERE run_id=?').run(total, runId);
  }

  publishAndroidBuild(apkId: string, manifest: AndroidManifest): AndroidBuild {
    this.db.prepare(`INSERT INTO harness_android_builds (apkId, appId, versionName, versionCode, publishedAt)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(apkId) DO NOTHING`).run(apkId, manifest.appId, manifest.versionName, manifest.versionCode, this.now());
    return this.androidBuildById(apkId)!;
  }

  private androidBuildById(apkId: string) {
    return this.db.prepare('SELECT * FROM harness_android_builds WHERE apkId=?').get(apkId) as unknown as AndroidBuild | undefined;
  }

  listAndroidBuilds(appId?: string) {
    const order = ' ORDER BY versionCode DESC, publishedAt DESC, apkId DESC';
    const rows = appId
      ? this.db.prepare('SELECT * FROM harness_android_builds WHERE appId=?' + order).all(appId)
      : this.db.prepare('SELECT * FROM harness_android_builds ORDER BY appId, versionCode DESC, publishedAt DESC, apkId DESC').all();
    return rows as unknown as AndroidBuild[];
  }

  enqueue(job: Job): void {
    this.transact(() => this.insertJob(job, this.now()));
  }

  getBatchDefinition(batchId: string): Batch | null {
    const row = this.db.prepare('SELECT batch_json FROM harness_batches WHERE batch_id = ?').get(batchId);
    return row ? JSON.parse(String(row.batch_json)) as Batch : null;
  }

  enqueueBatch(batch: Batch, parentBatchId: string | null = null, recipient?: FeishuNotificationRecipient): void {
    this.transact(() => {
      const existing = this.db.prepare('SELECT batch_json, parent_batch_id FROM harness_batches WHERE batch_id = ?').get(batch.batchId);
      if (batch.androidBuild) {
        const prior: Batch | undefined = existing ? JSON.parse(String(existing.batch_json)) : undefined;
        const retryingLatest = prior?.androidBuild === 'latest' && prior.appId === batch.appId;
        const pinned = batch.androidBuild === 'latest' ? (retryingLatest ? prior.apkId : undefined) : batch.androidBuild;
        const build = pinned ? this.androidBuildById(pinned) : this.db.prepare(`SELECT * FROM harness_android_builds
          WHERE appId=? ORDER BY versionCode DESC, publishedAt DESC, apkId DESC LIMIT 1`).get(batch.appId) as unknown as AndroidBuild | undefined;
        if (!build || build.appId !== batch.appId || batch.platform !== 'android' || batch.versionConfig) {
          throw new StoreConflict('版本库中没有该应用符合条件的 Android 构建。');
        }
        batch = { ...batch, apkId: build.apkId };
      } else if (batch.apkId) {
        const build = this.androidBuildById(batch.apkId);
        if (build && build.appId !== batch.appId) throw new StoreConflict('版本库中的 APK 与所选应用不匹配。');
      }
      const encoded = encodePayload(batch);
      if (existing) {
        if (existing.batch_json !== encoded || existing.parent_batch_id !== parentBatchId) throw new StoreConflict('This batch ID is already bound to a different batch');
        return;
      }

      const now = this.now();
      if (!hardwareHashPattern.test(batch.deviceId)) throw new StoreConflict('Device ID must be a verified hardware hash');
      if (parentBatchId !== null) {
        const target = this.db.prepare('SELECT platform FROM harness_devices WHERE hardware_hash = ?').get(batch.deviceId);
        if (target?.platform !== batch.platform) throw new StoreConflict('请选择已识别且与原批次同平台的设备。');
      }
      this.db.prepare(`
        INSERT INTO harness_batches (batch_id, hardware_hash, batch_json, created_at, parent_batch_id) VALUES (?, ?, ?, ?, ?)
      `).run(batch.batchId, batch.deviceId, encoded, now, parentBatchId);
      if (recipient) {
        this.db.prepare('INSERT INTO harness_batch_feishu_recipients VALUES (?,?,?,?)')
          .run(batch.batchId, recipient.openId, recipient.tenantKey, recipient.appId);
      }
      const insertEntry = this.db.prepare(`
        INSERT INTO harness_batch_entries (batch_id, position, run_id) VALUES (?, ?, ?)
      `);
      const firstRunPosition = batch.cases.findIndex((entry) => !entry.beforeRunIssue && entry.steps.length > 0);
      for (const [position, testCase] of batch.cases.entries()) {
        const runId = testCase.beforeRunIssue || !testCase.steps.length ? null : randomUUID();
        if (runId) {
          this.insertJob({
            runId,
            platform: batch.platform,
            deviceId: batch.deviceId,
            appId: batch.appId,
            ...(batch.apkId ? {
              apkId: batch.apkId,
              ...(batch.androidBuild && position !== firstRunPosition ? { buildCheckOnly: true as const } : {}),
            } : {}),
            ...(batch.versionConfig ? {
              versionConfig: batch.versionConfig,
              ...(position !== firstRunPosition ? { buildCheckOnly: true as const } : {}),
            } : {}),
            caseId: testCase.caseId,
            caseVersion: testCase.caseVersion,
            policyVersion: testCase.policyVersion,
            ...(testCase.businessContext ? { businessContext: testCase.businessContext } : {}),
            ...(testCase.publicDocumentScreenshot ? { publicDocumentScreenshot: testCase.publicDocumentScreenshot } : {}),
            ...(testCase.humanWaitMs !== undefined ? { humanWaitMs: testCase.humanWaitMs } : {}),
            steps: testCase.steps,
            recovery: testCase.recovery,
          }, now);
        }
        insertEntry.run(batch.batchId, position, runId);
      }
    });
  }

  listBatches(nodeId?: string): BatchSummary[] {
    return this.transact(() => {
      this.expireWork(this.now());
      const node = nodeId ?? null;
      const rows = this.db.prepare(`
        SELECT batch.* FROM harness_batches batch
        WHERE ${batchNodeFilter}
        ORDER BY batch.rowid DESC
      `).all({ node }) as BatchRow[];
      return rows.map((row) => this.readBatchSummary(row));
    });
  }

  batchPage(page: number, query: string, status: string, nodeId?: string) {
    return this.transact(() => {
      this.expireWork(this.now());
      const node = nodeId ?? null;
      const total = Number(this.db.prepare(`SELECT count(*) AS n FROM harness_batches batch
        WHERE ${batchNodeFilter}`).get({ node })!.n);
      const filters = [batchNodeFilter];
      const params: Record<string, string | number | null> = { node };
      if (query) {
        filters.push("(instr(harness_lower(json_extract(batch.batch_json,'$.title')), :query)>0 OR instr(lower(batch.batch_id), :query)>0)");
        params.query = query.toLowerCase();
      }
      if (status) {
        filters.push(`(SELECT CASE
          WHEN coalesce(sum(run.review_state='required' AND run.status NOT IN ('queued','running')),0)>0 THEN 'needs-review'
          WHEN count(*)=sum(run.run_id IS NULL OR run.status NOT IN ('queued','running')) THEN 'completed'
          WHEN batch.started_at IS NULL THEN 'queued' ELSE 'running' END
          FROM harness_batch_entries entry LEFT JOIN harness_runs run ON run.run_id=entry.run_id
          WHERE entry.batch_id=batch.batch_id)=:status`);
        params.status = status;
      }
      const from = ' FROM harness_batches batch WHERE ' + filters.join(' AND ');
      const matched = query || status ? Number(this.db.prepare('SELECT count(*) AS n' + from).get(params)!.n) : total;
      const size = 10;
      const pages = Math.ceil(matched / size);
      const current = Math.max(1, Math.min(page, pages));
      const rows = this.db.prepare("SELECT batch.*, (SELECT json_extract(parent.batch_json,'$.title') FROM harness_batches parent WHERE parent.batch_id=batch.parent_batch_id) AS parent_title"
        + from + ' ORDER BY batch.rowid DESC LIMIT :size OFFSET :offset')
        .all({ ...params, size, offset: (current - 1) * size }) as (BatchRow & { parent_title: string | null })[];
      return { batches: rows.map(row => ({ ...this.readBatchSummary(row), ...(row.parent_title && { parentTitle: row.parent_title }) })),
        page: current, pages, total, matched };
    });
  }

  previousBatchBuilds(appId: string, platform: Platform, nodeId?: string) {
    const rows = this.db.prepare(`SELECT batch.batch_id, json_extract(batch.batch_json,'$.apkId') AS apk,
      json_extract(batch.batch_json,'$.versionConfig') AS config, max(batch.rowid) AS newest
      FROM harness_batches batch
      WHERE json_extract(batch.batch_json,'$.appId')=:appId
        AND json_extract(batch.batch_json,'$.platform')=:platform
        AND ${batchNodeFilter} AND (apk IS NOT NULL OR config IS NOT NULL)
      GROUP BY apk,config ORDER BY newest DESC`).all({ appId, platform, node: nodeId ?? null }) as {
        batch_id: string; apk: string | null; config: string | null }[];
    return rows.map(row => ({ batchId: row.batch_id,
      ...(row.apk && { apkId: row.apk, hostedBuild: this.androidBuildById(row.apk) }),
      ...(row.config && { versionConfig: JSON.parse(row.config) as VersionConfig }) }));
  }

  overview(nodeId?: string) {
    const devices = this.listDevices(undefined, nodeId, true);
    const active = this.listRuns(nodeId, true);
    const { totals, devices: deviceStats } = summarizeExecutions(this.executionSamples(nodeId));
    const ids = new Set([...active.map(run => run.batchId), ...devices.flatMap(device => [device.activeBatchId, device.pendingReview?.batchId])]);
    const findBatch = this.db.prepare('SELECT * FROM harness_batches WHERE batch_id=?');
    const batches = [...ids].flatMap(id => {
      const row = id && findBatch.get(id) as BatchRow | undefined;
      return row ? [this.readBatchSummary(row)] : [];
    });
    return { nodes: this.listNodes(nodeId), devices, pendingConnections: this.listPendingConnections(nodeId), batches, runs: active, totals, deviceStats };
  }

  getBatch(batchId: string, { includeRecoveryEvents = false } = {}): BatchRecord | null {
    return this.transact(() => {
      this.expireWork(this.now());
      const row = this.db.prepare('SELECT * FROM harness_batches WHERE batch_id = ?').get(batchId) as BatchRow | undefined;
      if (!row) return null;

      const batch = JSON.parse(row.batch_json) as Batch;
      const entries = this.db.prepare(`
        SELECT entry.position, entry.batch_id, ${summaryRunColumns} FROM harness_batch_entries entry
        LEFT JOIN harness_runs run ON run.run_id = entry.run_id
        WHERE entry.batch_id = ? ORDER BY entry.position
      `).all(batchId) as BatchEntryRow[];
      const recoveryEvents = includeRecoveryEvents ? this.db.prepare(`
        SELECT event_json FROM harness_events WHERE run_id = ?
          AND json_extract(event_json, '$.kind') IN ('started', 'recovery', 'warning', 'preparation', 'step')
        ORDER BY sequence
      `) : undefined;
      const phoneChanges = includeRecoveryEvents ? this.db.prepare(
        'SELECT observed_at AS at, value FROM harness_run_phone_changes WHERE run_id=? ORDER BY observed_at,id'
      ) : undefined;
      const waitsByRun = new Map<string, WaitActivity[]>();
      if (includeRecoveryEvents && entries.some(entry => entry.run_id !== null)) {
        const rows = this.db.prepare(`
          SELECT h.run_id AS runId, h.step_id AS stepId, h.recheck_revision AS rechecks, h.reminder_count AS reminders,
            (h.challenge='assertion-review' AND EXISTS (SELECT 1 FROM harness_visual_turns turn WHERE turn.run_id=h.run_id
              AND turn.step_id=h.step_id AND turn.label='assertion-review' AND turn.review_screenshot IS NOT NULL)) AS reviewScreenshot
          FROM harness_handoffs h JOIN harness_batch_entries e ON e.run_id=h.run_id
          WHERE e.batch_id=? AND (h.recheck_revision>0 OR h.reminder_count>0 OR h.challenge='assertion-review') ORDER BY h.rowid
        `).all(batchId) as ({ runId: string; reviewScreenshot: number | null } & Omit<WaitActivity, 'hasReviewScreenshot'>)[];
        for (const { runId, reviewScreenshot, ...counts } of rows) {
          if (!reviewScreenshot && !counts.rechecks && !counts.reminders) continue;
          const activity: WaitActivity = { ...counts, ...(reviewScreenshot ? { hasReviewScreenshot: true } : {}) };
          const group = waitsByRun.get(runId);
          if (group) group.push(activity);
          else waitsByRun.set(runId, [activity]);
        }
      }
      const cases = entries.map((entry) => ({
        case: batch.cases[entry.position],
        run: entry.run_id === null ? null : this.readSummary(entry),
        ...(recoveryEvents && phoneChanges && entry.run_id !== null ? {
          recoveryEvents: (recoveryEvents.all(entry.run_id) as EventRow[]).map(({ event_json }) => JSON.parse(event_json) as JobEvent),
          phoneChanges: phoneChanges.all(entry.run_id) as PhoneObservation[],
          waitActivity: waitsByRun.get(entry.run_id) ?? [],
        } : {}),
      }));
      return {
        ...this.readBatchSummary(row, batch),
        children: this.db.prepare(`
          SELECT batch_id AS batchId, hardware_hash AS deviceId, json_extract(batch_json,'$.platform') AS platform, created_at AS createdAt
          FROM harness_batches WHERE parent_batch_id = ? ORDER BY created_at DESC, batch_id
        `).all(batchId) as NonNullable<BatchRecord['children']>,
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

  feishuRecipientForRun(runId: string): FeishuNotificationRecipient | undefined {
    return this.db.prepare(`
      SELECT recipient.open_id AS openId, recipient.tenant_key AS tenantKey, recipient.app_id AS appId
      FROM harness_batch_entries entry JOIN harness_batch_feishu_recipients recipient ON recipient.batch_id=entry.batch_id
      WHERE entry.run_id=?
    `).get(runId) as FeishuNotificationRecipient | undefined;
  }

  resolveBatch(batchId: string): boolean {
    return this.transact(() => {
      this.expireWork(this.now());
      return this.db.prepare(`
        UPDATE harness_runs SET review_state = 'acknowledged' WHERE review_state = 'required'
          AND run_id IN (SELECT run_id FROM harness_batch_entries WHERE batch_id = ?)
      `).run(batchId).changes > 0;
    });
  }

  resolveRunReview(runId: string, reviewedAt?: number): boolean {
    return this.transact(() => {
      this.expireWork(this.now());
      return this.db.prepare(`
        UPDATE harness_runs SET review_state = 'acknowledged'
        WHERE run_id = ? AND review_state = 'required' AND
          (updated_at=? OR (? IS NULL AND NOT EXISTS (SELECT 1 FROM harness_batch_entries WHERE run_id=?)))
      `).run(runId, reviewedAt ?? null, reviewedAt ?? null, runId).changes > 0;
    });
  }

  reviewScreenshot(runId: string, reviewedAt?: number): string | undefined {
    const row = this.db.prepare(`
      SELECT json_extract(result_json, '$.screenshot') AS png FROM harness_runs
      WHERE run_id=? AND review_state='required' AND (? IS NULL OR updated_at=?)
    `).get(runId, reviewedAt ?? null, reviewedAt ?? null);
    return typeof row?.png === 'string' ? row.png : undefined;
  }

  resultScreenshot(runId: string): string | undefined {
    const row = this.db.prepare("SELECT json_extract(result_json, '$.screenshot') AS png FROM harness_runs WHERE run_id=?").get(runId);
    return typeof row?.png === 'string' ? row.png : undefined;
  }

  handoffReviewScreenshot(requestId: string): string | undefined {
    const row = this.db.prepare(`
      SELECT turn.review_screenshot AS png FROM harness_handoffs handoff JOIN harness_visual_turns turn
        ON turn.run_id=handoff.run_id AND turn.step_id=handoff.step_id
      WHERE handoff.request_id=? AND handoff.challenge='assertion-review' AND turn.label='assertion-review'
      ORDER BY turn.round DESC LIMIT 1
    `).get(requestId);
    return typeof row?.png === 'string' ? row.png : undefined;
  }

  acknowledgedReviews(nodeId: string, runIds: string[]) {
    const query = this.db.prepare(`
      SELECT 1 FROM harness_runs WHERE run_id = ? AND node_id = ? AND review_state = 'acknowledged'
    `);
    return runIds.filter((runId) => query.get(runId, nodeId) !== undefined);
  }

  requestDevicePreparation(deviceId: string, nodeId?: string): DevicePreparation | null {
    if (!hardwareHashPattern.test(deviceId)) throw new StoreConflict('Device preparation requires a verified hardware ID');
    return this.transact(() => {
      const now = this.now();
      this.expireWork(now);
      const devices = this.readDeviceRows(now, deviceId, nodeId);
      if (!devices.length) return null;
      const device = devices.find((row) => row.hardware_hash && !row.identity_pending && row.connection === 'connected'
        && row.last_seen_at > now - this.heartbeatMs);
      if (!device?.hardware_hash || !device.connection_id) throw new StoreConflict('Device is not currently connected with a verified hardware identity');
      if (device.lease_owner) throw new StoreConflict('Device is running a task');
      if (device.review_pending) throw new StoreConflict('Device is awaiting business review');
      const existing = this.db.prepare('SELECT node_id, request_id FROM harness_device_checks WHERE hardware_hash = ?')
        .get(device.hardware_hash) as { node_id: string; request_id: string | null } | undefined;
      if (existing?.request_id) {
        if (nodeId && existing.node_id !== nodeId) throw new StoreConflict('设备正在另一个节点准备。');
        return { deviceId, requestId: existing.request_id };
      }
      const hold = preparationHold(JSON.parse(device.report_json) as DeviceReport, now, this.heartbeatMs);
      if (hold === 'unlock') throw new StoreConflict('请先解锁手机。');
      if (hold === 'wake') throw new StoreConflict('请先点亮手机。');
      if (hold === 'auto-recheck') throw new StoreConflict('设备已解锁，正在等待自动检查。');
      if (device.checking || device.recheck_pending || this.screenRestorePending(deviceId)) throw new StoreConflict('设备正在自动检查，请等检查结束后再试。');

      const requestId = randomUUID();
      this.db.prepare(`
        INSERT INTO harness_device_checks (hardware_hash, node_id, connection_id, request_id, expires_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(device.hardware_hash, device.node_id, device.connection_id, requestId, now + preparationLifetimeMs);
      return { deviceId, requestId };
    });
  }

  canRecheckDevice(nodeId: string, deviceId: string): boolean {
    return this.transact(() => {
      const now = this.now();
      this.expireWork(now);
      const device = this.readDeviceRows(now, deviceId).find((row) => row.node_id === nodeId
        && !row.identity_pending && row.connection === 'connected' && row.last_seen_at > now - this.heartbeatMs && row.checking);
      if (!device?.hardware_hash || !device.connection_id
        || device.lease_owner || device.review_pending || device.preparation_pending || this.screenRestorePending(deviceId)) return false;

      this.db.prepare(`
        INSERT INTO harness_device_checks (hardware_hash, node_id, connection_id, expires_at) VALUES (?, ?, ?, ?)
        ON CONFLICT (hardware_hash) DO NOTHING
      `).run(device.hardware_hash, nodeId, device.connection_id, now + preparationLifetimeMs);
      const granted = this.db.prepare(`
        SELECT 1 FROM harness_device_checks WHERE hardware_hash = ? AND node_id = ? AND connection_id = ? AND request_id IS NULL
      `).get(device.hardware_hash, nodeId, device.connection_id);
      if (!granted) return false;
      this.db.prepare(`
        UPDATE harness_device_observations SET quarantine = 2 WHERE node_id = ? AND device_id = ? AND quarantine = 1
      `).run(nodeId, deviceId);
      return true;
    });
  }

  wirelessPolicy(nodeId: string) {
    const groups = wirelessRoutes(this.db, this.now(), this.heartbeatMs, checkpointGraceMs, { nodeId });
    const policy = { hold: [] as string[], android: [] as string[], ios: [] as string[] };
    for (const [hash, routes] of groups) {
      if (!wirelessAllowed(routes, nodeId)) policy.hold.push(hash);
      else if (routes[0].selected === nodeId) policy[routes[0].platform].push(hash);
    }
    return policy;
  }

  requestWirelessConnection(hash: string, nodeId: string, cancelExpiresAt?: number) {
    return this.transact(() => {
      const now = this.now();
      this.expireWork(now);
      if (cancelExpiresAt !== undefined) {
        if (!this.db.prepare('DELETE FROM harness_wireless_requests WHERE hardware_hash=? AND node_id=? AND expires_at=?')
          .run(hash, nodeId, cancelExpiresAt).changes) throw new StoreConflict('连接状态已更新，请查看设备当前状态。');
        return;
      }
      const routes = wirelessRoutes(this.db, now, this.heartbeatMs, checkpointGraceMs, { devices: [hash] }).get(hash) ?? [];
      const choice = wirelessChoice(routes);
      if (!choice?.nodes.some(n => n.id === nodeId)) throw new StoreConflict('请选择曾接入这部手机的在线 Runner，并确认设备当前可重连。');
      if (choice.pending) {
        if (choice.pending.nodeId !== nodeId) throw new StoreConflict('另一台 Runner 正在连接这部手机。');
        return;
      }
      this.db.prepare('INSERT OR REPLACE INTO harness_wireless_requests (hardware_hash,node_id,expires_at) VALUES (?,?,?)')
        .run(hash, nodeId, now + 90_000);
    });
  }

  heartbeat(nodeId: string, reports: (DeviceReport & { identityUnconfirmed?: boolean })[], preparedRequests: DevicePreparation[] = [], nodeName?: string, build?: { version: string; arch: string }, incompletePlatforms: Platform[] = [], inventoryRevision?: number, wirelessCapable = false): DevicePreparation[] {
    const verifiedRoutes = new Set(reports.filter((r) => r.hardwareHash && r.connection === 'connected').map((r) => r.connectionId));
    const uncertain = reports.filter(r => r.identityUnconfirmed && !r.hardwareHash && r.connection === 'connected' && r.platform === 'android' && hardwareHashPattern.test(r.id));
    let snapshot = reports.filter((r) => !uncertain.includes(r) && (r.hardwareHash || (r.connection !== 'offline' && !verifiedRoutes.has(r.connectionId))));
    const observationId = (r: DeviceReport) => r.hardwareHash ?? 'pending:' + r.connectionId;
    if (new Set(snapshot.map(observationId)).size !== snapshot.length) throw new StoreConflict('Duplicate device in heartbeat');

    return this.transact(() => {
      const now = this.now();
      this.expireWork(now);
      if (build) this.db.prepare('INSERT INTO harness_mac_builds VALUES (?, ?, ?) ON CONFLICT(node_id) DO UPDATE SET version = excluded.version, arch = excluded.arch').run(nodeId, build.version, build.arch);
      else this.db.prepare('DELETE FROM harness_mac_builds WHERE node_id = ?').run(nodeId);
      const accepted = this.db.prepare(`
        INSERT INTO harness_runner_nodes (node_id, node_name, last_seen_at, inventory_revision, wireless_reconnect) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (node_id) DO UPDATE SET
          node_name = COALESCE(excluded.node_name, harness_runner_nodes.node_name),
          last_seen_at = excluded.last_seen_at,
          wireless_reconnect = excluded.wireless_reconnect,
          inventory_revision = COALESCE(excluded.inventory_revision, harness_runner_nodes.inventory_revision)
        WHERE excluded.inventory_revision IS NULL OR harness_runner_nodes.inventory_revision IS NULL
          OR excluded.inventory_revision > harness_runner_nodes.inventory_revision
      `).run(nodeId, nodeName ?? reports.find((report) => report.nodeName)?.nodeName ?? null, now, inventoryRevision ?? null, Number(wirelessCapable));
      if (!accepted.changes) {
        const current = this.db.prepare('SELECT inventory_revision FROM harness_runner_nodes WHERE node_id = ?').get(nodeId)!;
        throw new StaleInventory(Number(current.inventory_revision));
      }
      const wireless = new Set(snapshot.filter(r => r.hardwareHash && r.connection === 'connected' && isWirelessReport(r)));
      if (wireless.size) {
        const peers = wirelessRoutes(this.db, now, this.heartbeatMs, checkpointGraceMs, { devices: [...wireless].map(r => r.id) });
        snapshot = snapshot.map(report => {
          if (!wireless.has(report) || wirelessAllowed(peers.get(report.id) ?? [], nodeId)) return report;
          // An authenticated connection on another Mac is a candidate the operator can choose.
          // Keep it out of the runnable inventory until that Mac is selected.
          return { ...report, connection: 'offline', readiness: 'unverified', screen: undefined, detail: undefined, verificationPhase: undefined };
        });
      }
      const ids = snapshot.map(observationId);
      // A serial read failed on the same live ADB transport. Preserve only the
      // matching previous lease observation, with its original freshness deadline.
      // New work must wait for an actual hardware read.
      if (uncertain.length) {
        const hold = this.db.prepare(`
          UPDATE harness_device_observations SET readiness = 'unverified', identity_pending = 1
          WHERE node_id = ? AND hardware_hash = ? AND connection_id = ? AND connection = 'connected' AND last_seen_at > ?
        `);
        for (const device of uncertain) {
          if (!verifiedRoutes.has(device.connectionId) && hold.run(nodeId, device.id, device.connectionId, now - this.heartbeatMs).changes) ids.push(device.id);
        }
      }
      // An unverified route describes this snapshot. Its address can later belong to a different phone.
      // A platform scan error supplies no new evidence. Keep its last observation
      // only until the usual freshness deadline. A successful empty scan is definitive.
      if (incompletePlatforms.length) {
        this.db.prepare(`UPDATE harness_device_observations SET identity_pending = 1, readiness = 'unverified'
          WHERE node_id = ? AND hardware_hash IS NOT NULL AND connection = 'connected' AND identity_pending = 0
            AND json_extract(report_json, '$.platform') IN (SELECT value FROM json_each(?))`)
          .run(nodeId, JSON.stringify(incompletePlatforms));
      }
      const missingFilter = incompletePlatforms.length
        ? " AND (last_seen_at <= ? OR json_extract(report_json, '$.platform') NOT IN (SELECT value FROM json_each(?)))" : '';
      const missingParams = incompletePlatforms.length ? [now - this.heartbeatMs, JSON.stringify(incompletePlatforms)] : [];
      this.db.prepare('DELETE FROM harness_device_observations WHERE node_id = ? AND hardware_hash IS NULL' + missingFilter)
        .run(nodeId, ...missingParams);
      this.db.prepare(`
        UPDATE harness_device_observations SET connection = 'offline', readiness = 'unverified', quarantine = 1
        WHERE node_id = ? AND connection <> 'offline' AND device_id NOT IN (SELECT value FROM json_each(?))
      ` + missingFilter).run(nodeId, JSON.stringify(ids), ...missingParams);

      const saveHardware = this.db.prepare(`
        INSERT INTO harness_devices (hardware_hash, platform, name) VALUES (?, ?, ?)
        ON CONFLICT (hardware_hash) DO UPDATE SET name = excluded.name WHERE ?
      `);
      const readHardware = this.db.prepare('SELECT platform, quarantine, review_pending FROM harness_device_activity WHERE hardware_hash = ?');
      const saveObservation = this.db.prepare(`
        INSERT INTO harness_device_observations
          (node_id, device_id, hardware_hash, connection_id, connection, readiness, report_json, last_seen_at, quarantine)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (node_id, device_id) DO UPDATE SET
          hardware_hash = excluded.hardware_hash, identity_pending = 0,
          connection_id = excluded.connection_id,
          connection = excluded.connection,
          readiness = excluded.readiness,
          report_json = CASE
            WHEN excluded.connection = 'connected' AND harness_device_observations.connection = 'connected'
              AND excluded.hardware_hash = harness_device_observations.hardware_hash
              AND excluded.connection_id = harness_device_observations.connection_id
              AND json_extract(harness_device_observations.report_json, '$.screen.observedAt')
                > json_extract(excluded.report_json, '$.screen.observedAt')
            THEN json_set(excluded.report_json, '$.screen', json_extract(harness_device_observations.report_json, '$.screen'))
            ELSE excluded.report_json END,
          last_seen_at = excluded.last_seen_at,
          quarantine = CASE
            WHEN ? THEN 1
            WHEN harness_device_observations.hardware_hash IS NOT excluded.hardware_hash THEN excluded.quarantine
            WHEN harness_device_observations.connection = 'connected' AND excluded.connection <> 'connected' THEN 1
            WHEN harness_device_observations.connection_id IS NOT excluded.connection_id THEN excluded.quarantine
            WHEN harness_device_observations.quarantine = 0 THEN excluded.quarantine
            WHEN excluded.connection <> 'connected' OR excluded.readiness = 'blocked' THEN 1
            WHEN excluded.readiness = 'unverified' THEN 2
            WHEN harness_device_observations.quarantine = 2 AND excluded.readiness = 'ready' THEN 0
            ELSE harness_device_observations.quarantine
          END
        RETURNING quarantine
      `);
      const clearQuarantine = this.db.prepare('UPDATE harness_devices SET quarantine = 0 WHERE hardware_hash = ?');
      const releaseAutomaticCheck = this.db.prepare(`
        DELETE FROM harness_device_checks
        WHERE hardware_hash = ? AND node_id = ? AND connection_id = ? AND request_id IS NULL
      `);
      const previousCheck = this.db.prepare(`
        SELECT request_id FROM harness_device_checks WHERE hardware_hash = ? AND node_id = ? AND connection_id <> ?
      `);
      const moveCheck = this.db.prepare(`
        UPDATE harness_device_checks SET connection_id = ?, request_id = ? WHERE hardware_hash = ? AND node_id = ?
      `);
      for (const report of snapshot) {
        const hardwareHash = report.hardwareHash ?? null;
        const { connectionId } = report;
        let quarantine = 0;
        let reviewPending = 0;
        if (hardwareHash) {
          if (hardwareHash !== report.id || !hardwareHashPattern.test(hardwareHash) || !connectionId) {
            throw new StoreConflict('A verified device must report its hardware hash and transport');
          }
          saveHardware.run(hardwareHash, report.platform, report.name ?? null, Number(report.name !== undefined));
          const hardware = readHardware.get(hardwareHash) as { platform: Platform; quarantine: number; review_pending: number };
          if (hardware.platform !== report.platform) throw new StoreConflict('Hardware hash belongs to another platform');
          reviewPending = hardware.review_pending;
          quarantine = reviewPending ? 1 : hardware.quarantine;
          if (!reviewPending && quarantine && report.connection === 'connected' && report.readiness === 'unverified') quarantine = 2;
          if (report.connection === 'connected') {
            // Keep the owner's reservation. A manual result from the old route must
            // never satisfy the new probe, even when both reports arrive together.
            const check = previousCheck.get(hardwareHash, nodeId, connectionId);
            if (check) moveCheck.run(connectionId, check.request_id === null ? null : randomUUID(), hardwareHash, nodeId);
            if (report.verificationPhase !== 'checking') releaseAutomaticCheck.run(hardwareHash, nodeId, connectionId);
          }
        }
        const observation = saveObservation.get(nodeId, observationId(report), hardwareHash, connectionId, report.connection,
          report.readiness, JSON.stringify(report), now, quarantine, reviewPending);
        if (hardwareHash && !observation?.quarantine && report.connection === 'connected' && report.readiness === 'ready') {
          clearQuarantine.run(hardwareHash);
        }
      }

      const acknowledge = this.db.prepare(`
        DELETE FROM harness_device_checks WHERE hardware_hash = ? AND node_id = ? AND request_id = ?
      `);
      for (const { deviceId, requestId } of preparedRequests) acknowledge.run(deviceId, nodeId, requestId);

      const pending = this.db.prepare(`
        SELECT checks.hardware_hash AS deviceId, checks.request_id AS requestId
        FROM harness_device_checks checks
        JOIN harness_verified_device_observations observation ON observation.hardware_hash = checks.hardware_hash
          AND observation.node_id = checks.node_id AND observation.connection_id = checks.connection_id
        WHERE checks.node_id = ? AND checks.request_id IS NOT NULL
          AND observation.connection = 'connected' AND observation.last_seen_at > ?
        ORDER BY checks.expires_at, checks.hardware_hash
      `).all(nodeId, now - this.heartbeatMs) as unknown as DevicePreparation[];
      recordPhoneObservations(this.db, nodeId, now, this.heartbeatMs);
      const connected = new Set(snapshot.filter(r => r.hardwareHash && r.connection === 'connected').map(r => r.hardwareHash));
      if (connected.size) this.db.prepare('DELETE FROM harness_wireless_requests WHERE hardware_hash IN (SELECT value FROM json_each(?))')
        .run(JSON.stringify([...connected]));
      return pending.filter(check => connected.has(check.deviceId)).map(({ deviceId, requestId }) => ({ deviceId, requestId }));
    });
  }

  updateDeviceScreen(nodeId: string, hash: string, connectionId: string, screen: NonNullable<DeviceReport['screen']>) {
    const now = this.now();
    if (Math.abs(now - screen.observedAt) >= this.heartbeatMs) return false;
    return this.transact(() => {
      const result = this.db.prepare(`
        UPDATE harness_device_observations SET report_json = json_set(report_json, '$.screen', json(?))
        WHERE node_id = ? AND hardware_hash = ? AND device_id = ? AND connection_id = ?
          AND connection = 'connected' AND last_seen_at > ?
          AND COALESCE(json_extract(report_json, '$.screen.observedAt'), -1) < ?
      `).run(JSON.stringify(screen), nodeId, hash, hash, connectionId, now - this.heartbeatMs, screen.observedAt);
      if (result.changes !== 1) return false;
      recordPhoneObservations(this.db, nodeId, now, this.heartbeatMs, hash);
      return true;
    });
  }

  listNodes(nodeId?: string) {
    const cutoff = this.now() - this.heartbeatMs;
    const rows = this.db.prepare(`
      SELECT n.node_id AS id, COALESCE(n.node_name, n.node_id) AS name, n.last_seen_at AS lastSeenAt, b.version, b.arch,
        (SELECT COUNT(DISTINCT d.hardware_hash) FROM harness_device_observations d WHERE d.node_id = n.node_id
          AND d.connection = 'connected' AND d.last_seen_at > ?) AS connectedDevices
      FROM harness_runner_nodes n LEFT JOIN harness_mac_builds b ON b.node_id=n.node_id WHERE (? IS NULL OR n.node_id = ?) ORDER BY n.node_id
    `).all(cutoff, nodeId ?? null, nodeId ?? null) as { id: string; name: string; lastSeenAt: number; connectedDevices: number; version: string | null; arch: string | null }[];
    return rows.map(({ version, arch, ...row }) => ({ ...row, ...(version && arch ? { version, arch } : {}), online: row.lastSeenAt > cutoff }));
  }

  listPendingConnections(nodeId?: string) {
    const node = nodeId ?? null;
    const rows = this.db.prepare(`
      SELECT o.node_id AS nodeId, n.node_name AS nodeName, o.report_json AS report
      FROM harness_device_observations o JOIN harness_runner_nodes n ON n.node_id = o.node_id
      WHERE o.hardware_hash IS NULL AND o.connection <> 'offline' AND o.last_seen_at > ?
        AND (? IS NULL OR o.node_id = ?)
      ORDER BY o.node_id, o.connection_id
    `).all(this.now() - this.heartbeatMs, node, node) as { nodeId: string; nodeName: string | null; report: string }[];
    return rows.map(({ nodeId, nodeName, report }) => {
      const { platform, model, connectionId, connection, detail } = JSON.parse(report) as DeviceReport;
      return { nodeId, ...(nodeName ? { nodeName } : {}), platform, model, connectionId, connection, ...(detail ? { detail } : {}) };
    });
  }

  observedDeviceModel(nodeId: string, deviceId: string): string | undefined {
    const row = this.db.prepare(`
      SELECT json_extract(report_json, '$.model') AS model FROM harness_device_observations
      WHERE node_id = ? AND device_id = ?
    `).get(nodeId, deviceId);
    return typeof row?.model === 'string' ? row.model : undefined;
  }

  listDevices(deviceId?: string, nodeId?: string, includeConnectionGuide = false): DeviceState[] {
    return this.transact(() => {
      const now = this.now();
      this.expireWork(now);
      const devices = this.readDevices(now, deviceId, nodeId);
      if (includeConnectionGuide) {
        const offline = devices.filter(d => d.connection === 'offline');
        if (offline.length) {
          const peers = wirelessRoutes(this.db, now, this.heartbeatMs, checkpointGraceMs, { devices: offline.map(d => d.id) });
          for (const device of offline) {
            const choice = wirelessChoice(peers.get(device.id) ?? [], nodeId);
            if (choice) device.wirelessReconnect = choice;
          }
        }
        for (const device of devices) {
          if (device.businessReviewPending) device.pendingReview = this.deviceReview(device.id);
          if (device.platform !== 'ios') continue;
          const guide = this.iosConnectionGuide(device);
          if (guide) device.testConnection = guide;
        }
      }
      return devices;
    });
  }

  private deviceReview(deviceId: string): DeviceState['pendingReview'] {
    const row = this.db.prepare(`
      SELECT run.run_id, run.job_json, run.updated_at, run.interruption_reason, entry.batch_id,
        json_extract(batch.batch_json, '$.cases[' || coalesce(entry.position,0) || '].title') AS case_title,
        json_extract(run.result_json, '$.stepId') AS step_id, json_extract(run.result_json, '$.message') AS message,
        json_extract(run.result_json, '$.screenshot') LIKE 'iVBORw0KGgo%' AS has_screenshot,
        json_extract(run.result_json, '$.screenshotScope') AS screenshot_scope
      FROM harness_runs run LEFT JOIN harness_batch_entries entry ON entry.run_id=run.run_id
      LEFT JOIN harness_batches batch ON batch.batch_id=entry.batch_id
      WHERE run.assigned_hardware_hash=? AND run.review_state='required'
      ORDER BY run.queue_position LIMIT 1
    `).get(deviceId) as { run_id: string; job_json: string; updated_at: number; interruption_reason: string | null;
      case_title: string | null; batch_id: string | null; step_id: string | null; message: string | null; has_screenshot: number; screenshot_scope: string | null } | undefined;
    if (!row) return;
    const job = JSON.parse(row.job_json) as Job;
    const index = job.steps.findIndex(s => s.id === row.step_id);
    const step = job.steps[index], next = job.steps[index + 1];
    const resultTarget = step?.action === 'tap' ? step.after : step?.target;
    const nextChecksResult = step?.action === 'tap' && resultTarget && next?.action === 'assertText'
      && next.target.using === resultTarget.using && next.target.value === resultTarget.value;
    const text = nextChecksResult ? next.expectedText : step && 'expectedText' in step ? step.expectedText : undefined;
    const resultLabel = resultTarget && locatorDisplayText(resultTarget);
    const expected = (step?.action === 'handoff' && step.completionDescription)
      || (text && '显示「' + text + '」') || (resultLabel && '出现「' + resultLabel + '」');
    const targetLabel = step && locatorDisplayText(step.target);
    const stepLabel = step?.action === 'tap' && targetLabel ? '点按「' + targetLabel + '」' : undefined;
    const observation = row.step_id && this.db.prepare(`
      SELECT json_extract(event_json, '$.message') AS message FROM harness_events WHERE run_id=?
        AND json_extract(event_json, '$.stepId')=? AND json_extract(event_json, '$.kind')='warning'
      ORDER BY sequence DESC LIMIT 1
    `).get(row.run_id, row.step_id)?.message;
    return { runId: row.run_id, batchId: row.batch_id ?? undefined, caseTitle: row.case_title ?? job.caseId,
      stepId: row.step_id ?? undefined, stepLabel, expected: expected || undefined,
      caseCondition: expected ? undefined : job.businessContext?.passCondition,
      message: row.message ?? (row.interruption_reason === 'lease-expired' ? '连接中断，Runner 没有上报最终结果。' : undefined),
      observation: typeof observation === 'string' ? observation : undefined, hasScreenshot: !!row.has_screenshot,
      ...(row.has_screenshot && job.publicDocumentScreenshot ? {
        publicDocumentScreenshot: job.publicDocumentScreenshot,
        screenshotScope: row.screenshot_scope === 'document' ? 'document' : 'viewport',
      } : {}), updatedAt: row.updated_at };
  }

  private readDevices(now: number, deviceId?: string, nodeId?: string): DeviceState[] {
    const visible = new Map<string, { device: DeviceState; leaseOwner: boolean }>();
    const nodes = new Map<string, Map<string, { id: string; name?: string }>>();
    for (const row of this.readDeviceRows(now, deviceId, nodeId)) {
      const snapshot = JSON.parse(row.report_json) as DeviceReport;
      const { verificationPhase, name, screen, supportsBuildInstall, ...report } = snapshot;
      const connection = row.last_seen_at <= now - this.heartbeatMs ? 'offline' : row.connection;
      const screenIsCurrent = connection === 'connected' && screen && Math.abs(now - screen.observedAt) < this.heartbeatMs;
      const deviceName = row.hardware_name ?? undefined;
      const readiness = row.quarantine && row.readiness === 'ready' ? 'unverified' : row.readiness;
      const busy = row.lease_owner || row.reserved_batch_id || row.preparation_pending || row.recheck_pending;
      const hold = !row.identity_pending && connection === 'connected' ? preparationHold(snapshot, now, this.heartbeatMs) : undefined;
      const canPrepare = !row.identity_pending && connection === 'connected'
        && !row.lease_owner && !row.review_pending && !row.preparation_pending;
      const leaseOwner = row.lease_owner === row.node_id;
      const device: DeviceState = {
        ...report,
        ...(!row.identity_pending && supportsBuildInstall ? { supportsBuildInstall } : {}),
        ...(deviceName === undefined ? {} : { name: deviceName }),
        ...(screenIsCurrent ? { screen } : {}),
        ...(hold ? { preparationHold: hold } : {}),
        connection,
        readiness,
        nodeId: row.node_id,
        lastSeenAt: row.last_seen_at,
        quarantined: row.quarantine !== 0,
        status: connection === 'connected' ? (busy ? 'busy' : readiness) : connection,
        ...(leaseOwner && connection === 'offline' ? { detail: '原任务保留租约，等待设备重新连接。' } : {}),
        ...(row.reserved_batch_id ? { activeBatchId: row.reserved_batch_id } : {}),
        ...(row.preparation_pending ? { preparationPending: true } : {}),
        ...(!row.identity_pending && row.preparation_owner && row.checking && connection === 'connected' ? { verificationPhase } : {}),
        ...(row.review_pending ? { businessReviewPending: true } : {}),
        ...(!row.identity_pending && supportsBuildInstall && connection === 'connected' && readiness === 'ready'
          && !row.hardware_quarantine && !row.review_pending && !row.preparation_pending && !row.recheck_pending
          ? { canInstallBuild: true } : {}),
        ...(canPrepare ? (row.recheck_pending ? { verificationPhase: 'checking' }
          : row.checking ? { verificationPhase } : hold ? {} : { canPrepare: true }) : {}),
      };
      const key = row.hardware_hash;
      if (connection === 'connected') {
        const observed = nodes.get(key) ?? new Map<string, { id: string; name?: string }>();
        observed.set(row.node_id, { id: row.node_id, ...(report.nodeName ? { name: report.nodeName } : {}) });
        nodes.set(key, observed);
      }
      const previous = visible.get(key);
      const newerOffline = connection === 'offline' && previous?.device.connection === 'offline'
        && device.lastSeenAt > previous.device.lastSeenAt;
      if (!previous || (!previous.leaseOwner && (newerOffline || (connection === 'connected' && previous.device.connection !== 'connected')
        || (connection === previous.device.connection && deviceDisplayPriority(device) > deviceDisplayPriority(previous.device))))) {
        visible.set(key, { device, leaseOwner });
      }
    }
    return [...visible].map(([key, { device }]) => {
      const observed = nodes.get(key);
      if (!observed) return device;
      const canInstallHostedApk = device.platform === 'android' && [...observed.keys()].some(id => this.uploadedApkNodes.has(id));
      return { ...device, nodes: [...observed.values()], ...(canInstallHostedApk ? { canInstallHostedApk } : {}) };
    });
  }

  private iosConnectionGuide(device: DeviceState): IosConnectionGuide | undefined {
    const latest = this.db.prepare(`SELECT run_id, status, updated_at FROM harness_runs WHERE assigned_hardware_hash=? AND platform='ios'
      AND status IN ('completed','interrupted') ORDER BY updated_at DESC, queue_position DESC LIMIT 1`).get(device.id);
    if (!latest) return;
    const runId = String(latest.run_id);
    let outcome = this.latestIosOutcome.get(device.id);
    if (outcome?.runId !== runId) {
      const row = this.db.prepare(`SELECT json_extract(job_json,'$.appId') app, json_extract(job_json,'$.caseId') name,
        json_extract(result_json,'$.verdict') verdict, json_extract(result_json,'$.message') message,
        json_extract(result_json,'$.preparationIssue') preparationIssue, json_extract(result_json,'$.stepId') stepId
        FROM harness_runs WHERE run_id=?`).get(runId)!;
      const mode = iosConnectionCheckMode(runId, String(row.name));
      if (latest.status === 'interrupted' && !mode) return;
      const blocked = row.verdict === 'blocked' && !row.preparationIssue;
      const lastEvidence = blocked ? this.db.prepare(`
        SELECT json_extract(event_json,'$.diagnostic') AS diagnostic FROM harness_events
        WHERE run_id=? AND (json_extract(event_json,'$.kind')='started'
          OR (json_extract(event_json,'$.kind')='step' AND json_extract(event_json,'$.completionSource') IS NOT 'branch-not-taken')
          OR (diagnostic_context IS NOT NULL AND json_extract(event_json,'$.diagnostic.stage')<>'close'
            AND coalesce(json_extract(event_json,'$.stepId')=?,1)))
        ORDER BY sequence DESC LIMIT 1`).get(runId, row.stepId ?? null) : undefined;
      const diagnostic: RunnerDiagnostic | undefined = lastEvidence?.diagnostic ? JSON.parse(String(lastEvidence.diagnostic)) : undefined;
      const failure = blocked ? knownBlockingFailure('ios', String(row.message), diagnostic) : undefined;
      const failedHandshake = failure === 'xctest-exit-74';
      const startupTimeout = failure === 'wda-startup-timeout';
      const wiredCheck = mode === 'usb' || (mode === 'current' && row.verdict === 'passed' && this.windowTransport(runId) === 'wired');
      const reason = failedHandshake ? 'handshake' : startupTimeout ? 'startup-timeout' : wiredCheck ? (row.verdict === 'passed' ? 'usb-passed' : 'usb-failed')
        : mode && row.verdict !== 'passed' ? (mode === 'wifi' ? 'wifi-failed' : 'probe-failed') : undefined;
      outcome = { runId, ...(reason ? {source: {
        sourceRunId: runId, appId: String(row.app), checkedAt: Number(latest.updated_at), reason,
        ...(mode ? { lastMode: mode } : {}),
        ...(diagnostic?.code === 'xctest-exit-74' || startupTimeout ? { diagnostic } : {}),
      }} : {}) };
      this.latestIosOutcome.set(device.id, outcome);
    }
    if (!outcome.source) return;
    const pendingRunId = iosCheckId(runId);
    const pending = this.db.prepare("SELECT 1 FROM harness_runs WHERE run_id=? AND status IN ('queued','running')").get(pendingRunId);
    const guide = outcome.source;
    if (device.connection !== 'connected') return { ...guide, state: 'offline' };
    if (device.screen?.lock === 'locked' || device.screen?.passcodeRequired || device.screen?.unlockedSinceBoot === false) return { ...guide, state: 'unlock' };
    if (pending) return { ...guide, state: 'pending', pendingRunId };
    if (device.businessReviewPending || device.preparationPending || device.activeBatchId || device.status === 'busy'
      || device.verificationPhase === 'checking' || this.screenRestorePending(device.id)
      || this.db.prepare("SELECT 1 FROM harness_runs WHERE requested_hardware_hash=? AND status='queued' LIMIT 1").get(device.id)) {
      return { ...guide, state: 'busy' };
    }
    return { ...guide, state: device.status === 'ready' && !device.quarantined ? 'ready' : 'prepare' };
  }

  retryIosTestConnection(deviceId: string, sourceRunId: string, mode: IosCheckMode) {
    return this.transact(() => {
      const now = this.now();
      this.expireWork(now);
      const device = this.readDevices(now, deviceId)[0];
      const guide = device?.platform === 'ios' ? this.iosConnectionGuide(device) : undefined;
      if (!guide || guide.sourceRunId !== sourceRunId) throw new StoreConflict('设备已有新的测试记录，请刷新查看当前状态。');
      const runId = iosCheckId(sourceRunId);
      if (guide.state === 'pending') return { runId };
      if (guide.state !== 'ready') throw new StoreConflict({
        unlock: '请先在 iPhone 上解锁，再重试测试连接。', offline: '请先让 iPhone 与 Mac 恢复连接。',
        prepare: '请先完成设备准备，再重试测试连接。', busy: '请等待当前任务、核对或设备准备完成。',
      }[guide.state]);
      if (guide.reason === 'usb-passed' && mode !== 'wifi') throw new StoreConflict('有线连接已通过。请拔掉数据线，再检查无线连接。');
      if (mode === 'wifi' && guide.reason !== 'usb-passed' && guide.lastMode !== 'wifi') throw new StoreConflict('请先检查有线连接，再拔线检查无线连接。');
      this.insertJob({ runId, deviceId, platform: 'ios', appId: guide.appId, caseId: 'ios-wda-check-' + mode,
        caseVersion: '1', policyVersion: '1',
        steps: [{id: 'read-window', action: 'assertVisible', target: {using: 'class name', value: 'XCUIElementTypeWindow'}, timeoutMs: 5000}],
        recovery: { maxAttempts: 0, reactivate: false, bannerWaitMs: 0, alerts: [] },
      }, now);
      return { runId };
    });
  }

  devicesNeedingRecheck(nodeId: string): string[] {
    const now = this.now();
    return this.readDeviceRows(now).flatMap((device) =>
      device.node_id === nodeId && device.hardware_hash && !device.identity_pending && device.connection === 'connected'
        && device.last_seen_at > now - this.heartbeatMs && device.quarantine && device.readiness === 'ready'
        && !device.lease_owner && !device.review_pending && !device.preparation_pending && !device.recheck_pending
        ? [device.hardware_hash] : []);
  }

  enqueueGoal(input: Pick<Mission, 'id' | 'conversation' | 'goal' | 'device' | 'app' | 'platform'>) {
    return this.transact(() => {
      const { state } = this.goals.create(input);
      const job = goalJobSchema.parse({ runId: state.id, deviceId: state.device, appId: state.app, platform: state.platform,
        goal: { capability: 'goal.v1', tag: state.tag, deadline: state.deadline } });
      this.db.prepare(`INSERT INTO harness_runs
        (run_id,job_json,platform,requested_hardware_hash,status,created_at,updated_at,kind)
        VALUES (?,?,?,?,'queued',?,?,'goal') ON CONFLICT DO NOTHING`)
        .run(state.id, JSON.stringify(job), state.platform, state.device, state.created, state.created);
      const row = this.runRow(state.id);
      if (!row || row.job_json !== JSON.stringify(job)) throw new StoreConflict('运行编号已经占用。');
    });
  }

  goalLease(node: string, id: string, token: string, hardware: string, connection: string) {
    const now = this.now();
    const row = this.ownedRun(node, id, token);
    if (!this.hasActiveLease(row, now) || row.assigned_hardware_hash !== hardware || row.assigned_connection_id !== connection
      || !this.isAssignedConnectionFresh(row, now) || !this.goals.load(id)) return;
    return goalJobSchema.parse(JSON.parse(row.job_json));
  }

  finishGoal(node: string, id: string, token: string, review: boolean) {
    return this.transact(() => {
      const row = this.ownedRun(node, id, token);
      const goal = this.goals.load(id);
      if (!goal || !row) return false;
      if (row.status === 'completed') return true;
      if (!this.hasActiveLease(row, this.now())) return false;
      if (goal.state.status !== 'finished') this.goals.update(id, goal.revision, state => {
        state.reason = review ? '执行中断 · 操作结果待核对' : state.reason ?? (state.status === 'stopping' ? '探索结束' : '执行端结束');
        state.status = 'finished';
        state.report = render(state);
      });
      this.db.prepare("UPDATE harness_runs SET status='completed',review_state=?,updated_at=? WHERE run_id=?")
        .run(review ? 'required' : 'clear', this.now(), id);
      if (review && row.assigned_hardware_hash) this.quarantineDevice(row.assigned_hardware_hash);
      return true;
    });
  }

  claim(nodeId: string, hardwareHashes?: readonly string[], buildHardwareHashes: readonly string[] = [],
    supportsBuildPhase = false, supportsHandoff = false, buildScope?: RunnerBuildScope,
    supportsTestFlight = false, supportsClearData = false, supportsExternalCompletion = false,
    claimRequests?: Readonly<Record<string, string>>, supportsPermissionChoice: boolean | 'scoped' = false, supportsManualVerification = false, supportsLongHandoff = false, supportsLongCases = false, supportsBranches = false, supportsLiveNavigation = false, goalDevice?: string): Claim | null {
    return this.transact(() => {
      const now = this.now();
      this.expireWork(now);
      const filter = hardwareHashes === undefined ? null : JSON.stringify(hardwareHashes);
      const freshAfter = now - this.heartbeatMs;
      const allowUploadedAPK = buildScope !== 'installed' && buildScope !== 'android-oss-phone';
      if (allowUploadedAPK) this.uploadedApkNodes.add(nodeId);
      else this.uploadedApkNodes.delete(nodeId);
      const requestKeys = JSON.stringify(claimRequests ?? {});
      const goal = goalDevice && claimRequests?.[goalDevice] && hardwareHashes?.includes(goalDevice) ? goalDevice : null;
      const stepLimit = supportsLongCases ? maxCaseSteps : 50;
      if (claimRequests) {
        // Only this Mac's still-outstanding intent for an advertised phone can
        // retrieve the offer. The offer token cannot authorize device work.
        const offer = this.db.prepare(`
          SELECT r.job_json, c.hardware_hash, c.request_id, c.offer_token, o.connection_id,
            EXISTS(SELECT 1 FROM harness_build_preparations b WHERE b.run_id=r.run_id) AS managed
          FROM json_each(?) intent JOIN harness_claim_receipts c
            ON c.node_id=? AND c.hardware_hash=intent.key AND c.request_id=intent.value
          JOIN harness_runs r ON r.run_id=c.run_id
          JOIN harness_verified_device_observations o ON o.node_id=c.node_id AND o.hardware_hash=c.hardware_hash
          WHERE c.accepted=0 AND r.status='running' AND o.connection='connected' AND o.last_seen_at>?
            AND (r.kind='case' OR (r.kind='goal' AND r.requested_hardware_hash=?))
            AND (? OR NOT EXISTS (SELECT 1 FROM json_each(r.job_json,'$.steps')
              WHERE json_type(value,'$.permission')='object' OR (?=0 AND json_type(value,'$.picker')='object')))
            AND (? OR NOT EXISTS (SELECT 1 FROM json_each(r.job_json,'$.steps') WHERE json_type(value,'$.manualVerification')='text'))
            AND (? OR NOT EXISTS (SELECT 1 FROM json_each(r.job_json,'$.steps') WHERE json_extract(value,'$.action')='branch'))
            AND (? OR json_type(r.job_json, '$.recovery.discoverNavigation') IS NULL)
            AND ${compatibleHandoffWait('r.job_json')}
            AND (r.kind='goal' OR json_array_length(r.job_json, '$.steps') <= ?)
            AND ((o.readiness='ready' AND c.hardware_hash IN (SELECT value FROM json_each(?)))
              OR (EXISTS(SELECT 1 FROM harness_build_preparations b WHERE b.run_id=r.run_id)
                AND json_extract(o.report_json,'$.supportsBuildInstall') IS 1 AND c.hardware_hash IN (SELECT value FROM json_each(?))))
            ORDER BY r.queue_position LIMIT 1
        `).get(requestKeys, nodeId, freshAfter, goal, Number(supportsPermissionChoice === 'scoped'), Number(!!supportsPermissionChoice), Number(supportsManualVerification), Number(supportsBranches), Number(supportsLiveNavigation), Number(supportsLongHandoff), stepLimit, filter, JSON.stringify(buildHardwareHashes)) as { job_json: string; hardware_hash: string; request_id: string;
          offer_token: string; connection_id: string; managed: number } | undefined;
        if (offer) return { job: JSON.parse(offer.job_json), deviceId: offer.hardware_hash, hardwareHash: offer.hardware_hash,
          connectionId: offer.connection_id, leaseToken: offer.offer_token, leaseExpiresAt: now + this.leaseMs,
          claimRequestId: offer.request_id, ...(offer.managed ? { buildPhaseManaged: true as const } : {}) };
      }
      const deliveries = buildScope ? androidOSSDeliveries[buildScope] : undefined;
      const assignment = this.db.prepare(`
        SELECT run.run_id, run.job_json, observation.hardware_hash, observation.connection_id, entry.batch_id
        FROM harness_runs run
        JOIN harness_device_activity device ON device.platform = run.platform
        JOIN harness_verified_device_observations observation ON observation.hardware_hash = device.hardware_hash
        LEFT JOIN harness_batch_entries entry ON entry.run_id = run.run_id
        WHERE run.status = 'queued' AND observation.node_id = ? AND observation.last_seen_at > ?
          AND (run.kind='case' OR (run.kind='goal' AND run.requested_hardware_hash=?))
          AND observation.connection = 'connected'
          AND (
            ? OR (? AND run.platform = 'ios' AND json_extract(run.job_json, '$.versionConfig.installMode') = 'ios_testflight')
            OR (json_extract(run.job_json, '$.versionConfig') IS NULL AND (? OR json_extract(run.job_json, '$.apkId') IS NULL))
            OR (run.platform = 'android' AND json_extract(run.job_json, '$.versionConfig.installMode') = 'android_oss'
              AND json_extract(run.job_json, '$.versionConfig.delivery') IN (SELECT value FROM json_each(?))
              AND (COALESCE(json_extract(run.job_json, '$.versionConfig.clearData'), 0) = 0
                OR (? AND json_extract(run.job_json, '$.versionConfig.delivery') = 'runner')))
          )
          AND (? OR NOT EXISTS (
            SELECT 1 FROM json_each(run.job_json, '$.steps') WHERE json_extract(value, '$.action') = 'handoff'
          ))
          AND (? OR NOT EXISTS (
            SELECT 1 FROM json_each(run.job_json, '$.steps') WHERE json_type(value, '$.externalCompletion')='object'
          ))
          AND (? OR NOT EXISTS (SELECT 1 FROM json_each(run.job_json,'$.steps')
            WHERE json_type(value,'$.permission')='object' OR (?=0 AND json_type(value,'$.picker')='object')))
          AND (? OR NOT EXISTS (SELECT 1 FROM json_each(run.job_json,'$.steps') WHERE json_type(value,'$.manualVerification')='text'))
          AND (? OR NOT EXISTS (SELECT 1 FROM json_each(run.job_json,'$.steps') WHERE json_extract(value,'$.action')='branch'))
          AND (? OR json_type(run.job_json, '$.recovery.discoverNavigation') IS NULL)
          AND ${compatibleHandoffWait('run.job_json')}
          AND (run.kind='goal' OR json_array_length(run.job_json, '$.steps') <= ?)
          AND observation.readiness = 'ready' AND observation.quarantine = 0
          AND (? IS NULL OR device.hardware_hash IN (SELECT value FROM json_each(?)))
          AND (
            json_extract(run.job_json, '$.versionConfig') IS NULL
            OR (run.requested_hardware_hash = device.hardware_hash
              AND device.quarantine = 0
              AND json_extract(observation.report_json, '$.supportsBuildInstall') IS 1
              AND json_extract(run.job_json, '$.versionConfig.installMode') IN ('android_oss', 'ios_testflight')
              AND device.hardware_hash IN (SELECT value FROM json_each(?)))
          )
          AND (run.requested_hardware_hash IS NULL OR run.requested_hardware_hash = device.hardware_hash)
          AND device.lease_owner IS NULL AND NOT device.review_pending
          AND NOT EXISTS (SELECT 1 FROM json_each(?) intent JOIN harness_claim_receipts used
            ON used.node_id=observation.node_id AND used.hardware_hash=intent.key AND used.request_id=intent.value
            WHERE intent.key=device.hardware_hash)
          AND NOT device.preparation_pending AND NOT device.recheck_granted
          AND NOT EXISTS (SELECT 1 FROM harness_screen_restores restore WHERE restore.hardware_hash = device.hardware_hash)
          AND NOT EXISTS (
            SELECT 1 FROM harness_verified_device_observations checking
            WHERE checking.hardware_hash = device.hardware_hash AND checking.last_seen_at > ?
              AND checking.connection = 'connected' AND checking.readiness = 'unverified'
              AND json_extract(checking.report_json, '$.verificationPhase') IS 'checking'
          )
          AND NOT EXISTS (
            SELECT 1 FROM harness_pending_batch_entries previous
            WHERE previous.batch_id = entry.batch_id AND previous.position < entry.position
          )
          AND (device.reserved_batch_id IS NULL OR device.reserved_batch_id = entry.batch_id)
        ORDER BY run.queue_position, device.hardware_hash LIMIT 1
      `).get(nodeId, freshAfter, goal, Number(buildScope === undefined), Number(supportsTestFlight), Number(allowUploadedAPK),
        JSON.stringify(deliveries ?? []), Number(supportsClearData), Number(supportsHandoff), Number(supportsExternalCompletion), Number(supportsPermissionChoice === 'scoped'), Number(!!supportsPermissionChoice), Number(supportsManualVerification), Number(supportsBranches), Number(supportsLiveNavigation), Number(supportsLongHandoff), stepLimit, filter, filter,
        JSON.stringify(buildHardwareHashes), requestKeys, freshAfter) as {
        run_id: string; job_json: string; hardware_hash: string; connection_id: string; batch_id: string | null;
      } | undefined;
      if (!assignment) return null;

      const job = JSON.parse(assignment.job_json) as Job;
      if (this.goals.load(assignment.run_id)) goalJobSchema.parse(job);
      const build = job.versionConfig;
      const buildPhaseManaged = build !== undefined && (supportsBuildPhase || (supportsTestFlight && build.installMode === 'ios_testflight'))
        && (!(build.installMode === 'android_oss' && build.clearData) || (supportsClearData && build.delivery === 'runner'));
      const leaseToken = randomUUID();
      const leaseExpiresAt = now + this.leaseMs;
      this.db.prepare(`
        UPDATE harness_runs SET status = 'running', node_id = ?, assigned_hardware_hash = ?, assigned_connection_id = ?,
          lease_token = ?, lease_expires_at = ?, claimed_at = ?, updated_at = ? WHERE run_id = ?
      `).run(nodeId, assignment.hardware_hash, assignment.connection_id, leaseToken, leaseExpiresAt, claimRequests ? null : now, now, assignment.run_id);
      const requestId = claimRequests?.[assignment.hardware_hash];
      const offerToken = requestId ? randomUUID() : undefined;
      if (requestId && offerToken) {
        this.db.prepare(`INSERT INTO harness_claim_receipts (run_id,node_id,hardware_hash,request_id,offer_token) VALUES (?,?,?,?,?)`)
          .run(assignment.run_id, nodeId, assignment.hardware_hash, requestId, offerToken);
      }
      if (buildPhaseManaged) {
        this.db.prepare('INSERT INTO harness_build_preparations (run_id) VALUES (?)').run(assignment.run_id);
      }
      if (assignment.batch_id) {
        this.db.prepare('UPDATE harness_batches SET started_at = ? WHERE batch_id = ? AND started_at IS NULL')
          .run(now, assignment.batch_id);
      }
      return {
        job,
        deviceId: assignment.hardware_hash,
        hardwareHash: assignment.hardware_hash,
        connectionId: assignment.connection_id,
        leaseToken: offerToken ?? leaseToken,
        leaseExpiresAt,
        ...(requestId ? { claimRequestId: requestId } : {}),
        ...(buildPhaseManaged ? { buildPhaseManaged: true as const } : {}),
      };
    });
  }

  acceptClaim(nodeId: string, runId: string, hardwareHash: string, connectionId: string, offerToken: string, scopedPermission = false, supportsLongHandoff = false, supportsBranches = false, supportsLiveNavigation = false) {
    return this.transact(() => {
      const now = this.now();
      this.expireWork(now);
      const receipt = this.db.prepare(`SELECT c.accepted, r.status, r.lease_token, r.lease_expires_at,
        r.review_state, r.interruption_reason FROM harness_claim_receipts c JOIN harness_runs r ON r.run_id=c.run_id
        WHERE c.node_id=? AND c.run_id=? AND c.hardware_hash=? AND c.offer_token=?
          AND r.node_id=c.node_id AND r.assigned_hardware_hash=c.hardware_hash AND r.result_json IS NULL
          AND (? OR NOT EXISTS (SELECT 1 FROM json_each(r.job_json,'$.steps') WHERE json_type(value,'$.permission')='object'))
          AND (? OR NOT EXISTS (SELECT 1 FROM json_each(r.job_json,'$.steps') WHERE json_extract(value,'$.action')='branch'))
          AND (? OR json_type(r.job_json, '$.recovery.discoverNavigation') IS NULL)
          AND ${compatibleHandoffWait('r.job_json')}`)
        .get(nodeId, runId, hardwareHash, offerToken, Number(scopedPermission), Number(supportsBranches), Number(supportsLiveNavigation), Number(supportsLongHandoff)) as {accepted: number; status: RunStatus; lease_token: string;
          lease_expires_at: number; review_state: string; interruption_reason: string | null} | undefined;
      if (!receipt) return null;
      // Once execution evidence exists, a delayed offer response must never
      // extend the lease or issue another execution grant, even while live.
      if (receipt.accepted && this.db.prepare(`SELECT
          EXISTS(SELECT 1 FROM harness_events WHERE run_id=?) OR
          EXISTS(SELECT 1 FROM harness_handoffs WHERE run_id=?) OR
          EXISTS(SELECT 1 FROM harness_build_preparations WHERE run_id=? AND execution_started=1) OR
          EXISTS(SELECT 1 FROM harness_checkpoint_resumes WHERE run_id=?) AS progressed`)
          .get(runId, runId, runId, runId)?.progressed) return null;
      const interrupted = receipt.status === 'interrupted';
      const unusedLease = receipt.interruption_reason === 'lease-expired' && receipt.review_state === 'required';
      const unusedBuild = receipt.interruption_reason === 'build-preparation-interrupted' && receipt.review_state === 'clear';
      if (receipt.status !== 'running' && !(interrupted && (unusedLease || unusedBuild) &&
          now < receipt.lease_expires_at + checkpointGraceMs)) return null;
      const fresh = this.db.prepare(`SELECT 1 FROM harness_verified_device_observations o WHERE node_id=? AND hardware_hash=?
        AND connection_id=? AND connection='connected' AND last_seen_at>?
        AND (readiness='ready' OR (json_extract(o.report_json,'$.supportsBuildInstall') IS 1
          AND EXISTS(SELECT 1 FROM harness_build_preparations b WHERE b.run_id=?)))`)
        .get(nodeId, hardwareHash, connectionId, now - this.heartbeatMs, runId);
      if (!fresh) return 'device-unavailable' as const;
      if (this.db.prepare(`SELECT 1 FROM harness_runs WHERE assigned_hardware_hash=? AND run_id<>?
        AND (status='running' OR review_state='required')`).get(hardwareHash, runId) ||
        this.db.prepare('SELECT 1 FROM harness_device_checks WHERE hardware_hash=?').get(hardwareHash) ||
        this.screenRestorePending(hardwareHash)) return 'device-unavailable' as const;
      const token = interrupted ? randomUUID() : receipt.lease_token;
      const expires = now + this.leaseMs;
      this.db.prepare(`UPDATE harness_runs SET status='running', lease_token=?, lease_expires_at=?, assigned_connection_id=?,
        claimed_at=coalesce(claimed_at,?), updated_at=?, interruption_reason=NULL, review_state='clear' WHERE run_id=?`)
        .run(token, expires, connectionId, now, now, runId);
      if (!receipt.accepted) this.db.prepare('UPDATE harness_claim_receipts SET accepted=1 WHERE run_id=?').run(runId);
      return { leaseToken: token, leaseExpiresAt: expires, connectionId };
    });
  }

  private screenRestorePending(hardwareHash: string) {
    return Boolean(this.db.prepare('SELECT 1 FROM harness_screen_restores WHERE hardware_hash = ?').get(hardwareHash));
  }

  grantScreenRestore(nodeId: string, runId: string, hardwareHash: string, connectionId: string): string | null {
    return this.transact(() => {
      const now = this.now();
      this.expireWork(now);
      const token = randomUUID();
      const inserted = this.db.prepare(`
        INSERT INTO harness_screen_restores (hardware_hash, node_id, run_id, token, expires_at)
        SELECT observation.hardware_hash, ?, ?, ?, ?
        FROM harness_verified_device_observations observation JOIN harness_runs original
          ON original.run_id = ? AND original.node_id = observation.node_id
          AND original.assigned_hardware_hash = observation.hardware_hash
        WHERE observation.node_id = ? AND observation.hardware_hash = ? AND observation.connection_id = ?
          AND observation.last_seen_at > ? AND observation.connection = 'connected' AND original.platform = 'android'
          AND NOT EXISTS (SELECT 1 FROM harness_runs active WHERE active.assigned_hardware_hash = observation.hardware_hash
            AND active.status = 'running' AND (active.run_id <> original.run_id
              OR EXISTS (SELECT 1 FROM harness_checkpoint_resumes r WHERE r.run_id=active.run_id)))
          AND NOT EXISTS (SELECT 1 FROM harness_device_checks checking WHERE checking.hardware_hash = observation.hardware_hash)
        ON CONFLICT (hardware_hash) DO NOTHING
      `).run(nodeId, runId, token, now + 15_000, runId, nodeId, hardwareHash, connectionId, now - this.heartbeatMs);
      return inserted.changes === 1 ? token : null;
    });
  }

  releaseScreenRestore(nodeId: string, runId: string, hardwareHash: string, token: string) {
    return this.db.prepare(`
      DELETE FROM harness_screen_restores WHERE hardware_hash = ? AND node_id = ? AND run_id = ? AND token = ?
    `).run(hardwareHash, nodeId, runId, token).changes === 1;
  }

  reconnect(nodeId: string, runId: string, leaseToken: string, hardwareHash: string): {
    leaseExpiresAt: number; connectionId: string;
  } | null {
    return this.transact(() => {
      const now = this.now();
      this.expireWork(now);
      const row = this.ownedRun(nodeId, runId, leaseToken);
      if (!row || row.status !== 'running' || row.assigned_hardware_hash !== hardwareHash) return null;
      const device = this.db.prepare(`
        SELECT connection_id FROM harness_verified_device_observations WHERE node_id = ? AND hardware_hash = ?
          AND connection = 'connected' AND last_seen_at > ?
      `).get(nodeId, hardwareHash, now - this.heartbeatMs) as { connection_id: string } | undefined;
      if (!device) return null;

      const leaseExpiresAt = now + this.leaseMs;
      this.db.prepare(`
        UPDATE harness_runs SET assigned_connection_id = ?, lease_expires_at = ?, updated_at = ? WHERE run_id = ?
      `).run(device.connection_id, leaseExpiresAt, now, runId);
      return { leaseExpiresAt, connectionId: device.connection_id };
    });
  }

  // A rotated token fences every operation from the expired worker. Retain the
  // last receipt so a lost HTTP response cannot strand the original journal.
  resumeCheckpoint(request: CheckpointRequest): { leaseToken: string; connectionId: string; leaseExpiresAt: number } | 'device-unavailable' | 'settled' | null {
    const { nodeId, runId, leaseToken, hardwareHash, checkpoint, stepId, resumeId } = request;
    return this.transact(() => {
      const now = this.now();
      this.expireWork(now);
      const row = this.runRow(runId);
      if (!row || row.node_id !== nodeId || row.assigned_hardware_hash !== hardwareHash || !row.lease_token || !row.lease_expires_at) return null;
      if (this.goals.load(runId)) return null;
      const job = JSON.parse(row.job_json) as Job;
      const current = job.steps[checkpoint];
      if (!current || current.id !== stepId) return null;
      const tokenDigest = createHash('sha256').update(leaseToken).digest('hex');
      const receipt = this.db.prepare(`SELECT retry_until FROM harness_checkpoint_resumes
        WHERE run_id=? AND resume_id=? AND previous_token_digest=? AND step_id=?`).get(runId, resumeId, tokenDigest, stepId);
      if (request.settlementOnly) {
        // A final receipt authorizes local cleanup only. An outstanding operator review still holds the phone.
        const settled = row.status !== 'running' && row.status !== 'queued' && row.review_state !== 'required'
          && (row.review_state === 'acknowledged' || row.result_json !== null);
        return receipt && settled ? 'settled' : null;
      }
      const handoff = request.handoffObservation ? this.db.prepare(
        'SELECT * FROM harness_handoffs WHERE request_id=? AND run_id=? AND step_id=? AND hardware_hash=?'
      ).get(request.handoffObservation.requestId, runId, stepId, hardwareHash) as HandoffRow | undefined : undefined;
      if (request.handoffObservation) {
        if (request.verifyAfterTap || !matchesHandoffObservation(handoff, request.handoffObservation, now)
          || (handoff.state === 'expired' && readHandoff(handoff).reply?.decision === 'blocked')) return null;
      } else if (request.verifyAfterTap ? current.action !== 'tap' || !current.after : !isReadOnlyStep(current) && current.action !== 'branch' && this.branchDisposition(job, checkpoint) !== 'unused') return null;
      if (row.result_json || this.hasCompletedStep(runId, stepId)) return null;
      const observation = (freshSince: number) => this.db.prepare(`SELECT connection_id FROM harness_verified_device_observations
        WHERE node_id=? AND hardware_hash=? AND connection='connected' AND last_seen_at>? AND last_seen_at>=?
          AND NOT EXISTS (SELECT 1 FROM harness_device_checks WHERE hardware_hash=?)
          AND NOT EXISTS (SELECT 1 FROM harness_screen_restores WHERE hardware_hash=?)`)
        .get(nodeId, hardwareHash, now - this.heartbeatMs, freshSince, hardwareHash, hardwareHash)?.connection_id;
      // Preserve the original recovery deadline across lost replies, including repeated rotations.
      // Older receipts have no deadline; capture their last known lease expiry on the first retry.
      const retryUntil = typeof receipt?.retry_until === 'number' ? receipt.retry_until
        : Math.max(row.lease_expires_at, handoff?.expires_at ?? 0) + checkpointGraceMs;
      if (row.status === 'running') {
        if (!receipt || row.lease_expires_at <= now) return null;
      } else if (row.status !== 'interrupted' || row.interruption_reason !== 'lease-expired' || row.review_state !== 'required'
        || (row.lease_token !== leaseToken && !receipt) || now >= retryUntil) return null;
      const receipts = this.stepReceipts(runId);
      let receiptIndex = 0;
      for (const [index, previous] of job.steps.slice(0, checkpoint).entries()) {
        if (receipts[receiptIndex]?.id === previous.id) receiptIndex++;
        else if (!isReadOnlyStep(previous) && previous.action !== 'branch' && this.branchDisposition(job, index) !== 'unused') return null;
      }
      if (receiptIndex !== receipts.length) return null; // Never rewind a cloud-confirmed checkpoint.
      const priorHandoffs = job.steps.slice(0, checkpoint).filter(step => step.action === 'handoff').map(step => step.id);
      const attemptedSteps = job.steps.slice(0, checkpoint + 1).map(step => step.id);
      if (this.db.prepare(`SELECT 1 FROM harness_handoffs WHERE run_id=? AND request_id<>? AND
          (state<>'completed' OR (challenge IS NULL AND step_id NOT IN (SELECT value FROM json_each(?))) OR
            (challenge IS NOT NULL AND step_id NOT IN (SELECT value FROM json_each(?)))) LIMIT 1`)
          .get(runId, handoff?.request_id ?? '', JSON.stringify(priorHandoffs), JSON.stringify(attemptedSteps))) return null;
      if (this.db.prepare(`SELECT 1 FROM harness_runs WHERE assigned_hardware_hash=? AND run_id<>?
          AND (status='running' OR review_state='required') LIMIT 1`).get(hardwareHash, runId)) return null;
      if ((job.versionConfig || job.apkId) && !this.db.prepare(`SELECT 1 FROM harness_events
          WHERE run_id=? AND json_extract(event_json,'$.kind')='started' LIMIT 1`).get(runId)) return null;
      if (row.status === 'running') {
        const connectionId = observation(0);
        if (typeof connectionId !== 'string') return 'device-unavailable';
        if (row.assigned_connection_id !== connectionId) {
          this.db.prepare('UPDATE harness_runs SET assigned_connection_id=? WHERE run_id=?').run(connectionId, runId);
        }
        return { leaseToken: row.lease_token, connectionId, leaseExpiresAt: row.lease_expires_at };
      }
      const connectionId = observation(row.lease_expires_at);
      if (typeof connectionId !== 'string') return 'device-unavailable';
      const token = randomUUID();
      const expires = now + this.leaseMs;
      invalidateWindowObservations(this.db, runId);
      this.db.prepare(`UPDATE harness_runs SET status='running', interruption_reason=NULL, review_state='clear',
        lease_token=?, lease_expires_at=?, assigned_connection_id=?, updated_at=? WHERE run_id=?`)
        .run(token, expires, connectionId, now, runId);
      this.db.prepare(`INSERT INTO harness_checkpoint_resumes (run_id,resume_id,previous_token_digest,step_id,retry_until) VALUES (?,?,?,?,?)
        ON CONFLICT (run_id) DO UPDATE SET resume_id=excluded.resume_id,previous_token_digest=excluded.previous_token_digest,
          step_id=excluded.step_id,retry_until=excluded.retry_until`)
        .run(runId, resumeId, tokenDigest, stepId, retryUntil);
      return { leaseToken: token, connectionId, leaseExpiresAt: expires };
    });
  }

  activeJob(nodeId: string, runId: string, leaseToken: string, deviceId?: string): Job | null {
    return this.transact(() => {
      const now = this.now();
      this.expireWork(now);
      const row = this.ownedRun(nodeId, runId, leaseToken);
      return !this.goals.load(runId) && this.hasActiveLease(row, now) && (!deviceId || deviceId === row.assigned_hardware_hash) && this.isAssignedConnectionFresh(row, now)
        ? JSON.parse(row.job_json) as Job : null;
    });
  }

  renew(nodeId: string, runId: string, leaseToken: string): { leaseExpiresAt: number } | null {
    return this.renewLease(nodeId, runId, leaseToken, false);
  }

  beginCase(nodeId: string, runId: string, leaseToken: string): { leaseExpiresAt: number } | null {
    return this.renewLease(nodeId, runId, leaseToken, true);
  }

  private renewLease(nodeId: string, runId: string, leaseToken: string, beginCase: boolean): { leaseExpiresAt: number } | null {
    return this.transact(() => {
      const now = this.now();
      this.expireWork(now);
      const row = this.ownedRun(nodeId, runId, leaseToken);
      if (!this.hasActiveLease(row, now) || !this.isAssignedConnectionFresh(row, now, !beginCase)) return null;
      if (beginCase && this.db.prepare(`
        UPDATE harness_build_preparations SET execution_started = 1 WHERE run_id = ?
      `).run(runId).changes !== 1) return null;
      const leaseExpiresAt = now + this.leaseMs;
      const update = this.db.prepare(`
        UPDATE harness_runs SET lease_expires_at = ?, updated_at = ?${beginCase ? ', case_started_at = coalesce(case_started_at, ?)' : ''}
        WHERE run_id = ? AND node_id = ? AND lease_token = ? AND status = 'running'
      `).run(leaseExpiresAt, now, ...(beginCase ? [now] : []), runId, nodeId, leaseToken);
      return update.changes === 1 ? { leaseExpiresAt } : null;
    });
  }

  handoff(nodeId: string, runId: string, leaseToken: string, stepId: string, mode: HandoffMode, challenge?: HumanChallenge, previousRequestId?: string,
    observation?: { requestId: string; observedAt: number }, operatorControls = false): {
    handoff: HandoffState; created: boolean;
  } | null {
    return this.transact(() => {
      const now = this.now();
      this.expireWork(now);
      const run = this.ownedRun(nodeId, runId, leaseToken);
      if (!this.hasActiveLease(run, now) || !this.isAssignedConnectionFresh(run, now)) return null;

      if (previousRequestId && !challenge) return null;
      const existing = this.db.prepare('SELECT * FROM harness_handoffs WHERE run_id=? AND step_id=? AND previous_request_id IS ?')
        .get(runId, stepId, previousRequestId ?? null) as HandoffRow | undefined;
      // A tester and a phone observation can resolve the same request concurrently.
      // Return the committed decision to a retry, including after a Runner restart.
      if (existing && (challenge ?? null) === existing.challenge && (!challenge || challenge === 'assertion-review') &&
        existing.state !== 'waiting' && existing.reply_json
        && (!observation || observation.requestId === existing.request_id)) {
        const closed = readHandoff(existing);
        if (['skipped','attested','stopped'].includes(closed.reply!.decision)) return {handoff:closed, created:false};
      }
      if (observation && (mode !== 'observe' || !matchesHandoffObservation(existing, observation, now)
        || existing.hardware_hash !== run.assigned_hardware_hash)) return null;
      if (existing) {
        const handoff = readHandoff(existing);
        if (handoff.challenge !== challenge) return null;
        if (!challenge && mode === 'open' && handoff.state === 'waiting' && !!existing.operator_controls !== operatorControls) {
          this.db.prepare('UPDATE harness_handoffs SET operator_controls=? WHERE request_id=?').run(Number(operatorControls), handoff.requestId);
        }
        if (challenge === 'manual-verification' && mode === 'observe' &&
          (handoff.reply?.decision !== 'confirmed' || observation || !['waiting', 'completed'].includes(handoff.state))) return null;
        if (observation && handoff.state === 'expired' && handoff.reply?.decision !== 'blocked') {
          // Expiry already charged the entire interval. Replace its end with the on-time device receipt once.
          this.db.prepare("UPDATE harness_handoffs SET state='completed',resolved_at=? WHERE request_id=?")
            .run(observation.observedAt, handoff.requestId);
          this.db.prepare('UPDATE harness_runs SET human_wait_ms=human_wait_ms-? WHERE run_id=?')
            .run(existing.expires_at - observation.observedAt, runId);
          this.reconcileHumanWait(runId, now);
          return { handoff: { ...handoff, state: 'completed' }, created: false };
        }
        if (handoff.state === 'waiting' && mode === 'open' && handoff.reply?.decision !== 'blocked') {
          // Only a fresh phone with the current lease reaches this branch. A long gap
          // produces one reminder and starts a fresh interval, never a burst of missed notices.
          if (existing.last_progress_at === null) {
            this.db.prepare('UPDATE harness_handoffs SET last_progress_at=? WHERE request_id=?').run(now, handoff.requestId);
          } else if (now - Math.max(existing.last_progress_at, existing.last_reminder_at ?? 0) >= handoffReminderMs) {
            this.db.prepare('UPDATE harness_handoffs SET reminder_count=reminder_count+1,last_reminder_at=? WHERE request_id=?')
              .run(now, handoff.requestId);
            handoff.reminderCount = existing.reminder_count + 1;
            handoff.lastReminderAt = now;
          }
        }
        if (handoff.state !== 'waiting' || mode === 'open') return { handoff, created: false };
        const next = mode === 'observe' ? 'completed' : now >= handoff.expiresAt ? 'expired'
          : handoff.reply?.decision === 'blocked' ? 'blocked' : 'waiting';
        if (next === 'waiting') return { handoff, created: false };
        this.db.prepare("UPDATE harness_handoffs SET state = ?, resolved_at = ? WHERE request_id = ? AND state = 'waiting'")
          .run(next, observation?.observedAt ?? now, handoff.requestId);
        return { handoff: { ...handoff, state: next }, created: false };
      }

      if (mode === 'expire' || !run.assigned_hardware_hash) return null;
      let previous: HandoffRow | undefined;
      if (previousRequestId) {
        previous = this.db.prepare('SELECT * FROM harness_handoffs WHERE request_id=? AND run_id=? AND step_id=?')
          .get(previousRequestId, runId, stepId) as HandoffRow | undefined;
        if (mode !== 'open' || !previous || !previous.challenge || previous.challenge === challenge || previous.challenge === 'membership') return null;
        // The Runner may have missed the response closing the previous request.
        if (previous.state === 'blocked') return { handoff: readHandoff(previous), created: false };
        if (previous.expires_at <= now || !['waiting','completed'].includes(previous.state)) return null;
      }
      const job = JSON.parse(run.job_json) as Job;
      if (this.db.prepare("SELECT 1 FROM harness_handoffs WHERE run_id=? AND state='waiting' AND request_id<>?").get(runId, previousRequestId ?? '')) return null;
      const step = job.steps.find((item) => item.id === stepId);
      if (!step) return null;
      const branched = job.steps.some(item => item.action === 'branch');
      if (branched && !this.isCurrentExecutionStep(job, step)) return null;
      let assertionDifference: string | undefined;
      if (challenge) {
        if (step.action === 'handoff' || mode !== 'open') return null;
        if (!this.isCurrentStep(job, stepId)) return null;
        if (challenge === 'pairing-button' && (!isReadOnlyStep(step) || !this.db.prepare(`
          SELECT 1 FROM harness_visual_turns WHERE run_id=? AND step_id=? AND situation='missing-target'
            AND decision='report' AND label='pairing-button' AND outcome IS NULL`).get(runId, stepId))) return null;
        if (challenge === 'manual-verification' && (step.action !== 'tap' || !step.manualVerification)) return null;
        if (challenge === 'assertion-review') {
          if (!operatorControls || job.buildCheckOnly || (step.action !== 'assertVisible' && step.action !== 'assertText')) return null;
          const reason = this.db.prepare(`
            SELECT review_reason FROM harness_visual_turns WHERE run_id=? AND step_id=?
              AND situation='missing-target' AND decision='report' AND label='assertion-review' AND outcome IS NULL
            ORDER BY round DESC LIMIT 1
          `).get(runId, stepId)?.review_reason;
          if (typeof reason !== 'string' || !reason) return null;
          const expected = step.action === 'assertText' ? step.expectedText : locatorDisplayText(step.target) || step.id;
          assertionDifference = `本步预期显示「${modelSafeText(expected).slice(0, 150)}」。${reason.slice(0, 400)}`;
        }
      } else {
        const completed = this.db.prepare("SELECT count(*) AS count FROM harness_handoffs WHERE run_id=? AND state='completed' AND challenge IS NULL").get(runId) as { count: number };
        if (step.action !== 'handoff' || !branched && job.steps.filter(s => s.action === 'handoff')[completed.count]?.id !== stepId) return null;
      }
      if (previous?.state === 'waiting') {
        const prior = readHandoff(previous);
        // A different prompt alone cannot override the operator's inability to
        // finish this one. A committed phone observation is already completed.
        const state = prior.reply?.decision === 'blocked' ? 'blocked' : 'completed';
        this.db.prepare('UPDATE harness_handoffs SET state=?,resolved_at=? WHERE request_id=?').run(state, now, prior.requestId);
        if (state === 'blocked') return { handoff: { ...prior, state }, created: false };
      }
      let prompt = step.action === 'handoff' ? step.prompt : assertionDifference ?? challengeInstructions[challenge!];
      if (challenge === 'pairing-button') {
        const goal = job.businessContext?.goal;
        const expected = step.action === 'assertText' ? step.expectedText : locatorDisplayText(step.target);
        // Show approved case text in the operator prompt. The screenshot and the model's prose stay out of it.
        if (goal && goal.length <= 200) prompt = '本次测试目标为「' + modelSafeText(goal) + '」。' + prompt;
        prompt += expected && expected.length <= 160
          ? '按完后 Runner 会核对手机是否显示「' + modelSafeText(expected) + '」。'
          : '按完后 Runner 会复查步骤「' + step.id + '」指定的控件和完成条件。';
      }
      if (step.action === 'tap' && challenge === 'manual-verification' && step.manualVerification) {
        prompt = '请在这台手机核对。' + step.manualVerification.replace(/[。.!！]+$/u, '') + '。符合要求后点「确认并继续」。无法完成可点「无法处理」。';
      }
      if (step.action === 'tap' && challenge === 'picker' && step.picker) {
        prompt = pickerDescription(step.picker) + '。如果已取消，请重新打开选择器。选好并返回被测应用后会自动核验。';
      }
      if (step.action === 'tap' && challenge === 'permission' && step.permission) {
        const setting = job.platform === 'ios' ? 'iPhone「设置」中被测 App 的权限页' : '手机「应用信息 → 权限」';
        const correction = step.permission.requirePrompt
          ? '本条需要看到权限弹窗。若已误选或弹窗没出现，请保留现场并反馈。'
          : '如果点错了或没有弹窗，请在' + setting + '核对这项权限，按约定调整后返回 App。找不到该选项，或权限已经正确但业务仍异常，请保留现场并反馈。';
        prompt = permissionDescription(step.permission) + '。' + correction;
        if (step.permission.kind === 'location' && step.permission.choice !== 'deny' && !step.permission.accuracy) {
          prompt += '如果手机还要求选择精确或大致位置，请先确认本次需要哪种精度。';
        }
      }
      const handoff: HandoffState = {
        requestId: randomUUID(), runId, caseId: job.caseId, stepId, deviceId: run.assigned_hardware_hash,
        prompt,
        ...(challenge ? { challenge } : {}), state: mode === 'open' ? 'waiting' : 'completed', recheckRevision: 0, reminderCount: 0,
        expiresAt: previous?.expires_at ?? now + (step.action === 'handoff' ? step.waitMs : job.humanWaitMs ?? handoffWaitMs),
      };
      this.db.prepare(`
        INSERT INTO harness_handoffs (request_id, run_id, case_id, step_id, hardware_hash, prompt, state, expires_at, resolved_at, challenge, previous_request_id, last_progress_at, opened_at, operator_controls)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(handoff.requestId, runId, job.caseId, stepId, handoff.deviceId, handoff.prompt, handoff.state, handoff.expiresAt,
        mode === 'observe' ? now : null, challenge ?? null, previousRequestId ?? null, now, mode === 'open' ? now : null, Number(operatorControls && (!challenge || challenge === 'assertion-review')));
      if (mode === 'open') {
        this.db.prepare('UPDATE harness_runs SET human_requests=human_requests+1 WHERE run_id=?').run(runId);
      }
      return { handoff, created: mode === 'open' };
    });
  }

  runInputs(runId: string, limit = 16) {
    return (this.db.prepare('SELECT seq,note,created_at AS at FROM harness_run_inputs WHERE run_id=? ORDER BY seq DESC LIMIT ?')
      .all(runId, limit) as { seq: number; note: string; at: number }[]).reverse();
  }

  runObservationVersion(runId: string): string {
    const row = this.db.prepare(`SELECT (SELECT max(seq) FROM harness_run_inputs WHERE run_id=?) AS input,
      (SELECT max(id) FROM harness_run_phone_changes WHERE run_id=?) AS phone`).get(runId, runId)!;
    return [row.input ?? 0, row.phone ?? 0].join('/');
  }

  addRunInput(runId: string, turnId: string, note: string) {
    return this.transact(() => {
      const now = this.now();
      this.expireWork(now);
      const run = this.db.prepare('SELECT status FROM harness_runs WHERE run_id=?').get(runId);
      if (!run) return null;
      const seen = this.db.prepare('SELECT seq,note FROM harness_run_inputs WHERE run_id=? AND turn_id=?').get(runId, turnId);
      if (seen) {
        if (seen.note !== note) throw new StoreConflict('同一条补充的内容已改变。');
        return { accepted: true, seq: Number(seen.seq) };
      }
      if (run.status !== 'running') return { accepted: false };
      const result = this.db.prepare('INSERT INTO harness_run_inputs(run_id,turn_id,note,created_at) VALUES(?,?,?,?)').run(runId, turnId, note, now);
      // A saved recommendation may have been returned before a response was lost.
      // A retry must observe again after new input, even after a server restart.
      invalidatePendingVisualActions(this.db, runId);
      this.db.prepare(`UPDATE harness_handoffs SET recheck_revision=recheck_revision+1,last_progress_at=?
        WHERE run_id=? AND state='waiting' AND expires_at>? AND json_extract(reply_json,'$.decision') IS NOT 'blocked'`).run(now,runId,now);
      return { accepted: true, seq: Number(result.lastInsertRowid) };
    });
  }

  runHandoffs(runId: string, { operatorView = false } = {}): HandoffState[] {
    const rows = this.db.prepare('SELECT * FROM harness_handoffs WHERE run_id=? ORDER BY rowid').all(runId) as HandoffRow[];
    return rows.map(row => operatorView || row.challenge === 'assertion-review' ? this.operatorHandoff(row) : readHandoff(row));
  }

  private readObservationContext(requestId: string): FieldContext | null {
    const row = this.db.prepare(`SELECT h.*, r.job_json, r.status, d.name AS device_name,
      json_extract(b.batch_json, '$.cases['||e.position||'].title') AS case_title
      FROM harness_handoffs h JOIN harness_runs r ON r.run_id=h.run_id
      LEFT JOIN harness_batch_entries e ON e.run_id=r.run_id LEFT JOIN harness_batches b ON b.batch_id=e.batch_id
      LEFT JOIN harness_devices d ON d.hardware_hash=h.hardware_hash
      WHERE h.request_id=?`).get(requestId) as
      (HandoffRow & Pick<RunRow, 'job_json' | 'status'> & { case_title: string | null; device_name: string | null }) | undefined;
    if (!row) return null;
    const job = JSON.parse(row.job_json) as Job;
    const stepIndex = job.steps.findIndex(step => step.id === row.step_id);
    const step = job.steps[stepIndex];
    if (!step) return null;
    const observations = this.db.prepare(`SELECT turn_id AS turnId, note, guidance, created_at AS createdAt
      FROM harness_handoff_observations WHERE request_id=? ORDER BY rowid`).all(requestId) as FieldObservation[];
    const active = row.state === 'waiting' && row.expires_at > this.now() && row.status === 'running'
      && (!row.reply_json || JSON.parse(row.reply_json).decision !== 'blocked');
    return { request: this.operatorHandoff(row), active, observations, business: job.businessContext, step, prompt: row.prompt,
      events: this.recentRunEvents(row.run_id), stepNumber: stepIndex + 1,
      caseTitle: row.case_title ?? undefined, deviceName: row.device_name ?? undefined };
  }

  handoffObservationContext(requestId: string) {
    return this.readObservationContext(requestId);
  }

  saveHandoffObservation(requestId: string, expectedTurns: number, turnId: string, note: string, guidance: string): FieldContext | null {
    return this.transact(() => {
      const thread = this.readObservationContext(requestId);
      if (!thread) return null;
      const existing = thread.observations.find(observation => observation.turnId === turnId);
      if (existing) {
        if (existing.note !== note) throw new StoreConflict('同一条反馈的内容已变化，请刷新。');
        return thread;
      }
      if (!thread.active) throw new StoreConflict('这一步已停止接收现场反馈。');
      if (thread.observations.length !== expectedTurns) throw new StoreConflict('已有新的现场反馈，请刷新后再描述。');
      const createdAt = this.now();
      this.db.prepare('INSERT INTO harness_handoff_observations(request_id,turn_id,note,guidance,created_at) VALUES(?,?,?,?,?)')
        .run(requestId, turnId, note, guidance, createdAt);
      this.db.prepare('UPDATE harness_handoffs SET last_progress_at=?, recheck_revision=recheck_revision+operator_controls WHERE request_id=?').run(createdAt, requestId);
      if (thread.request.operatorControls) thread.request.recheckRevision = (thread.request.recheckRevision ?? 0) + 1;
      thread.observations.push({ turnId, note, guidance, createdAt });
      return thread;
    });
  }

  listHandoffs(nodeId?: string, waitingOnly = false): HandoffState[] {
    return this.transact(() => {
      this.expireWork(this.now());
      const node = nodeId ?? null;
      const rows = this.db.prepare(`
        WITH scoped AS NOT MATERIALIZED (
          SELECT handoff.*, handoff.rowid AS sequence FROM harness_handoffs handoff
          WHERE ${waitingOnly ? "handoff.state='waiting' AND" : ''} (? IS NULL OR EXISTS (
            SELECT 1 FROM harness_runs run WHERE run.run_id = handoff.run_id AND run.node_id = ?
          ))
        )
        SELECT * FROM scoped ORDER BY (state = 'waiting') DESC, sequence DESC
        LIMIT max(100, (SELECT count(*) FROM scoped WHERE state = 'waiting'))
      `).all(node, node) as HandoffRow[];
      return rows.map(row => this.operatorHandoff(row));
    });
  }

  private operatorHandoff(row: HandoffRow): HandoffState {
    const handoff = readHandoff(row);
    if (handoff.challenge === 'assertion-review') {
      if (this.db.prepare(`SELECT 1 FROM harness_visual_turns WHERE run_id=? AND step_id=?
        AND label='assertion-review' AND review_screenshot IS NOT NULL`).get(row.run_id, row.step_id)) handoff.hasReviewScreenshot = true;
      if (row.operator_controls && handoff.state === 'waiting' && handoff.expiresAt > this.now()) handoff.operatorControls = true;
      return handoff;
    }
    if (handoff.state === 'waiting' && handoff.expiresAt > this.now() && handoff.reply?.decision !== 'blocked') {
      if (!handoff.challenge || handoff.challenge === 'permission') {
        if (row.operator_controls && !handoff.challenge) handoff.operatorControls = true;
        const events = `SELECT json_extract(event_json,'$.message') AS hint FROM harness_events
          WHERE run_id=? AND json_extract(event_json,'$.stepId')=? AND json_extract(event_json,'$.kind')='recovery'`;
        const overlay = this.db.prepare(events + ' AND hint IN (SELECT value FROM json_each(?)) ORDER BY sequence DESC LIMIT 1')
          .get(row.run_id, row.step_id, overlayEventMessages) as { hint: string } | undefined;
        if (overlay && overlay.hint !== explicitOverlayCleared) {
          return { ...handoff, prompt: overlay.hint, guidance: handoff.prompt };
        }
        const latest = !handoff.challenge && this.db.prepare(events +
          ' AND (hint IN (SELECT value FROM json_each(?)) OR hint LIKE ? OR hint LIKE ?) ORDER BY sequence DESC LIMIT 1')
          .get(row.run_id, row.step_id, JSON.stringify([explicitOverlayCleared, ...monitoringHints, partialHandoffHint, originalHandoffHint, waitingAfterRecheckHint]),
            ...monitoringHints.map(hint => hint + ' 当前%')) as { hint: string } | undefined;
        if (latest && latest.hint !== explicitOverlayCleared && latest.hint !== originalHandoffHint) {
          return { ...handoff, prompt: latest.hint, guidance: handoff.prompt, ...(monitoringHint(latest.hint) ? {monitoring:true} : {}) };
        }
      }
      const guidance = readHandoffVisionGuidance(this.db, handoff.requestId, handoff.recheckRevision ?? 0);
      if (guidance) handoff.guidance = guidance;
    }
    return handoff;
  }

  requestHandoffRecheck(requestId: string, turnId: string): { handoff: HandoffState; accepted: boolean } | null {
    return this.transact(() => {
      const now = this.now();
      this.expireWork(now);
      const row = this.db.prepare('SELECT * FROM harness_handoffs WHERE request_id=?').get(requestId) as HandoffRow | undefined;
      if (!row) return null;
      const handoff = row.challenge === 'assertion-review' ? this.operatorHandoff(row) : readHandoff(row);
      if (handoff.state !== 'waiting' || handoff.expiresAt <= now || handoff.reply?.decision === 'blocked') return { handoff, accepted: false };
      const inserted = this.db.prepare('INSERT OR IGNORE INTO harness_handoff_rechecks(request_id,turn_id) VALUES(?,?)').run(requestId, turnId);
      if (!inserted.changes) return { handoff, accepted: false };
      this.db.prepare('UPDATE harness_handoffs SET recheck_revision=recheck_revision+1,last_progress_at=? WHERE request_id=?').run(now, requestId);
      return { handoff: { ...handoff, recheckRevision: row.recheck_revision + 1 }, accepted: true };
    });
  }

  replyToHandoff(requestId: string, reply: HandoffReply, source: HandoffReplySource): HandoffState | null {
    return this.replyToHandoffOutcome(requestId, reply, source)?.handoff ?? null;
  }

  replyToHandoffOutcome(requestId: string, reply: HandoffReply, source: HandoffReplySource):
    { handoff: HandoffState; accepted: boolean } | null {
    return this.transact(() => {
      const now = this.now();
      this.expireWork(now);
      const read = this.db.prepare('SELECT * FROM harness_handoffs WHERE request_id = ?');
      const existing = read.get(requestId) as HandoffRow | undefined;
      if (!existing) return null;
      const handoff = readHandoff(existing);
      if (handoff.state !== 'waiting' || handoff.expiresAt <= now || handoff.reply) return { handoff, accepted: false };
      if (reply.decision === 'attested' || reply.decision === 'skipped' || reply.decision === 'stopped') {
        const run = this.runRow(handoff.runId);
        const review = handoff.challenge === 'assertion-review' && reply.decision !== 'attested';
        if (source !== 'admin' || !existing.operator_controls || (handoff.challenge && !review) || run?.status !== 'running'
          || !this.isCurrentStep(JSON.parse(run.job_json) as Job, handoff.stepId)) return {handoff, accepted:false};
        const response = {...reply, source};
        const state: HandoffState['state'] = reply.decision === 'stopped' ? 'blocked' : 'completed';
        this.db.prepare('UPDATE harness_handoffs SET reply_json=?,state=?,resolved_at=? WHERE request_id=?')
          .run(JSON.stringify(response), state, now, requestId);
        const resolved = review ? this.operatorHandoff(read.get(requestId) as HandoffRow) : { ...handoff, reply: response, state };
        return { handoff: resolved, accepted: true };
      }
      if (handoff.challenge === 'assertion-review') return { handoff, accepted: false };
      const manual = handoff.challenge === 'manual-verification';
      if ((reply.decision === 'confirmed' && (!manual || source !== 'admin')) || (manual && reply.decision === 'recheck')) {
        return { handoff, accepted: false };
      }
      const response = { ...reply, source };
      this.db.prepare("UPDATE harness_handoffs SET reply_json = ?, last_progress_at = ? WHERE request_id = ? AND state = 'waiting' AND reply_json IS NULL")
        .run(JSON.stringify(response), now, requestId);
      return { handoff: { ...handoff, reply: response }, accepted: true };
    });
  }

  appendEvent(nodeId: string, runId: string, leaseToken: string, event: JobEvent): boolean {
    return this.transact(() => {
      const now = this.now();
      this.expireWork(now);
      const run = this.ownedRun(nodeId, runId, leaseToken);
      if (!run) return false;

      const encoded = encodePayload(event);
      const existing = this.db.prepare('SELECT event_json FROM harness_events WHERE run_id=? AND sequence=?').get(runId, event.sequence);
      if (existing) {
        if (existing.event_json === encoded) return true;
        // A previous Cloud may have accepted a retry with only the new wire field omitted.
        if (event.completionSource === 'observed-transition') {
          return existing.event_json === encodePayload({ ...event, completionSource: undefined });
        }
        return !!event.installPrompt && existing.event_json === encodePayload({ ...event, installPrompt: undefined });
      }
      if (event.installPrompt) {
        const job = JSON.parse(run.job_json) as Job;
        const build = job.versionConfig;
        const android = build?.installMode === 'android_oss' ? build : undefined;
        const matches = event.installPrompt === 'testflight' ? job.platform === 'ios' && build?.installMode === 'ios_testflight'
          : job.platform === 'android' && (event.installPrompt === 'android-download'
            ? android?.delivery === 'phone' : Boolean(job.apkId || android?.delivery === 'runner'));
        if (job.buildCheckOnly || !matches) return false;
      }
      if (event.handoffRead && !this.db.prepare(`SELECT 1 FROM harness_handoffs
        WHERE request_id=? AND run_id=? AND step_id=? AND opened_at IS NOT NULL`).get(event.handoffRead.requestId, runId, event.stepId ?? '')) return false;
      if (event.kind === 'step' && (event.branchPath || event.completionSource === 'branch-not-taken' || run.job_json.includes('"action":"branch"'))) {
        const job = JSON.parse(run.job_json) as Job;
        const index = job.steps.findIndex(s => s.id === event.stepId);
        if (index < 0 || !this.isCurrentStep(job, job.steps[index].id)) return false;
        const disposition = this.branchDisposition(job, index);
        if (disposition === 'undecided' || (disposition === 'unused') !== (event.completionSource === 'branch-not-taken')
          || (job.steps[index].action === 'branch') !== !!event.branchPath) return false;
      }
      if (event.completionSource && event.completionSource !== 'branch-not-taken') {
        const job = JSON.parse(run.job_json) as Job;
        const index = job.steps.findIndex(step => step.id === event.stepId);
        const step = job.steps[index];
        if (!step || !this.isCurrentStep(job, step.id)) return false;
        if (event.completionSource === 'operator-skipped' || (step.action === 'handoff' && event.completionSource === 'operator-confirmed')) {
          if (!this.db.prepare(`SELECT 1 FROM harness_handoffs WHERE run_id=? AND step_id=? AND state='completed'
            AND challenge IS ? AND json_extract(reply_json,'$.source')='admin' AND json_extract(reply_json,'$.decision')=?`)
            .get(runId, step.id, step.action === 'handoff' ? null : 'assertion-review',
              event.completionSource === 'operator-skipped' ? 'skipped' : 'attested')) return false;
        } else if (event.completionSource === 'operator-confirmed') {
          if (step.action !== 'tap' || !step.manualVerification || !this.db.prepare(`
            SELECT 1 FROM harness_handoffs WHERE run_id=? AND step_id=? AND state='completed'
              AND challenge='manual-verification' AND json_extract(reply_json,'$.decision')='confirmed'`).get(runId, step.id)) return false;
        } else if (event.completionSource === 'observed-transition') {
          const start = job.steps[index - 1];
          if (!declaresHandoffTransition(start, step) || !this.db.prepare(`
            SELECT 1 FROM harness_events WHERE run_id=? AND sequence<? AND json_extract(event_json,'$.stepId')=?
              AND json_extract(event_json,'$.kind')='step' AND json_extract(event_json,'$.completionSource') IS NULL
          `).get(runId, event.sequence, start.id) || !this.db.prepare(`
            SELECT 1 FROM harness_handoffs WHERE run_id=? AND step_id=? AND hardware_hash=? AND challenge IS NULL
              AND state='completed' AND resolved_at>=opened_at AND resolved_at<expires_at
              AND (reply_json IS NULL OR json_extract(reply_json,'$.decision') IN ('recheck','blocked'))
          `).get(runId, step.id, run.assigned_hardware_hash)) return false;
        } else {
          const handoff = job.steps.slice(0, index).reverse().find(item => item.action === 'handoff');
          if (step.action !== 'tap' || !step.externalCompletion || !handoff ||
            !this.db.prepare("SELECT 1 FROM harness_handoffs WHERE run_id=? AND step_id=? AND state='completed' AND challenge IS NULL")
              .get(runId, handoff.id)) return false;
        }
      }
      if (event.kind === 'step' && this.db.prepare(
        "SELECT 1 FROM harness_handoffs WHERE run_id=? AND step_id=? AND challenge IS NOT NULL AND state<>'completed'",
      ).get(runId, event.stepId ?? '')) return false;
      if (event.transport && (run.platform !== 'ios' || !iosConnectionCheckMode(runId, (JSON.parse(run.job_json) as Job).caseId))) return false;
      let diagnosticContext: string | null = null;
      if (event.diagnostic) {
        const { component } = event.diagnostic;
        if (!run.assigned_hardware_hash || (component === 'wda' && run.platform !== 'ios')
          || ((component === 'adb' || component === 'uiautomator2') && run.platform !== 'android')) return false;
        const context = this.db.prepare(`SELECT r.node_id AS nodeId, r.assigned_hardware_hash AS deviceId, r.platform,
          json_extract(r.job_json,'$.caseId') AS caseId, json_extract(r.job_json,'$.caseVersion') AS caseVersion,
          json_extract(d.report_json,'$.model') AS model, json_extract(d.report_json,'$.osVersion') AS osVersion,
          m.version AS runnerVersion, m.arch AS runnerArch
          FROM harness_runs r LEFT JOIN harness_device_observations d ON d.node_id=r.node_id AND d.device_id=r.assigned_hardware_hash
          LEFT JOIN harness_mac_builds m ON m.node_id=r.node_id WHERE r.run_id=?`).get(runId);
        diagnosticContext = JSON.stringify(context, (_key, value) => value ?? undefined);
      }
      this.db.prepare(`
        INSERT INTO harness_events (run_id, sequence, event_json, diagnostic_context) VALUES (?, ?, ?, ?)
      `).run(runId, event.sequence, encoded, diagnosticContext);
      if (event.kind === 'recovery' && event.stepId && monitoringHint(event.message)) {
        this.db.prepare("UPDATE harness_handoffs SET last_progress_at=? WHERE run_id=? AND step_id=? AND state='waiting' AND challenge IS NULL").run(now, runId, event.stepId);
      }
      if (event.kind === 'recovery' && event.stepId && pickerReturnHints.has(event.message)) {
        const job = JSON.parse(run.job_json) as Job;
        const step = job.steps.find(s => s.id === event.stepId);
        if (step?.action === 'tap' && step.picker) {
          const prompt = pickerReturnHints.get(event.message)! + pickerDescription(step.picker) + '。选好后会自动核验。';
          this.db.prepare("UPDATE harness_handoffs SET prompt=?,last_progress_at=? WHERE run_id=? AND step_id=? AND challenge='picker' AND state='waiting'")
            .run(prompt, now, runId, event.stepId);
        }
      }
      if (['completed', 'interrupted'].includes(run.status) && (event.handoffRead || (event.kind === 'warning' && event.message === unlockPauseMessage))) {
        this.reconcileHumanWait(runId, run.updated_at);
      }
      if (run.status === 'interrupted' && run.review_state === 'required' && run.result_json &&
          JSON.parse(run.result_json).verdict === 'passed') {
        this.reconcileLatePass(run, now);
      }
      if (event.kind === 'step' && event.stepId && event.recoveryReceipt?.outcome === 'verified' && this.hasActiveLease(run, now)) {
        verifyVisualReceipt(this.db, runId, event.stepId, event.recoveryReceipt.round);
      }
      return true;
    });
  }

  // Older runners used "blocked" for both infrastructure failures and inconclusive observations.
  private classifyObservation(job: Job, result: JobResult, status: RunStatus): JobResult {
    if (result.verdict === 'passed') {
      // Legacy runners closed the request as soon as the end screen became readable.
      // Opening it first (including behind an overlay) is no evidence of an action.
      const unseen = job.steps.find(step => step.action === 'handoff' && step.verifyAction && !this.db.prepare(`
        SELECT 1 FROM harness_events WHERE run_id=? AND json_extract(event_json,'$.stepId')=?
          AND json_extract(event_json,'$.kind')='step' AND json_extract(event_json,'$.completionSource') IN ('observed-transition','branch-not-taken')`
      ).get(job.runId, step.id));
      return unseen ? { ...result, verdict: 'inconclusive', stepId: unseen.id,
        message: '接手时已看到完成页面，未观察到本次要求的操作。' } : result;
    }
    if ((result.verdict !== 'blocked' && result.verdict !== 'needs-review') || !result.stepId || result.preparationIssue || job.buildCheckOnly ||
        iosConnectionCheckMode(job.runId, job.caseId)) return result;
    const step = job.steps.find(item => item.id === result.stepId);
    if (!step || step.action === 'handoff') return result;
    if (result.verdict === 'needs-review') {
      if (status === 'interrupted' || result.message !== pendingRecoveryNavigation ||
          (step.action !== 'wait' && step.action !== 'assertVisible' && step.action !== 'assertText')) return result;
      const intent = this.db.prepare(`
        SELECT json_extract(event_json,'$.message') AS message FROM harness_events
        WHERE run_id=? AND json_extract(event_json,'$.stepId')=? AND json_extract(event_json,'$.kind')='recovery'
          AND json_extract(event_json,'$.message') LIKE '已记录导航意图，%'
          AND NOT EXISTS (SELECT 1 FROM harness_handoffs WHERE run_id=? AND step_id=?)
        ORDER BY sequence DESC LIMIT 1
      `).get(job.runId, step.id, job.runId, step.id);
      const message = String(intent?.message);
      const label = /^已记录导航意图，定位到唯一的“([^”]+)”入口。$/u.exec(message)?.[1];
      const liveRound = /^已记录导航意图，已定位到第 ([1-3]) 轮现场核实的唯一页签。$/u.exec(message)?.[1];
      if (!label && !liveRound) return result;
      if (!label || !allowedVisualNavigation(job.recovery?.navigationLabels).includes(label)) {
        if (!allowsLiveNavigation(job, step)) return result;
        const turn = this.db.prepare(`SELECT round, situation, decision, label, outcome FROM harness_visual_turns
          WHERE run_id=? AND step_id=? ORDER BY round DESC LIMIT 1`).get(job.runId, step.id);
        if (turn?.situation !== 'missing-target' || turn.decision !== 'navigate' || turn.outcome !== null || typeof turn.label !== 'string') return result;
        if (liveRound ? turn.round !== Number(liveRound) || !isLiveTabKey(turn.label) : turn.label !== label || !isLiveNavigationTab(turn.label)) return result;
      }
      return { ...result, verdict: 'inconclusive', message: `已记录导航操作${label ? '「' + label + '」' : '（现场页签）'}。未能核实目标页面，未重复点击。` };
    }
    if (step.action === 'tap') {
      if (step.purpose === 'navigation' && step.after && !step.repeatSafe && !step.externalCompletion &&
          result.message === '未能核实指定页面是否已打开。这条用例已结束，未再次点击。') return { ...result, verdict: 'inconclusive' };
      return result;
    }
    if (result.message === '截图或云端视觉判断暂不可用，原步骤尚未核实') return { ...result, verdict: 'inconclusive' };
    if (result.message !== legacyUnreadablePage) return result;
    // A preparation timeout had the same text. Require positive evidence from this step's execution.
    const last = this.db.prepare(`SELECT json_extract(event_json,'$.kind') AS kind,
      json_extract(event_json,'$.diagnostic.stage') AS stage, json_extract(event_json,'$.diagnostic.code') AS code
      FROM harness_events WHERE run_id=? AND (
        (json_extract(event_json,'$.stepId')=? AND (
          (json_extract(event_json,'$.kind')='recovery' AND json_extract(event_json,'$.message')='页面读取中断，正在本机重新读取并核对当前步骤。')
          OR json_extract(event_json,'$.diagnostic.stage')='execute'))
        OR json_extract(event_json,'$.diagnostic.stage') IN ('prepare','open','reopen','resume'))
      ORDER BY sequence DESC LIMIT 1`).get(job.runId, result.stepId);
    if (last?.kind === 'recovery' || (last?.stage === 'execute' && last.code === 'ui-unavailable')) {
      return { ...result, verdict: 'inconclusive' };
    }
    return result;
  }

  private readSummary(row: SummaryRunRow): RunSummary {
    const job = JSON.parse(row.job_json) as Job;
    const result = row.result_json === null ? undefined : this.classifyObservation(job, JSON.parse(row.result_json) as JobResult, row.status);
    if (result?.verdict === 'passed' && row.status === 'interrupted' && row.review_state === 'required') {
      result.verdict = 'needs-review';
      result.message = 'Runner 已补传通过结果，本次执行仍待核实。';
    }
    const installPrompt = row.status === 'running' && !job.buildCheckOnly && (job.apkId || job.versionConfig)
      ? this.db.prepare(`SELECT json_extract(event_json,'$.installPrompt') AS kind, json_extract(event_json,'$.message') AS instruction
        FROM harness_events WHERE run_id=? AND json_extract(event_json,'$.kind') IN ('preparation','started')
        ORDER BY sequence DESC LIMIT 1`).get(row.run_id) as RunSummary['installPrompt'] : undefined;
    const activeStep = row.status === 'running' && job.steps[row.completed_steps ?? 0];
    const latest = activeStep && this.db.prepare(`SELECT sequence, json_extract(event_json,'$.kind') AS kind, json_extract(event_json,'$.message') AS message
      FROM harness_events WHERE run_id=? AND json_extract(event_json,'$.stepId')=? AND json_extract(event_json,'$.kind') IN ('recovery','warning')
      ORDER BY sequence DESC LIMIT 1`).get(row.run_id, activeStep.id) as {sequence: number; kind: string; message: string} | undefined;
    // These two recovery receipts use the existing Runner wire format. A heartbeat or a legacy
    // reconnection message only confirms the device transport.
    let stepMonitoring: RunSummary['stepMonitoring'];
    if (activeStep && latest) {
      stepMonitoring = {stepId: activeStep.id, sequence: latest.sequence, message: latest.message};
      if (latest.kind === 'recovery') {
        if (latest.message.startsWith('设备已重新连接，正在等待目标 App 窗口。')) stepMonitoring.windowRecovery = 'waiting';
        if (latest.message === '已读到目标 App 的可见窗口，从保存的步骤继续。') stepMonitoring.windowRecovery = 'verified';
        if (stepMonitoring.windowRecovery && row.window_invalid_through !== null && latest.sequence <= row.window_invalid_through) {
          delete stepMonitoring.windowRecovery;
          stepMonitoring.message = '等待 Runner 重新核对设备连接与目标 App 窗口。';
        }
      }
    }
    if (result && row.has_screenshot !== undefined) {
      if (row.has_screenshot) result.screenshotScope ??= 'viewport';
      else delete result.screenshotScope;
    }
    return {
      ...(stepMonitoring ? { stepMonitoring } : {}),
      ...(row.batch_id ? { batchId: row.batch_id } : {}),
      ...(row.completed_steps == null ? {} : { completedSteps: row.completed_steps }),
      ...(row.claimed_at == null ? {} : { claimedAt: row.claimed_at }),
      ...(row.case_started_at == null ? {} : { caseStartedAt: row.case_started_at }),
      ...(row.human_requests ? { humanRequests: row.human_requests } : {}),
      ...(row.human_requests || row.human_wait_ms !== 0 ? { humanWaitMs: row.human_wait_ms } : {}),
      ...(installPrompt?.kind ? { installPrompt: { kind: installPrompt.kind, instruction: installPrompt.instruction } } : {}),
      job,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(row.node_id === null ? {} : { nodeId: row.node_id }),
      ...(row.assigned_hardware_hash === null ? {} : { deviceId: row.assigned_hardware_hash }),
      ...(row.lease_expires_at === null ? {} : { leaseExpiresAt: row.lease_expires_at }),
      ...(row.review_state === 'required' ? { reviewPending: true } : {}),
      ...(row.interruption_reason === null ? {} : { interruptionReason: row.interruption_reason }),
      ...(result ? { result } : {}),
    };
  }

  private windowTransport(runId: string): 'wired' | 'wifi' | undefined {
    const receipt = this.db.prepare(`SELECT json_extract(event_json,'$.transport') transport FROM harness_events
      WHERE run_id=? AND json_extract(event_json,'$.stepId')='read-window' AND json_extract(event_json,'$.kind')='step'
      ORDER BY sequence DESC LIMIT 1`).get(runId);
    return receipt?.transport === 'wired' || receipt?.transport === 'wifi' ? receipt.transport : undefined;
  }

  complete(nodeId: string, runId: string, leaseToken: string, result: JobResult): boolean {
    return this.transact(() => {
      const now = this.now();
      this.expireWork(now);
      const row = this.ownedRun(nodeId, runId, leaseToken);
      if (!row || this.goals.load(runId)) return false;

      // Older runners may report a click receipt as a successful business assertion.
      const job = JSON.parse(row.job_json) as Job;
      if (result.screenshotScope && !result.screenshot?.startsWith('iVBORw0KGgo')) {
        result = { ...result };
        delete result.screenshotScope;
        delete result.screenshot;
      }
      if (result.screenshotScope === 'document') {
        const last = job.steps.at(-1);
        const readOnlyPage = last && (last.action === 'wait' || last.action === 'assertText' || last.action === 'assertVisible');
        const uncertainNavigation = last?.action === 'tap' && last.purpose === 'navigation' &&
          !!last.after && !last.repeatSafe && !last.externalCompletion && result.verdict !== 'passed';
        const finalStep = last && (result.stepId === last.id || (result.stepId === undefined && result.verdict === 'passed'));
        if (!job.publicDocumentScreenshot || job.buildCheckOnly || result.preparationIssue || !last ||
            !finalStep || (!readOnlyPage && !uncertainNavigation)) {
          result = { ...result };
          delete result.screenshotScope;
          delete result.screenshot;
        }
      }
      const unverifiedTap = result.verdict === 'passed' && job.steps.find((step, i) => step.action === 'tap' && !step.after && this.branchDisposition(job, i) !== 'unused');
      const mode = result.verdict === 'passed' && iosConnectionCheckMode(runId, job.caseId);
      let probeIssue: string | undefined;
      if (mode) {
        const transport = this.windowTransport(runId);
        if (!transport) probeIssue = '缺少已核实实际通道的窗口读取回执，请检查 Runner 版本后重试。';
        else if (mode !== 'current' && transport !== (mode === 'usb' ? 'wired' : 'wifi')) {
          probeIssue = '窗口读取未核实到请求的实际传输方式，请检查连接与 Runner 版本后再试。';
        }
      }
      const operatorDecision = this.db.prepare(`
        SELECT step_id, json_extract(reply_json,'$.decision') AS decision FROM harness_handoffs WHERE run_id=?
          AND (challenge IS NULL OR challenge='assertion-review') AND (json_extract(reply_json,'$.decision')='stopped'
            OR (json_extract(reply_json,'$.decision')='skipped' AND ?='passed'))
          ORDER BY (json_extract(reply_json,'$.decision')='stopped') DESC, rowid LIMIT 1`).get(runId,result.verdict);
      const effectiveResult: JobResult = operatorDecision ? {...result, verdict:'inconclusive', stepId:String(operatorDecision.step_id),
        message:operatorDecision.decision === 'stopped' ? '测试员已终止本条用例。' : '测试员选择跳过，本步未核实。'} : probeIssue ? { ...result, verdict: 'blocked', stepId: 'read-window', message: probeIssue } : unverifiedTap ? {
        ...result, verdict: 'blocked', stepId: unverifiedTap.id,
        message: '已收到点击回执，但该步骤未配置点击后的验证条件，业务结果未核实。',
      } : result.verdict === 'passed' ? result : this.classifyObservation(job, result, row.status);
      // Preserve the Runner receipt. readSummary and statistics use the action evidence
      // available when they are read, including a transition uploaded after the result.
      const encoded = encodePayload(effectiveResult);
      if (row.result_json !== null) {
        if (row.result_json === encoded || (Boolean(unverifiedTap) && row.result_json === encodePayload(result))) return true;
        if (effectiveResult.verdict === 'passed' && row.result_json === encodePayload(this.classifyObservation(job, result, row.status))) return true;
        if (effectiveResult.preparationIssue === 'install-cancelled' &&
            row.result_json === encodePayload({ ...effectiveResult, preparationIssue: undefined })) return true;
        const stored = JSON.parse(row.result_json) as JobResult;
        if (effectiveResult.verdict === 'inconclusive' && (stored.verdict === 'blocked' || stored.verdict === 'needs-review')) {
          return encodePayload(this.classifyObservation(job, stored, row.status)) === encoded;
        }
        // Late diagnostics may change the interpretation of a legacy timeout after its receipt was committed.
        return stored.verdict === 'inconclusive' && result.verdict === 'blocked' && result.message === legacyUnreadablePage &&
          row.result_json === encodePayload({ ...result, verdict: 'inconclusive' });
      }
      if (row.status === 'running' && !this.hasActiveLease(row, now)) return false;
      if (result.verdict === 'passed' && this.db.prepare(`
        SELECT 1 FROM harness_handoffs h WHERE h.run_id=? AND h.challenge IS NOT NULL AND
          (h.state<>'completed' OR NOT EXISTS (SELECT 1 FROM harness_events e WHERE e.run_id=h.run_id
            AND json_extract(e.event_json,'$.kind')='step' AND json_extract(e.event_json,'$.stepId')=h.step_id))
        LIMIT 1`).get(runId)) return false;
      if (result.verdict === 'passed' && job.steps.some(s => s.action === 'branch') && this.stepReceipts(runId).length !== job.steps.length) return false;
      if (result.verdict === 'passed' && !(operatorDecision && operatorDecision.decision === 'stopped') && this.db.prepare(`
        SELECT 1 FROM json_each(?, '$.steps') AS step
        WHERE json_extract(step.value, '$.action') = 'handoff' AND NOT EXISTS (
          SELECT 1 FROM harness_events WHERE run_id=? AND json_extract(event_json,'$.stepId')=json_extract(step.value,'$.id')
            AND json_extract(event_json,'$.completionSource')='branch-not-taken'
        ) AND NOT EXISTS (
          SELECT 1 FROM harness_handoffs WHERE run_id = ? AND step_id = json_extract(step.value, '$.id') AND state = 'completed'
        ) LIMIT 1
      `).get(row.job_json, runId, runId)) return false;

      const status = row.status === 'running' ? 'completed' : row.status;
      this.db.prepare('UPDATE harness_runs SET status = ?, result_json = ?, updated_at = ? WHERE run_id = ?')
        .run(status, encoded, now, runId);
      this.closePendingHandoff(runId, now);
      if (row.status === 'running') this.reconcileHumanWait(runId, now);
      if (row.status === 'interrupted' && effectiveResult.verdict === 'passed') this.reconcileLatePass(row, now);
      if (result.verdict === 'needs-review' && effectiveResult.verdict === 'inconclusive') {
        // The Runner retains its local journal until the heartbeat acknowledges this receipt.
        this.db.prepare("UPDATE harness_runs SET review_state='acknowledged' WHERE run_id=?").run(runId);
      } else if (result.verdict === 'needs-review' && row.review_state !== 'acknowledged') {
        this.db.prepare("UPDATE harness_runs SET review_state = 'required' WHERE run_id = ?").run(runId);
        if (row.assigned_hardware_hash) this.quarantineDevice(row.assigned_hardware_hash);
      }
      return true;
    });
  }

  // The final result and buffered events may arrive in either order. Preserve a
  // legacy result receipt, but release this run only when the execution is proved.
  private reconcileLatePass(run: RunRow, now: number) {
    if (run.interruption_reason !== 'lease-expired' || run.review_state !== 'required') return;
    const steps = (JSON.parse(run.job_json) as Job).steps;
    const receipts = this.stepReceipts(run.run_id);
    if (receipts.length !== steps.length || !receipts.every((receipt, i) => receipt.id === steps[i].id)) return;
    // A gap may hide a crash or a missing part of the execution history.
    const evidence = this.db.prepare(`SELECT count(*)=max(sequence) AS contiguous,
      max(json_extract(event_json,'$.appProcess') IS 'crashed') AS crashed FROM harness_events WHERE run_id=?`).get(run.run_id);
    if (!evidence?.contiguous || evidence.crashed) return;
    this.db.prepare(`UPDATE harness_runs SET status='completed', review_state='acknowledged', updated_at=? WHERE run_id=?
      AND NOT EXISTS (SELECT 1 FROM harness_runs WHERE assigned_hardware_hash=? AND run_id<>?
        AND (status='running' OR review_state='required' OR claimed_at>=?))`)
      .run(now, run.run_id, run.assigned_hardware_hash, run.run_id, run.lease_expires_at);
    // The ordinary device probe still needs to clear any connection quarantine.
  }

  private branchDisposition(job: Job, index: number) {
    const arm = branchArm(job.steps, index);
    if (!arm) return 'active';
    const choice = this.db.prepare(`SELECT json_extract(event_json,'$.branchPath') AS path FROM harness_events
      WHERE run_id=? AND json_extract(event_json,'$.kind')='step' AND json_extract(event_json,'$.stepId')=?`).get(job.runId, arm.fork.id)?.path;
    return choice === 'first' || choice === 'second' ? (choice === arm.path ? 'active' : 'unused') : 'undecided';
  }

  private stepReceipts(runId: string) {
    return this.db.prepare(`
      SELECT json_extract(event_json,'$.stepId') AS id FROM harness_events
      WHERE run_id=? AND json_extract(event_json,'$.kind')='step' ORDER BY sequence LIMIT ?
    `).all(runId, maxCaseSteps + 1);
  }

  isCurrentStep(job: Job, stepId: string): boolean {
    const receipts = this.stepReceipts(job.runId);
    return job.steps[receipts.length]?.id === stepId && receipts.every((row, index) => row.id === job.steps[index].id);
  }

  isCurrentExecutionStep(job: Job, step: Job['steps'][number]): boolean {
    return this.isCurrentStep(job, step.id) && this.branchDisposition(job, job.steps.indexOf(step)) === 'active';
  }

  hasCompletedStep(runId: string, stepId: string): boolean {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM harness_events WHERE run_id=? AND json_extract(event_json,'$.kind')='step'
        AND json_extract(event_json,'$.stepId')=? LIMIT 1
    `).get(runId, stepId));
  }

  stepReceiptForMemory(runId: string, sequence: number) {
    const row = this.db.prepare(`
      SELECT r.job_json, json_extract(e.event_json,'$.completionSource') AS source
      FROM harness_events e JOIN harness_runs r ON r.run_id=e.run_id
      WHERE e.run_id=? AND e.sequence=? AND json_extract(e.event_json,'$.kind')='step'
    `).get(runId, sequence) as { job_json: string; source: JobEvent['completionSource'] | null } | undefined;
    return row && { job: JSON.parse(row.job_json) as Job, source: row.source };
  }

  listDiagnostics(filters: DiagnosticFilters, limit: number) {
    const conditions = ['event.diagnostic_context IS NOT NULL'];
    const values: string[] = [];
    const columns: Record<keyof DiagnosticFilters, string> = {
      deviceId: "json_extract(event.diagnostic_context,'$.deviceId')", runId: 'event.run_id',
      platform: "json_extract(event.diagnostic_context,'$.platform')", model: "json_extract(event.diagnostic_context,'$.model')",
      runnerVersion: "json_extract(event.diagnostic_context,'$.runnerVersion')",
      osVersion: "json_extract(event.diagnostic_context,'$.osVersion')", component: "json_extract(event.event_json,'$.diagnostic.component')",
      code: "json_extract(event.event_json,'$.diagnostic.code')",
    };
    for (const key of Object.keys(columns) as (keyof DiagnosticFilters)[]) {
      const value = filters[key];
      if (value === undefined) continue;
      conditions.push(columns[key] + ' = ?');
      values.push(value);
    }
    const rows = this.db.prepare(`SELECT event.run_id, entry.batch_id, event.event_json, event.diagnostic_context
      FROM harness_events event LEFT JOIN harness_batch_entries entry ON entry.run_id=event.run_id
      WHERE ${conditions.join(' AND ')}
      ORDER BY json_extract(event.event_json,'$.diagnostic.observedAt') DESC,event.run_id,event.sequence DESC LIMIT ?`)
      .all(...values, limit) as Array<EventRow & {run_id: string; batch_id: string | null; diagnostic_context: string}>;
    return rows.map(row => {
      const {sequence, stepId, message, diagnostic} = JSON.parse(row.event_json) as JobEvent;
      return { runId: row.run_id, ...(row.batch_id ? { batchId: row.batch_id } : {}), sequence, stepId, message,
        ...JSON.parse(row.diagnostic_context) as DiagnosticContext, ...diagnostic };
    });
  }

  stepObservations(runId: string, stepId: string, limit = -1) {
    const rows = this.db.prepare(`SELECT sequence, json_extract(event_json,'$.kind') AS kind, json_extract(event_json,'$.message') AS message
      FROM harness_events WHERE run_id=? AND json_extract(event_json,'$.stepId')=? AND json_extract(event_json,'$.kind') IN ('recovery','warning','step')
      ORDER BY sequence DESC LIMIT ?`).all(runId, stepId, limit) as {sequence: number; kind: string; message: string}[];
    return rows.reverse();
  }

  // Use the same signed steps and device receipts the operator sees. Future steps have no receipts.
  nearbyStepEvidence(job: Job, stepId: string) {
    const index = job.steps.findIndex(s => s.id === stepId);
    if (index < 0) return;
    const current = job.steps[index]!;
    const branched = job.steps.some(s => s.action === 'branch');
    return job.steps.slice(Math.max(0, index - 2), index + 3).filter(s => !branched || this.branchDisposition(job, job.steps.indexOf(s)) === 'active').map(step => {
      const position = job.steps.indexOf(step) - index;
      const events = position > 0 ? [] : this.stepObservations(job.runId, step.id, position === 0 ? 8 : 3);
      return { position, id: step.id, action: step.action,
        purpose: step.action === 'tap' ? step.purpose : undefined,
        checksSameTarget: step.target.using === current.target.using && step.target.value === current.target.value,
        target: step.target.using === 'id' || step.target.using === 'accessibility id' ? modelSafeText(step.target.value).slice(0, 120) : undefined,
        completion: step.action === 'handoff' && step.completionDescription ? modelSafeText(step.completionDescription).slice(0, 160) : undefined,
        observations: events.map(e => ({kind: e.kind, message: modelSafeText(e.message).slice(0, 240)})),
      };
    });
  }

  recentRunEvents(runId: string): JobEvent[] {
    const rows = this.db.prepare('SELECT event_json FROM harness_events WHERE run_id=? ORDER BY sequence DESC LIMIT ?')
      .all(runId, recentEventLimit) as EventRow[];
    return rows.reverse().map(row => JSON.parse(row.event_json) as JobEvent);
  }

  lastRunConnection(runId: string): 'connected' | 'disconnected' | undefined {
    const value = this.db.prepare(`SELECT value FROM harness_run_phone_changes
      WHERE run_id=? AND channel='connection' ORDER BY observed_at DESC,id DESC LIMIT 1`).get(runId)?.value;
    return value === 'connected' || value === 'disconnected' ? value : undefined;
  }

  getRun(runId: string, { includeScreenshot = true } = {}): RunRecord | null {
    return this.transact(() => {
      this.expireWork(this.now());
      const columns = includeScreenshot ? `run.*, ${liveProgressColumn}` : summaryRunColumns;
      const row = this.db.prepare(`SELECT ${columns} FROM harness_runs run WHERE run.run_id=?`).get(runId) as SummaryRunRow | undefined;
      if (!row || this.goals.load(runId)) return null;

      const events = this.db.prepare('SELECT event_json FROM harness_events WHERE run_id = ? ORDER BY sequence')
        .all(runId) as EventRow[];
      const batch = this.batchForRun(runId);
      return { ...this.readSummary(row), ...(batch ? { batchId: batch } : {}), events: events.map(({ event_json }) => JSON.parse(event_json) as JobEvent) };
    });
  }

  // Historical rows contribute counts and timings only. Load full steps for the
  // exceptional verdicts whose interpretation depends on an older Runner's evidence.
  private *executionSamples(nodeId?: string): Generator<ExecutionSample> {
    const historical = this.db.prepare(`SELECT run_id, platform, status, assigned_hardware_hash, claimed_at, case_started_at,
      human_requests, human_wait_ms, review_state, interruption_reason, updated_at,
      json_extract(job_json,'$.caseId') AS case_id, json_extract(job_json,'$.buildCheckOnly') AS check_only,
      json_extract(job_json,'$.versionConfig') AS version_config, json_extract(result_json,'$.verdict') AS verdict,
      CASE WHEN json_extract(result_json,'$.verdict') IN ('blocked','needs-review')
        AND json_extract(result_json,'$.stepId') IS NOT NULL THEN 1
        WHEN json_extract(result_json,'$.verdict')='passed' AND EXISTS (SELECT 1 FROM json_each(job_json,'$.steps')
          WHERE json_extract(value,'$.action')='handoff' AND json_extract(value,'$.verifyAction')=1) THEN 1 ELSE 0 END AS check_legacy
      FROM harness_runs WHERE kind='case' AND status <> 'queued' AND assigned_hardware_hash IS NOT NULL
        AND (:node IS NULL OR node_id=:node) ORDER BY queue_position DESC`);
    const legacy = this.db.prepare("SELECT job_json, json_remove(result_json,'$.screenshot') AS result_json FROM harness_runs WHERE run_id=?");
    for (const raw of historical.iterate({ node: nodeId ?? null })) {
      const row = raw as Pick<RunRow, 'run_id' | 'platform' | 'status' | 'claimed_at' | 'case_started_at' | 'human_requests' | 'human_wait_ms'
        | 'review_state' | 'interruption_reason' | 'updated_at'> & { assigned_hardware_hash: string; case_id: string;
        check_only: number | null; version_config: string | null; verdict: JobResult['verdict'] | null; check_legacy: number };
      let verdict = row.verdict;
      if (row.check_legacy) {
        const data = legacy.get(row.run_id) as { job_json: string; result_json: string };
        verdict = this.classifyObservation(JSON.parse(data.job_json), JSON.parse(data.result_json), row.status).verdict;
      }
      yield { job: { runId: row.run_id, caseId: row.case_id, platform: row.platform, buildCheckOnly: row.check_only ? true : undefined,
          versionConfig: row.version_config ? JSON.parse(row.version_config) : undefined },
        deviceId: row.assigned_hardware_hash, status: row.status, claimedAt: row.claimed_at ?? undefined, caseStartedAt: row.case_started_at ?? undefined,
        updatedAt: row.updated_at, humanWaitMs: row.human_wait_ms, humanRequests: row.human_requests,
        reviewPending: row.review_state === 'required', interruptionReason: row.interruption_reason ?? undefined, result: verdict ? { verdict } : undefined };
    }
  }

  listRuns(nodeId?: string, runningOnly = false): RunSummary[] {
    return this.transact(() => {
      this.expireWork(this.now());
      const node = nodeId ?? null;
      const rows = this.db.prepare(`
        SELECT ${summaryRunColumns}, entry.batch_id
        FROM harness_runs run LEFT JOIN harness_batch_entries entry ON entry.run_id=run.run_id
        WHERE run.kind='case' AND ${runningOnly ? "run.status='running' AND" : ''} (? IS NULL OR run.node_id = ? OR (
          run.node_id IS NULL AND run.status = 'queued' AND EXISTS (
            SELECT 1 FROM harness_device_observations observation
            WHERE observation.hardware_hash = run.requested_hardware_hash AND observation.node_id = ?
          )
        ))
        ORDER BY run.queue_position DESC
      `).all(node, node, node) as SummaryRunRow[];
      return rows.map((row) => this.readSummary(row));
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

  private readDeviceRows(now: number, deviceId?: string, nodeId?: string): DeviceRow[] {
    const freshAfter = now - this.heartbeatMs;
    return this.db.prepare(`
      SELECT observation.*, device.name AS hardware_name, device.lease_owner, device.reserved_batch_id,
        coalesce(device.quarantine, 0) AS hardware_quarantine,
        coalesce(device.review_pending, 0) AS review_pending, coalesce(device.preparation_pending, 0) AS preparation_pending,
        (preparation.request_id IS NOT NULL) AS preparation_owner,
        (observation.identity_pending=0 AND observation.readiness = 'unverified' AND json_extract(observation.report_json, '$.verificationPhase') IS 'checking') AS checking,
        (coalesce(device.recheck_granted, 0) OR EXISTS (
          SELECT 1 FROM harness_verified_device_observations checking WHERE checking.hardware_hash = observation.hardware_hash
            AND checking.last_seen_at > ? AND checking.connection = 'connected' AND checking.readiness = 'unverified'
            AND json_extract(checking.report_json, '$.verificationPhase') IS 'checking'
        )) AS recheck_pending
      FROM harness_device_observations observation
      JOIN harness_device_activity device ON device.hardware_hash = observation.hardware_hash
      LEFT JOIN harness_device_checks preparation ON preparation.hardware_hash = observation.hardware_hash
        AND preparation.node_id = observation.node_id AND preparation.connection_id = observation.connection_id
      WHERE (? IS NULL OR observation.device_id = ?) AND (? IS NULL OR observation.node_id = ?)
      ORDER BY (observation.connection = 'connected' AND observation.last_seen_at > ?) DESC,
        (device.lease_owner IS observation.node_id) DESC, preparation_owner DESC,
        observation.node_id, observation.device_id
    `).all(freshAfter, deviceId ?? null, deviceId ?? null, nodeId ?? null, nodeId ?? null, freshAfter) as DeviceRow[];
  }

  private insertJob(job: Job, now: number): void {
    if (job.deviceId && !hardwareHashPattern.test(job.deviceId)) throw new StoreConflict('Device ID must be a verified hardware hash');
    const encoded = encodePayload(job);
    this.db.prepare(`
      INSERT INTO harness_runs
        (run_id, job_json, platform, requested_hardware_hash, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'queued', ?, ?) ON CONFLICT (run_id) DO NOTHING
    `).run(job.runId, encoded, job.platform, job.deviceId ?? null, now, now);
    if (this.runRow(job.runId)?.job_json !== encoded) throw new StoreConflict('This run ID is already bound to a different job');
  }

  private readBatchSummary(row: BatchRow, batch = JSON.parse(row.batch_json) as Batch): BatchSummary {
    const counts = this.db.prepare(`
      SELECT count(*) AS finished,
        coalesce(sum(run.review_state = 'required'), 0) AS needs_review
      FROM harness_batch_entries entry LEFT JOIN harness_runs run ON run.run_id = entry.run_id
      WHERE entry.batch_id = ? AND (run.run_id IS NULL OR run.status NOT IN ('queued', 'running'))
    `).get(row.batch_id) as { finished: number; needs_review: number };
    const total = batch.cases.length;
    let status: BatchSummary['status'] = row.started_at === null ? 'queued' : 'running';
    if (counts.needs_review) status = 'needs-review';
    else if (counts.finished === total) status = 'completed';
    return {
      batchId: row.batch_id,
      appId: batch.appId,
      ...(row.parent_batch_id ? { parentBatchId: row.parent_batch_id } : {}),
      deviceId: row.hardware_hash,
      title: batch.title,
      platform: batch.platform,
      ...(batch.apkId ? { apkId: batch.apkId, hostedBuild: this.androidBuildById(batch.apkId) } : {}),
      ...(batch.androidBuild ? { androidBuild: batch.androidBuild } : {}),
      ...(batch.versionConfig ? { versionConfig: batch.versionConfig } : {}),
      createdAt: row.created_at,
      status,
      total,
      finished: counts.finished,
    };
  }

  private runRow(runId: string): RunRow | undefined {
    return this.db.prepare('SELECT * FROM harness_runs WHERE run_id = ?').get(runId) as RunRow | undefined;
  }

  private ownedRun(nodeId: string, runId: string, leaseToken: string): RunRow | undefined {
    const row = this.runRow(runId);
    return row?.node_id === nodeId && row.lease_token === leaseToken ? row : undefined;
  }

  private hasActiveLease(row: RunRow | undefined, now: number): row is RunRow & { status: 'running'; lease_expires_at: number } {
    return row?.status === 'running' && row.lease_expires_at !== null && row.lease_expires_at > now;
  }

  private isAssignedConnectionFresh(run: RunRow, now: number, allowPendingIdentity = false): boolean {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM harness_device_observations
      WHERE node_id = ? AND hardware_hash = ? AND connection_id = ? AND connection = 'connected' AND last_seen_at > ?
        AND (? OR identity_pending = 0)
    `).get(run.node_id, run.assigned_hardware_hash, run.assigned_connection_id, now - this.heartbeatMs, Number(allowPendingIdentity)));
  }

  private quarantineDevice(hardwareHash: string): void {
    this.db.prepare('UPDATE harness_device_observations SET quarantine = 1 WHERE hardware_hash = ?').run(hardwareHash);
    this.db.prepare('UPDATE harness_devices SET quarantine = 1 WHERE hardware_hash = ?').run(hardwareHash);
  }

  private closePendingHandoff(runId: string, now: number) {
    this.db.prepare(`
      UPDATE harness_handoffs SET state = CASE WHEN expires_at <= ? THEN 'expired' ELSE 'blocked' END,
        resolved_at = ? WHERE run_id = ? AND state = 'waiting'
    `).run(now, now, runId);
  }

  private migrateChallengeRequests() {
    const columns = () => this.db.prepare('PRAGMA table_info(harness_handoffs)').all().map(row => row.name);
    if (!columns().includes('previous_request_id')) {
      // Preserve existing request IDs, foreign-keyed observations and rowid ordering while removing the old one-request-per-step constraint.
      const foreignKeys = this.db.prepare('PRAGMA foreign_keys').get()?.foreign_keys;
      this.db.exec('PRAGMA foreign_keys=OFF');
      try {
        this.transact(() => {
          const old = columns();
          if (old.includes('previous_request_id')) return;
          this.db.exec(`
            CREATE TEMP TABLE old_harness_handoffs AS SELECT rowid AS old_rowid,* FROM harness_handoffs;
            DROP TABLE harness_handoffs;
            ${handoffTables}
            INSERT INTO harness_handoffs (rowid,request_id,run_id,case_id,step_id,hardware_hash,prompt,state,expires_at,resolved_at,reply_json,challenge)
            SELECT old_rowid,request_id,run_id,case_id,step_id,hardware_hash,prompt,state,expires_at,resolved_at,reply_json,${old.includes('challenge') ? 'challenge' : 'NULL'} FROM old_harness_handoffs;
            DROP TABLE old_harness_handoffs;
          `);
        });
      } finally {
        if (foreignKeys) this.db.exec('PRAGMA foreign_keys=ON');
      }
    }
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS harness_handoff_root ON harness_handoffs (run_id,step_id) WHERE previous_request_id IS NULL');
  }

  private expireWork(now: number): void {
    this.db.prepare("UPDATE harness_handoffs SET state = 'expired', resolved_at = expires_at WHERE state = 'waiting' AND expires_at <= ?").run(now);
    // An expired unanswered offer has never disclosed an execution token.
    // Give a restarted Mac time to fetch it; then return the job to the queue.
    const expiredGoals = this.db.prepare(`SELECT run_id FROM harness_runs r JOIN harness_goals g ON g.id=r.run_id
      WHERE r.status='queued' AND (json_extract(g.state,'$.deadline')<=? OR json_extract(g.state,'$.status')='stopping')`).all(now);
    for (const row of expiredGoals) {
      const id = String(row.run_id);
      const goal = this.goals.load(id)!;
      this.goals.update(id, goal.revision, state => {
        state.status = 'finished';
        state.report ??= state.reason ?? '环境受阻 · 等待设备超时';
      });
      this.db.prepare("UPDATE harness_runs SET status='completed',updated_at=? WHERE run_id=?").run(now, id);
    }
    const abandoned = this.db.prepare(`SELECT r.run_id FROM harness_runs r JOIN harness_claim_receipts c ON c.run_id=r.run_id
      WHERE r.status='running' AND c.accepted=0 AND r.lease_expires_at<=?`).all(now - checkpointGraceMs);
    for (const {run_id} of abandoned) {
      this.db.prepare('DELETE FROM harness_claim_receipts WHERE run_id=?').run(run_id);
      this.db.prepare('DELETE FROM harness_build_preparations WHERE run_id=?').run(run_id);
      this.db.prepare(`UPDATE harness_runs SET status='queued', node_id=NULL, assigned_hardware_hash=NULL,
        assigned_connection_id=NULL, lease_token=NULL, lease_expires_at=NULL, claimed_at=NULL, updated_at=? WHERE run_id=?`).run(now, run_id);
    }
    // A waiting handoff reserves hardware after the short lease expires without granting device access.
    const expired = this.db.prepare(`
      UPDATE harness_runs AS run SET status = 'interrupted', updated_at = ?,
        interruption_reason = CASE WHEN expired.before_execution THEN 'build-preparation-interrupted' ELSE 'lease-expired' END,
        review_state = CASE WHEN expired.before_execution THEN run.review_state ELSE 'required' END
      FROM (
        SELECT current.run_id, preparation.execution_started IS 0 AS before_execution
        FROM harness_runs current LEFT JOIN harness_build_preparations preparation ON preparation.run_id = current.run_id
        WHERE current.status = 'running' AND current.lease_expires_at <= ?
          AND NOT EXISTS (SELECT 1 FROM harness_claim_receipts c WHERE c.run_id=current.run_id AND c.accepted=0)
          AND NOT EXISTS (
            SELECT 1 FROM harness_handoffs WHERE run_id = current.run_id AND state = 'waiting' AND expires_at > ?
          )
      ) expired
      WHERE run.run_id = expired.run_id RETURNING run_id, assigned_hardware_hash
    `).all(now, now, now) as { run_id: string; assigned_hardware_hash: string }[];
    for (const { run_id, assigned_hardware_hash } of expired) {
      const goal = this.goals.load(run_id);
      if (goal) this.goals.update(run_id, goal.revision, state => {
        state.status = 'finished';
        state.reason = '设备租约过期';
        state.report = '环境受阻 · 租约已过期，设备待核对。';
      });
      this.closePendingHandoff(run_id, now);
      this.reconcileHumanWait(run_id, now);
      this.quarantineDevice(assigned_hardware_hash);
    }
    this.db.prepare(`
      UPDATE harness_device_observations SET quarantine = 1
      WHERE hardware_hash IS NOT NULL AND connection = 'connected' AND last_seen_at <= ? AND quarantine <> 1
    `).run(now - this.heartbeatMs);
    // Keep the hardware reserved while the original runner may still be closing a check session.
    this.db.prepare('DELETE FROM harness_device_checks WHERE expires_at <= ?').run(now);
    this.db.prepare('DELETE FROM harness_screen_restores WHERE expires_at <= ?').run(now);
    this.db.prepare('DELETE FROM harness_wireless_requests WHERE expires_at <= ?').run(now);
  }
}
