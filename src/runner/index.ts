import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import {
  apiPrefix, appIdSchema, assignmentSchema, deviceReportSchema, idSchema, jobEventSchema, jobResultSchema, protocolVersion,
  preparationRequestSchema, visualAssessmentSchema, type Assignment, type DeviceReport, type JobResult, type Platform,
  type PreparationRequest,
} from '../shared/protocol.js';
import { AppiumSession } from './appium.js';
import { discoverDevices } from './discover.js';
import { executeJob, type VisualRecoveryInput } from './execute.js';
import { androidAppInstalled, preparationError, PreparationReceipts } from './preparation.js';

const nodeId = idSchema.parse(process.env.HARNESS_NODE_ID || 'huahuo-mac');
const token = process.env.HARNESS_RUNNER_TOKEN;
if (!token || token.length < 32) throw new Error('Set HARNESS_RUNNER_TOKEN to the same runner credential as the Admin');
const cloud = new URL(process.env.HARNESS_CLOUD_URL || 'http://127.0.0.1:4111');
const validHttp = cloud.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(cloud.hostname);
if (!(cloud.protocol === 'https:' || validHttp) || cloud.username || cloud.password || cloud.search || cloud.hash) {
  throw new Error('Use HTTPS for HARNESS_CLOUD_URL, or HTTP on this Mac for development');
}
const baseUrl = process.env.HARNESS_APPIUM_URL || 'http://127.0.0.1:4723';
const visionRecovery = process.env.HARNESS_VISION_RECOVERY === '1';
const approvedApp = {
  android: appIdSchema.parse(process.env.HARNESS_ANDROID_APP_ID || 'com.hangzhouchuda.huahuoai'),
  ios: appIdSchema.parse(process.env.HARNESS_IOS_APP_ID || 'com.hangzhouchuda.huahuoai'),
};
const stateDir = resolve(process.env.HARNESS_RUNNER_STATE || '.harness/runner');
const allowDeviceIds = new Set(process.env.HARNESS_DEVICE_IDS?.split(',').map((id) => id.trim()).filter(Boolean));
mkdirSync(stateDir, { recursive: true, mode: 0o700 });

function acquireRunnerLock() {
  const path = resolve(stateDir, 'runner.lock');
  let file: number;
  try {
    file = openSync(path, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const owner = Number(readFileSync(path, 'utf8'));
    if (!Number.isSafeInteger(owner) || owner <= 0) throw new Error('Runner lock exists. Check that the runner is stopped before clearing the lock.');
    try { process.kill(owner, 0); }
    catch (probeError) {
      if ((probeError as NodeJS.ErrnoException).code !== 'ESRCH') throw probeError;
      unlinkSync(path);
      file = openSync(path, 'wx', 0o600);
      writeFileSync(file, String(process.pid));
      closeSync(file);
      return path;
    }
    throw new Error('A runner is already using this state directory');
  }
  writeFileSync(file, String(process.pid));
  closeSync(file);
  return path;
}

const lockPath = acquireRunnerLock();
process.once('exit', () => {
  try { unlinkSync(lockPath); } catch { /* The state directory may have been removed during shutdown. */ }
});
const shutdown = new AbortController();
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => shutdown.abort(new Error(`Runner received ${signal}`)));
}

class CloudError extends Error {
  constructor(public readonly status: number, action: string) { super(`Cloud ${action} returned HTTP ${status}`); }
}
const protocol = { nodeId, protocolVersion };
async function post(path: string, payload: object, signal = AbortSignal.timeout(5_000)): Promise<unknown> {
  const response = await fetch(new URL(`${apiPrefix}/runner/${path}`, cloud), {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...protocol, ...payload }),
    signal, redirect: 'error',
  });
  if (!response.ok) throw new CloudError(response.status, path);
  return response.json();
}

const journalSchema = z.strictObject({
  assignment: assignmentSchema,
  events: z.array(jobEventSchema),
  pendingStep: idSchema.nullable(),
  result: jobResultSchema.optional(),
});
type Journal = z.infer<typeof journalSchema>;
const journals = new Map<string, Journal>();
const holdPath = resolve(stateDir, 'review-holds.json');
const holdSchema = z.array(z.tuple([idSchema, idSchema]));
const reviewHolds = new Map<string, string>();
try {
  for (const [deviceId, runId] of holdSchema.parse(JSON.parse(readFileSync(holdPath, 'utf8')))) reviewHolds.set(deviceId, runId);
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
}
function saveHolds() {
  writeFileSync(`${holdPath}.tmp`, JSON.stringify([...reviewHolds]), { mode: 0o600, flush: true });
  renameSync(`${holdPath}.tmp`, holdPath);
}
function journalFile(runId: string) { return resolve(stateDir, `run-${runId}.json`); }
function save(journal: Journal) {
  const path = journalFile(journal.assignment.job.runId);
  writeFileSync(`${path}.tmp`, JSON.stringify(journal), { mode: 0o600, flush: true });
  renameSync(`${path}.tmp`, path);
}
for (const name of readdirSync(stateDir)) {
  if (!/^run-.+\.json$/.test(name)) continue;
  const journal = journalSchema.parse(JSON.parse(readFileSync(resolve(stateDir, name), 'utf8')));
  if (!journal.result) {
    journal.result = journal.pendingStep
      ? { verdict: 'needs-review', stepId: journal.pendingStep, message: 'Runner restarted after dispatching an action with unknown outcome' }
      : { verdict: 'blocked', message: 'Runner restarted before completing the run' };
    save(journal);
  }
  journals.set(journal.assignment.job.runId, journal);
  if (journal.result.verdict === 'needs-review') {
    reviewHolds.set(journal.assignment.deviceId, journal.assignment.job.runId);
    saveHolds();
  }
}

function leaseIdentity(assignment: Assignment) {
  return { runId: assignment.job.runId, leaseToken: assignment.leaseToken };
}

const uploaded = new Map<string, number>();
async function reportProgress() {
  for (const [runId, journal] of journals) {
    const lease = leaseIdentity(journal.assignment);
    for (const event of journal.events.slice(uploaded.get(runId) || 0)) {
      await post('events', { ...lease, event });
      uploaded.set(runId, event.sequence);
    }
    if (journal.result) {
      await post('result', { ...lease, result: journal.result });
      unlinkSync(journalFile(runId));
      journals.delete(runId);
      uploaded.delete(runId);
    }
  }
}

const inventory = new Map<string, DeviceReport>();
const androidTransports = new Map<string, string>();
const preparationReceipts = new PreparationReceipts(resolve(stateDir, 'device-preparations.json'));
let requestedPreparations: PreparationRequest[] = [];
let preparationInProgress: Promise<void> | undefined;
let active: { deviceId: string; promise: Promise<void> } | undefined;
let lastHeartbeat = 0;
const heartbeatResponse = z.object({ acknowledged: z.array(idSchema).default([]), preparations: z.array(preparationRequestSchema).default([]) });
async function heartbeat() {
  const devices = [...inventory.values()];
  const response = heartbeatResponse.parse(await post('heartbeat', {
    devices, heldRuns: [...reviewHolds.values()], preparedRequests: preparationReceipts.completed(),
  }));
  requestedPreparations = response.preparations;
  preparationReceipts.reconcile(requestedPreparations);
  lastHeartbeat = performance.now();
  for (const [id, runId] of reviewHolds) {
    if (!response.acknowledged.includes(runId)) continue;
    reviewHolds.delete(id);
    const device = inventory.get(id);
    if (device) inventory.set(id, { ...device, readiness: 'unverified', detail: undefined });
    saveHolds();
  }
}
function sessionOptions(platform: Platform, deviceId: string) {
  return {
    baseUrl, platform, deviceId: platform === 'android' ? (androidTransports.get(deviceId) ?? deviceId) : deviceId,
    appId: approvedApp[platform],
    appActivity: process.env.HARNESS_ANDROID_ACTIVITY,
    wdaConfigFile: process.env.HARNESS_WDA_XCCONFIG,
    wdaBundleId: process.env.HARNESS_WDA_BUNDLE_ID,
  };
}

async function refreshDevices() {
  const { devices, unavailablePlatforms } = await discoverDevices();
  const current = new Set(devices.map(({ id }) => id));
  for (const [id, previous] of inventory) {
    if (unavailablePlatforms.includes(previous.platform)) {
      inventory.set(id, { ...previous, readiness: 'blocked', detail: 'Device discovery unavailable' });
      androidTransports.delete(id);
    } else if (!current.has(id)) {
      inventory.delete(id);
      androidTransports.delete(id);
    }
  }
  for (const device of devices) {
    const { transportId, ...report } = device;
    if (allowDeviceIds.size > 0 && !allowDeviceIds.has(device.id) && !(transportId && allowDeviceIds.has(transportId))) continue;
    if (report.platform === 'android') androidTransports.set(report.id, transportId ?? report.id);
    const previous = inventory.get(device.id);
    const sameConnection = previous?.connection === device.connection && previous.detail !== 'Device discovery unavailable';
    const failedPreparation = preparationReceipts.outcomes.get(device.id);
    const parsed = deviceReportSchema.safeParse({
      ...report,
      readiness: reviewHolds.has(device.id) ? 'blocked' : sameConnection ? previous.readiness
        : failedPreparation?.readiness === 'blocked' ? 'blocked' : 'unverified',
      detail: reviewHolds.has(device.id) ? 'Awaiting operator review in Admin' : sameConnection ? previous.detail
        : failedPreparation?.readiness === 'blocked' ? failedPreparation.detail : undefined,
    });
    if (parsed.success) inventory.set(device.id, parsed.data);
  }
  if (performance.now() - lastHeartbeat > 30_000) {
    for (const [id, device] of inventory) {
      if (device.readiness === 'ready' && id !== active?.deviceId) {
        inventory.set(id, { ...device, readiness: 'unverified' });
      }
    }
  }
  await heartbeat();
}

async function prepareDevice(device: DeviceReport, request: PreparationRequest) {
  if (!preparationReceipts.begin(request)) return;
  const options = sessionOptions(device.platform, device.id);
  let session: AppiumSession | undefined;
  let ready = false;
  let detail: string | undefined;
  try {
    inventory.set(device.id, { ...device, readiness: 'unverified', detail: '正在准备设备。' });
    await heartbeat();
    if (!requestedPreparations.some(({ requestId }) => requestId === request.requestId)) {
      throw new Error('准备请求已失效，请确认设备在线后重试。');
    }
    if (device.platform === 'android' && !await androidAppInstalled(options.deviceId, options.appId, shutdown.signal)) {
      detail = `手机尚未安装已配置的花火测试包（${options.appId}）。安装花火后重试准备。`;
    } else if (device.platform === 'android' && /\s/.test(options.deviceId)) {
      detail = '当前无线连接名含空格，Appium 无法选中它。请重新连接无线调试后重试。';
    } else {
      session = await AppiumSession.start({ ...options, signal: shutdown.signal, autoLaunch: false });
      ready = await session.isAppInstalled();
      if (!ready) detail = `手机尚未安装已配置的花火测试包（${options.appId}）。`;
    }
  } catch (error) {
    detail = preparationError(error);
  } finally {
    await session?.close().catch(() => { ready = false; detail = 'Appium probe session did not close'; });
  }
  const outcome = { readiness: ready ? 'ready' : 'blocked', detail } as const;
  const current = inventory.get(device.id);
  if (current?.connection === 'connected') inventory.set(device.id, { ...current, ...outcome });
  preparationReceipts.finish(request, outcome);
}

const leaseTiming = z.object({ leaseExpiresAt: z.number().int(), serverTime: z.number().int() });
const visualResponse = z.object({ assessment: visualAssessmentSchema });
async function runJob(assignment: Assignment, serverTime: number, requestStarted: number) {
  const { job, deviceId } = assignment;
  const journal: Journal = { assignment, events: [], pendingStep: null };
  journals.set(job.runId, journal);
  save(journal);
  let leaseDeadline = requestStarted + assignment.leaseExpiresAt - serverTime;
  const leaseEnd = new AbortController();
  const signal = AbortSignal.any([shutdown.signal, leaseEnd.signal]);
  let renewing = false;
  let lastRenewal = requestStarted;
  const leaseTimer = setInterval(() => {
    const now = performance.now();
    if (now >= leaseDeadline) leaseEnd.abort(new Error('The device lease expired'));
    if (signal.aborted || renewing || now - lastRenewal < 8_000) return;
    renewing = true;
    lastRenewal = now;
    void post('renew', leaseIdentity(assignment)).then((response) => {
      const lease = leaseTiming.parse(response);
      leaseDeadline = now + lease.leaseExpiresAt - lease.serverTime;
    }).catch((error) => {
      if (error instanceof CloudError && error.status === 409) leaseEnd.abort(new Error('The device lease was revoked'));
    }).finally(() => { renewing = false; });
  }, 250);

  let session: AppiumSession | undefined;
  let startingSession = false;
  let result: JobResult;
  try {
    if (job.appId !== approvedApp[job.platform] || inventory.get(deviceId)?.readiness !== 'ready') {
      throw new Error('The assignment does not match a ready device and the approved HuaHuo app');
    }
    if (performance.now() >= leaseDeadline) throw new Error('The assignment expired before execution');
    startingSession = true;
    session = await AppiumSession.start({ ...sessionOptions(job.platform, deviceId), signal });
    result = await executeJob(session, job, {
      signal,
      emit(event) { journal.events.push(event); save(journal); },
      markPending(stepId) { journal.pendingStep = stepId; save(journal); },
      includeScreenshot: process.env.HARNESS_ALLOW_SCREENSHOTS === '1',
      assessVisual: visionRecovery ? async (input: VisualRecoveryInput, requestSignal: AbortSignal) => {
        const response = await post('vision', { ...leaseIdentity(assignment), ...input }, requestSignal);
        return visualResponse.parse(response).assessment;
      } : undefined,
    });
  } catch (error) {
    const message = (error instanceof Error ? error.message : 'The execution did not finish').slice(0, 2000);
    result = journal.pendingStep
      ? { verdict: 'needs-review', stepId: journal.pendingStep, message }
      : { verdict: 'blocked', message };
    const device = inventory.get(deviceId);
    if (startingSession && !session && !signal.aborted && device) {
      inventory.set(deviceId, { ...device, readiness: 'blocked', detail: preparationError(error) });
      // Publish before releasing this run so the batch cannot start another installation.
      await heartbeat().catch(() => undefined);
    }
  } finally {
    await session?.close().catch(() => {
      leaseEnd.abort(new Error('Appium session did not close'));
    });
    clearInterval(leaseTimer);
  }

  if (leaseEnd.signal.aborted) {
    const device = inventory.get(deviceId);
    if (device) inventory.set(deviceId, { ...device, readiness: 'unverified' });
  }
  if (result.verdict === 'needs-review') {
    const device = inventory.get(deviceId);
    if (device) inventory.set(deviceId, { ...device, readiness: 'blocked', detail: 'Awaiting operator review in Admin' });
    reviewHolds.set(deviceId, job.runId);
    saveHolds();
  }
  journal.result = jobResultSchema.parse(result);
  save(journal);
}

const claimResponse = z.object({ assignment: assignmentSchema.nullable(), serverTime: z.number().int() });
let lastScan = -Infinity;
console.log(`Runner ${nodeId} is reporting to ${cloud.origin}`);
while (!shutdown.signal.aborted) {
  try {
    await reportProgress();
    if (performance.now() - lastScan >= 5_000) {
      await refreshDevices();
      lastScan = performance.now();
    }
    if (!active && !preparationInProgress) {
      const request = requestedPreparations.find(({ deviceId }) => inventory.get(deviceId)?.connection === 'connected'
        && inventory.get(deviceId)?.detail !== 'Device discovery unavailable' && !reviewHolds.has(deviceId));
      const device = request && inventory.get(request.deviceId);
      if (request && device) {
        preparationInProgress = prepareDevice(device, request).catch((error) => {
          console.error('Could not persist device preparation', error instanceof Error ? error.message : error);
          shutdown.abort(new Error('Device preparation could not be persisted'));
        }).finally(() => { preparationInProgress = undefined; });
        lastScan = -Infinity;
      } else {
        const started = performance.now();
        const { assignment, serverTime } = claimResponse.parse(await post('claim', {}));
        if (assignment) {
          const promise = runJob(assignment, serverTime, started).catch((error) => {
            console.error('Could not persist execution state', error instanceof Error ? error.message : error);
            shutdown.abort(new Error('Execution state could not be persisted'));
          }).finally(() => { active = undefined; });
          active = { deviceId: assignment.deviceId, promise };
        }
      }
    }
  } catch (error) {
    console.warn(error instanceof Error ? error.message : 'Runner cycle failed');
  }
  await delay(1_500, undefined, { signal: shutdown.signal }).catch(() => undefined);
}
await active?.promise;
await preparationInProgress;
await reportProgress().catch(() => undefined);
