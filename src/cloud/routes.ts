import { inspectAndroidBuild, type AndroidManifest } from './android-builds.js';
import { summarizeExecutions } from './execution-summary.js';
import { createHash, timingSafeEqual } from 'node:crypto';
import { accessSync, constants, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { registerApiRoute, type ApiRoute } from '@mastra/core/server';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import {
  apiPrefix, allowsLiveNavigation, androidBuildChoice, appIdSchema, apkIdSchema, batchSchema, versionConfigSchema, claimRequestSchema, connectionIdSchema, deviceReportSchema, diagnosticCodeSchema, diagnosticComponentSchema, eventRequestSchema, hardwareHashSchema, heartbeatSchema, screenUpdateSchema, idSchema, isReadOnlyStep, platformSchema,
  handoffReplySchema, handoffRequestSchema, handoffVisionGuidance, handoffVisionRequestSchema, leaseSchema, normalizeBatchSchema, reconnectRequestSchema, resumeCheckpointSchema, resultRequestSchema, screenRestoreRequestSchema, visualRequestSchema,
  defaultAppIds, type Batch,
} from '../shared/protocol.js';
import {
  adminSession, browserMutationOrigin, endAdminSession, startAdminSession, verifyAdminCredentials,
} from './admin-auth.js';
import { businessRoles, catalogAuthorized, currentBusinessRole, FeishuLoginError, feishuLoginConfig, flowCookie, redeemFeishuLogin, startFeishuLogin } from './feishu-login.js';
import { HarnessCaseMemory } from './case-memory.js';
import { getCaseAgentMemory, rememberCaseEvent } from './agent-runtime.js';
import { fieldGuidance, observationBrief, observationInput, type FieldContext } from './handoff-guidance.js';
import {
  feishuDirectHandoffCallbackConfigFromEnv, feishuDirectHandoffChoices, feishuHandoffCallbackConfigFromEnv,
  feishuHandoffConfigFromEnv, notifyFeishuHandoff, verifyFeishuDirectHandoffCallback, verifyFeishuHandoffCallback,
} from './feishu-handoff.js';
import { feishuHandoffAppConfigFromEnv, feishuHandoffDirectConfigFromEnv, notifyFeishuAppHandoff } from './feishu-handoff-app.js';
import { devEnabled, devId, devOwner, devSchemas, devTasks, projectOptions } from '../dev/routes.js';
import { automationIdentity } from './promotions/automation.js';
import { acceptTest, cloudResult, editScope, scope, versionKey } from './promotions/versions.js';
import { selection } from './promotions/github.js';
import { authorize, callbackPage, codeSchema, connect, ownerToken, revoke } from './promotions/auth.js';
import { Promotions, mergeSchema, releaseEnabled, requestSchema, teamMember } from './promotions/service.js';
import { readDiagnosticTask } from '../dev/diagnostics.js';
import { TaskError } from '../dev/store.js';
import { adminHtml } from './admin.js';
import { macSetupPath } from './device-onboarding.js';
import { macSetupGuide } from './mac-setup-guide.js';
import { apkPublisherGuide } from './apk-publisher-guide.js';
import { chatRequestSchema, configuredApp, HarnessChat } from './chat.js';
import { exchange, exchangeSchema } from './goal/transport.js';
import { goalTarget, startGoal, stopGoal } from './goal/runtime.js';
import { goalScreenshot } from './goal/evidence.js';
import { desktopReleaseHeaders, serveDesktopRelease } from './desktop-release.js';
import { normalizeCases } from './normalize.js';
import { visionRecoveryEnabled } from './model-selection.js';
import { assessPermissionScreen, permissionVisionRequestSchema } from './permission-vision.js';
import { batchTimingFields, caseReportEvidence, renderBatchReport, runTimingFields, writeBatchReport } from './report.js';
import { diagnoseExecution } from './failure-diagnosis.js';
import { diagnosticReviewer } from './case-supervisor.js';
import { HarnessStore, StaleInventory, StoreConflict } from './store.js';
import { ApkUploadError, downloadTaskApk, hasTaskApk, saveTaskApk } from './task-apk.js';
import { assessDeviceScreen, assessHandoffScreen, constrainVisualDecision, pairingButtonRelevant, privateHandoffTask, safeHandoffPages, visionRecoveryWindowMs, VisionUnavailable } from './vision.js';

let store: HarnessStore | undefined;
const deviceWatchers = new Set<(update: Uint8Array) => void>();
const deviceHeartbeatSignatures = new Map<string, string>();
const deviceEventEncoder = new TextEncoder();
const deviceKeepalive = deviceEventEncoder.encode(': keepalive\n\n');

function notifyDeviceWatchers() {
  if (deviceWatchers.size === 0) return;
  const update = deviceEventEncoder.encode('data: ' + Date.now() + '\n\n');
  for (const notify of deviceWatchers) notify(update);
}

function watchDeviceUpdates(request: Request) {
  let stop: (() => void) | undefined;
  let pending: Uint8Array | undefined;
  const sendPending = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    if (pending && (controller.desiredSize ?? 0) > 0) {
      const update = pending;
      pending = undefined;
      controller.enqueue(update);
    }
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (request.signal.aborted) {
        controller.close();
        return;
      }
      const notify = (update: Uint8Array) => {
        pending = update;
        sendPending(controller);
      };
      const abort = () => {
        stop?.();
        controller.close();
      };
      const timer = setInterval(() => {
        if ((controller.desiredSize ?? 0) > 0) controller.enqueue(deviceKeepalive);
      }, 20_000).unref();
      stop = () => {
        clearInterval(timer);
        request.signal.removeEventListener('abort', abort);
        deviceWatchers.delete(notify);
        if (deviceWatchers.size === 0) deviceHeartbeatSignatures.clear();
      };
      deviceWatchers.add(notify);
      request.signal.addEventListener('abort', abort, { once: true });
      controller.enqueue(deviceKeepalive);
    },
    pull: sendPending,
    cancel() { stop?.(); },
  });
  return new Response(stream, { headers: {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'private, no-store, no-transform',
    'X-Accel-Buffering': 'no',
    Vary: 'Cookie, Authorization',
  } });
}

function statePath(config: string | undefined, fallback: string) {
  const projectRoot = process.env.HARNESS_PROJECT_ROOT
    || (process.env.npm_package_json ? dirname(process.env.npm_package_json) : undefined)
    || (process.env.HARNESS_DB_PATH ? process.cwd() : undefined);
  if (!projectRoot) throw new Error('Run the cloud service through the project npm scripts');
  return resolve(projectRoot, config || fallback);
}
function getStore() {
  if (!store) {
    const path = statePath(process.env.HARNESS_DB_PATH, '.harness/cloud.sqlite');
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    store = new HarnessStore(path);
  }
  return store;
}
let caseMemory: HarnessCaseMemory | undefined;
function getCaseMemory() {
  getStore();
  return caseMemory ??= new HarnessCaseMemory(statePath(process.env.HARNESS_DB_PATH, '.harness/cloud.sqlite'));
}

function apkDirectory() {
  return statePath(process.env.HARNESS_APK_DIR, '.harness/apks');
}
async function requireTaskApk(apkId: string | undefined) {
  if (apkId && !await hasTaskApk(apkDirectory(), apkId)) throw new RequestError(404, 'Uploaded APK not found');
}

function matchesToken(request: Request, token: string | undefined) {
  const header = request.headers.get('authorization');
  if (!header?.startsWith('Bearer ') || !token || token.length < 32) return false;
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(header.slice(7)), digest(token));
}

class RequestError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

async function readBody(request: Request, limit: number): Promise<string> {
  if (Number(request.headers.get('content-length')) > limit) {
    throw new RequestError(413, 'Request body is too large');
  }
  const reader = request.body?.getReader();
  if (!reader) throw new RequestError(400, 'JSON body is required');
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) {
        await reader.cancel();
        throw new RequestError(413, 'Request body is too large');
      }
      chunks.push(value);
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, length));
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError(400, 'Invalid JSON body');
  } finally {
    reader.releaseLock();
  }
}

async function readJson(request: Request, limit: number): Promise<unknown> {
  try { return JSON.parse(await readBody(request, limit)); }
  catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError(400, 'Invalid JSON body');
  }
}

function json(data: unknown, status = 200, headers?: Record<string, string>) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
}

function fieldThreadResponse(thread: FieldContext | null) {
  if (!thread) return json({ error: '找不到这条人工请求。' }, 404);
  return json({ request: thread.request, active: thread.active, observations: thread.observations,
    brief: { ...observationBrief(thread), caseTitle: thread.caseTitle, stepNumber: thread.stepNumber } });
}

function feishuToast(type: 'success' | 'info' | 'error', content: string) {
  return json({ toast: { type, content } });
}

async function handleDirectFeishuHandoff(request: Request) {
  const config = feishuDirectHandoffCallbackConfigFromEnv();
  if (!config) return json({ error: 'Feishu direct callbacks disabled' }, 404);
  const started = Date.now();
  const rawBody = await readBody(request, 65_536);
  const event = verifyFeishuDirectHandoffCallback(config, request.headers, rawBody, started,
    process.env.HUAHUO_AUTH_ENVIRONMENT === 'test'
      ? stage => {
        const headerLengths = stage === 'invalid-signature-headers'
          ? ['timestamp', 'nonce', 'signature'].map((part) => {
            const header = 'x-lark-' + (part === 'signature' ? part : 'request-' + part);
            return part + '_length=' + (request.headers.get(header)?.length ?? 0);
          }).join(' ')
          : undefined;
        console.warn('harness.feishu.direct_callback_rejected ' + stage, 'elapsed_ms=' + (Date.now() - started),
          ...(headerLengths ? [headerLengths] : []));
      }
      : undefined);
  if (!event) return json({ error: 'Unauthorized callback' }, 403);
  if (event.kind === 'challenge') return json({ challenge: event.challenge });
  if (event.kind === 'unsupported') return feishuToast('info', '无法识别这次卡片操作，请打开测试待办处理。');

  const auth = loginSettings();
  const store = getStore();
  const thread = store.handoffObservationContext(event.requestId);
  const recipient = thread && store.feishuRecipientForRun(thread.request.runId);
  if (!auth || !recipient || recipient.appId !== config.appId
    || recipient.openId !== event.operatorOpenId || recipient.tenantKey !== event.tenantKey) {
    return feishuToast('error', '这张卡片由任务发起人处理。');
  }
  try {
    // Feishu expects the complete card callback response within three seconds.
    await currentBusinessRole(auth, feishuClient, recipient, 1_800);
  } catch (error) {
    return feishuToast('error', error instanceof FeishuLoginError && error.status === 403
      ? '当前账号已无法处理 Harness 待办。' : '暂时无法核对账号权限，请稍后重试或打开测试后台。');
  }

  const current = store.handoffObservationContext(event.requestId);
  const choices = current?.active ? feishuDirectHandoffChoices(current.request) : [];
  if (!current || !choices.length) return feishuToast('info', '这条待办已结束、超时或已转为其他处理方式。');
  const key = createHash('sha256').update(config.appId + '/' + event.eventId).digest('hex');
  const turnId = `${key.slice(0,8)}-${key.slice(8,12)}-8${key.slice(13,16)}-a${key.slice(17,20)}-${key.slice(20,32)}`;

  if (event.decision === 'feedback') {
    const parsed = observationInput.safeParse({ turnId, note: event.feedback });
    if (!parsed.success) return feishuToast('error', '请填写 1 至 400 字的现场反馈，内容需省略密码、验证码和卡号。');
    const prior = current.observations.find(observation => observation.turnId === turnId);
    if (prior?.note === parsed.data.note) return feishuToast('success', '现场反馈已保存。');
    try {
      const saved = store.saveHandoffObservation(event.requestId, current.observations.length, turnId, parsed.data.note, '已收到现场反馈，请按当前待办的完成条件核对手机。');
      if (saved) {
        void rememberCaseEvent({ runId: saved.request.runId, stepId: saved.step.id, eventId: turnId, kind: 'human-observed' });
        return feishuToast('success', '现场反馈已保存。');
      }
    } catch (error) {
      if (!(error instanceof StoreConflict)) throw error;
    }
    return feishuToast('info', '待办已有变化，请打开测试后台核对。');
  }

  const choice = choices.find(({ decision }) => decision === event.decision);
  if (!choice) return feishuToast('info', '当前待办已更新，请打开测试后台处理。');
  if (choice.decision === 'recheck') {
    const outcome = store.requestHandoffRecheck(event.requestId, turnId);
    return outcome?.handoff.state === 'waiting' && outcome.handoff.reply?.decision !== 'blocked'
      ? feishuToast('success', '已请求 Runner 重新核对现场。')
      : feishuToast('info', '这条待办已结束或超时。');
  }
  // Runner uses the wire source "admin" for replies authorized as operator actions.
  const outcome = store.replyToHandoffOutcome(event.requestId, { decision: choice.decision }, 'admin');
  return outcome?.accepted ? feishuToast('success', '已记录处理结果。') : feishuToast('info', '待办已有变化，请打开测试后台核对。');
}

async function rememberAcceptedReply(outcome: ReturnType<HarnessStore['replyToHandoffOutcome']>) {
  if (outcome?.accepted && outcome.handoff.reply?.decision === 'recheck') {
    const { runId, stepId, requestId } = outcome.handoff;
    await rememberCaseEvent({ runId, stepId, eventId: requestId + '-reply', kind: 'human-recheck' });
  }
}

function errorResponse(error: unknown) {
  if (process.env.HARNESS_APK_OSS_BUCKET && error instanceof Error && 'code' in error && error.code === 'UserDisable') {
    const requestId = 'requestId' in error && typeof error.requestId === 'string' && /^[A-Za-z0-9-]{8,80}$/.test(error.requestId)
      ? error.requestId : undefined;
    return json({ error: 'OSS 暂不可用，请维护人员核对测试桶所属账号的服务状态（UserDisable）。', requestId }, 503);
  }
  if (error instanceof TaskError || error instanceof RequestError || error instanceof ApkUploadError) return json({ error: error.message }, error.status);
  if (error instanceof StaleInventory) return json({ error: error.message }, 409, { 'X-Harness-Inventory-Revision': String(error.currentRevision) });
  if (error instanceof StoreConflict) return json({ error: error.message }, 409);
  console.error('Harness request failed', error instanceof Error ? error.name : typeof error);
  return json({ error: 'Harness request failed' }, 500);
}

type Role = 'operator' | 'runner';
const runnerNodesSchema = z.record(idSchema, z.string().regex(/^\S{32,}$/));

function runnerTokens(): Map<string, string> | undefined {
  const { HARNESS_RUNNER_NODES, HARNESS_NODE_ID, HARNESS_RUNNER_TOKEN, HARNESS_OPERATOR_TOKEN } = process.env;
  if (!HARNESS_RUNNER_NODES) {
    if (!HARNESS_RUNNER_TOKEN) return loginSettings() ? new Map() : undefined;
    const nodeId = HARNESS_NODE_ID || 'huahuo-mac';
    if (!idSchema.safeParse(nodeId).success || HARNESS_RUNNER_TOKEN.length < 32
      || HARNESS_RUNNER_TOKEN === HARNESS_OPERATOR_TOKEN) return;
    return new Map([[nodeId, HARNESS_RUNNER_TOKEN]]);
  }

  try {
    const parsed = runnerNodesSchema.safeParse(JSON.parse(HARNESS_RUNNER_NODES));
    if (!parsed.success) return;
    const runners = new Map(Object.entries(parsed.data));
    const tokens = new Set(runners.values());
    if (!runners.size || tokens.size !== runners.size || (HARNESS_OPERATOR_TOKEN && tokens.has(HARNESS_OPERATOR_TOKEN))) return;
    return runners;
  } catch {
    return;
  }
}

function authenticatedRunnerNode(request: Request): string | undefined {
  const runners = runnerTokens();
  if (!runners) return;
  const candidate = /^Bearer (hhr_[a-f0-9]{64})$/.exec(request.headers.get('authorization') || '')?.[1];
  if (candidate) {
    const nodeId = getStore().enrolledRunnerNode(candidate);
    if (nodeId) {
      if (runners.has(nodeId) || [...runners.values()].includes(candidate)
        || candidate === process.env.HARNESS_OPERATOR_TOKEN || candidate === process.env.HARNESS_APK_PUBLISH_TOKEN) return;
      return nodeId;
    }
  }
  for (const [nodeId, token] of runners) {
    if (matchesToken(request, token)) return nodeId;
  }
}

async function sessionAccessError(session: Pick<NonNullable<ReturnType<typeof adminSession>>, 'subject'>) {
  const settings = loginSettings();
  if (!settings && !session.subject) return;
  if (!session.subject) return json({ error: 'Unauthorized' }, 401);
  if (!settings) return json({ error: '统一登录暂不可用' }, 503);
  try {
    await currentBusinessRole(settings, feishuClient, session.subject);
  } catch (error) {
    if (error instanceof FeishuLoginError && error.status === 403) {
      return json({ code: 'ACCESS_DENIED', error: '此账号没有当前环境的 Harness 登录权限。' }, 403);
    }
    return json({ error: '暂时无法核对登录权限，请稍后重试。' }, 503);
  }
}

export async function operatorAuthorizationError(request: Request) {
  const { HARNESS_OPERATOR_TOKEN, HARNESS_RUNNER_TOKEN, HARNESS_RUNNER_NODES } = process.env;
  const separated = HARNESS_RUNNER_NODES ? runnerTokens() !== undefined : HARNESS_OPERATOR_TOKEN !== HARNESS_RUNNER_TOKEN;
  if (separated && matchesToken(request, HARNESS_OPERATOR_TOKEN)) return;
  const session = adminSession(request);
  if (!session) return json({ error: 'Unauthorized' }, 401);
  if (request.method !== 'GET' && !browserMutationOrigin(request)) {
    return json({ error: 'Same-origin request required' }, 403);
  }
  return sessionAccessError(session);
}

function buildPublisher(request: Request) {
  const token = process.env.HARNESS_APK_PUBLISH_TOKEN;
  const runners = runnerTokens();
  return token && runners && token !== process.env.HARNESS_OPERATOR_TOKEN && ![...runners.values()].includes(token) && matchesToken(request, token);
}

function personalPublisherToken(request: Request) {
  return /^Bearer (hhp_[a-f0-9]{64})$/.exec(request.headers.get('authorization') || '')?.[1];
}

async function apkAuthorizationError(request: Request) {
  if (buildPublisher(request)) return;
  const token = personalPublisherToken(request);
  if (token) {
    const subject = getStore().apkPublisherAccount(token);
    if (subject) return sessionAccessError({ subject });
  }
  return operatorAuthorizationError(request);
}

export async function postTaskApk(request: Request) {
  const publish = new URL(request.url).searchParams.get('publish') === '1';
  const denied = await (publish ? apkAuthorizationError(request) : operatorAuthorizationError(request));
  if (denied) return denied;
  try {
    if (publish) {
      let manifest: AndroidManifest | undefined;
      const apkId = await saveTaskApk(request, apkDirectory(), async path => { manifest = await inspectAndroidBuild(path); });
      return json({ build: getStore().publishAndroidBuild(apkId, manifest!) }, 201);
    }
    return json({ apkId: await saveTaskApk(request, apkDirectory()) }, 201);
  } catch (error) {
    return errorResponse(error);
  }
}

function macBuild(request: Request) {
  const match = /^((?:0|[1-9][0-9]{0,8})(?:\.(?:0|[1-9][0-9]{0,8})){2})\/(arm64|amd64)$/.exec(request.headers.get('X-Harness-Mac-Build') ?? '');
  return match ? { version: match[1]!, arch: match[2]! } : undefined;
}

function heartbeatNodeName(request: Request) {
  const encoded = request.headers.get('X-Harness-Runner-Name');
  if (!encoded || encoded.length > 1536) return undefined;
  try {
    const parsed = deviceReportSchema.shape.nodeName.safeParse(decodeURIComponent(encoded));
    return parsed.success ? parsed.data : undefined;
  } catch { return undefined; }
}

function post<T extends z.ZodType>(
  path: string, role: Role, schema: T,
  handle: (input: z.output<T>, id: string, request: Request) => Response | Promise<Response>, limit = 768_000,
): ApiRoute {
  return registerApiRoute(`${apiPrefix}${path}`, {
    method: 'POST',
    requiresAuth: false,
    async handler(c) {
      const request = c.req.raw;
      const runnerNode = role === 'runner' ? authenticatedRunnerNode(request) : undefined;
      if (role === 'runner' && !runnerNode) return json({ error: 'Unauthorized' }, 401);
      if (role === 'operator') {
        const denied = await operatorAuthorizationError(request);
        if (denied) return denied;
      }
      try {
        const parsed = schema.safeParse(await readJson(request, limit));
        if (!parsed.success) {
          return json({ error: 'Invalid request', issues: parsed.error.issues.slice(0, 8).map(({ path, message }) => ({ path, message })) }, 400);
        }
        if (runnerNode && (parsed.data as { nodeId?: string }).nodeId !== runnerNode) {
          return json({ error: 'Unknown node' }, 403);
        }
        return await handle(parsed.data, c.req.param('id') ?? '', request);
      } catch (error) {
        return errorResponse(error);
      }
    },
  });
}

function screenshotResponse(encoded: string | undefined): Response {
  if (!encoded || encoded.length > 5_500_000) return json({ error: '没有可显示的现场截图。' }, 404);
  const png = Buffer.from(encoded, 'base64');
  if (!png.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return json({ error: '现场截图无法读取。' }, 422);
  return new Response(png, { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin' } });
}

function get(path: string, handle: (id: string, request: Request) => Response | Promise<Response>, allowPublisher = false): ApiRoute {
  return registerApiRoute(`${apiPrefix}${path}`, {
    method: 'GET',
    requiresAuth: false,
    async handler(c) {
      const denied = await (allowPublisher ? apkAuthorizationError(c.req.raw) : operatorAuthorizationError(c.req.raw));
      if (denied) return denied;
      try { return await handle(c.req.param('id') ?? '', c.req.raw); }
      catch (error) { return errorResponse(error); }
    },
  });
}

function desktopReleaseRoute(path: string, channel: 'runner' | 'menu-preview' | 'operator' | 'operator-preview', artifact = false): ApiRoute {
  return registerApiRoute(`${apiPrefix}${path}`, {
    method: 'GET',
    requiresAuth: false,
    async handler(c) {
      const request = c.req.raw;
      const directory = process.env.HARNESS_DESKTOP_RELEASE_DIR || resolve(dirname(statePath(process.env.HARNESS_DB_PATH, '.harness/cloud.sqlite')), 'desktop-previews');
      if (channel === 'operator' || channel === 'operator-preview') {
        const response = await operatorAuthorizationError(request) ?? await serveDesktopRelease(request,
          directory, artifact, channel === 'operator-preview');
        response.headers.set('Cache-Control', 'private, no-store');
        response.headers.set('Vary', 'Cookie, Authorization');
        return response;
      }
      const runnerNode = authenticatedRunnerNode(request);
      if (!runnerNode) return json({ error: 'Unauthorized' }, 401, desktopReleaseHeaders);
      if (request.headers.get('X-Harness-Runner-Node') !== runnerNode) {
        return json({ error: 'Unknown node' }, 403, desktopReleaseHeaders);
      }
      return serveDesktopRelease(request, directory, artifact, channel === 'menu-preview');
    },
  });
}

// The workflow prepares the snapshot. The authenticated route grants access to the queue.
const prepareBatch = createStep({
  id: 'prepare-ordered-device-batch', inputSchema: batchSchema, outputSchema: batchSchema,
  execute: async ({ inputData }) => batchSchema.parse(inputData),
});
export const batchWorkflow = createWorkflow({
  id: 'prepare-huahuo-batch', inputSchema: batchSchema, outputSchema: batchSchema,
  options: { shouldPersistSnapshot: () => false },
}).then(prepareBatch).commit();

function regressionAppId(batch: Pick<Batch, 'platform' | 'appId'>) {
  // Only the retired iOS identity of this app is eligible for migration.
  if (batch.platform === 'ios' && batch.appId === 'com.hangzhouchuda.huahuoai' && configuredApp('ios') === defaultAppIds.ios) {
    return defaultAppIds.ios;
  }
  return batch.appId;
}

const regressionTarget = { batchId: idSchema, deviceId: hardwareHashSchema };
const diagnosticQuery = z.strictObject({
  runId: idSchema.optional(), deviceId: hardwareHashSchema.optional(), platform: platformSchema.optional(),
  component: diagnosticComponentSchema.optional(), code: diagnosticCodeSchema.optional(),
  model: deviceReportSchema.shape.model.optional(), osVersion: deviceReportSchema.shape.osVersion,
  runnerVersion: z.string().regex(/^(?:0|[1-9][0-9]{0,8})(?:\.(?:0|[1-9][0-9]{0,8})){2}$/).optional(),
  limit: z.string().regex(/^(?:[1-9][0-9]?|100)$/).transform(Number).optional(),
});
const regressionSchema = z.discriminatedUnion('versionMode', [
  z.strictObject({ ...regressionTarget, versionMode: z.literal('original') }),
  z.strictObject({ ...regressionTarget, versionMode: z.literal('installed') }),
  z.strictObject({ ...regressionTarget, versionMode: z.literal('hosted'), androidBuild: androidBuildChoice }),
  z.strictObject({ ...regressionTarget, versionMode: z.literal('previous'), versionBatchId: idSchema }),
  z.strictObject({ ...regressionTarget, versionMode: z.literal('apk'), apkId: apkIdSchema }),
  z.strictObject({ ...regressionTarget, versionMode: z.literal('configured'), versionConfig: versionConfigSchema }),
]);

let chat: HarnessChat | undefined;
function getChat() {
  return chat ??= new HarnessChat(statePath(process.env.HARNESS_CHAT_DB_PATH, '.harness/chat.sqlite'), getStore(), async (batch, recipient) => {
    await requireTaskApk(batch.apkId);
    const run = await batchWorkflow.createRun();
    const result = await run.start({ inputData: batch });
    if (result.status !== 'success') throw new Error('Could not prepare batch');
    getStore().enqueueBatch(result.result, null, recipient);
    refreshBatchReport(batch.batchId);
  });
}

function refreshBatchReport(batchId: string) {
  const batch = getStore().getBatch(batchId, { includeRecoveryEvents: true });
  if (batch) writeBatchReport(batch, statePath(process.env.HARNESS_REPORT_DIR, '.harness/reports'));
  return batch;
}

const feishuClient = 'huahuo-harness';
const feishuCallbackPath = `${apiPrefix}/session/feishu/callback`;
const loginSettings = () => feishuLoginConfig(process.env, process.env.HARNESS_ADMIN_ORIGIN);

function batchFeishuRecipient(request: Request) {
  if (request.headers.has('authorization')) return;
  const subject = adminSession(request)?.subject;
  const appId = process.env.HARNESS_FEISHU_LOGIN_APP_ID?.trim();
  if (subject && appId && /^cli_[A-Za-z0-9]{1,120}$/.test(appId)) return { ...subject, appId };
}
const loginSchema = z.strictObject({
  username: z.string().min(1).max(128),
  password: z.string().min(1).max(1024),
});

const runnerEnrollmentSchema = z.strictObject({
  reconfirmFrom: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  installationSecret: z.string().regex(/^[a-f0-9]{64}$/),
  name: z.string().trim().min(1).max(128).regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u),
});

function enrollmentConfirmation(approve: boolean, kind: 'runner' | 'apk' = 'runner'): ApiRoute {
  const prefix = kind === 'apk' ? '/apk/publishers/' : '/runner/enroll/';
  return registerApiRoute(apiPrefix + prefix + ':id' + (approve ? '/approve' : ''), {
    method: approve ? 'POST' : 'GET', requiresAuth: false,
    async handler(c) {
      const request = c.req.raw;
      try {
        const session = adminSession(request);
        if (!session?.subject) return json({error:'请先使用团队账号登录。'}, 401);
        const settings = loginSettings();
        if (!settings) return json({error:'团队登录暂不可用。'}, 503);
        if (approve && browserMutationOrigin(request)?.origin !== settings.appOrigin) return json({error:'请在团队后台确认绑定。'}, 403);
        const denied = await sessionAccessError(session);
        if (denied) return denied;
        const requestId = c.req.param('id') ?? '';
        if (approve && !z.strictObject({}).safeParse(await readJson(request, 1024)).success) return json({error:'Invalid request'}, 400);
        const enrollment = approve
          ? getStore().approveRunnerEnrollment(requestId, JSON.stringify(session.subject), kind)
          : getStore().runnerEnrollment(requestId, kind);
        return enrollment ? json(enrollment) : json({error:'绑定请求已失效。请在这台 Mac 上重新发起绑定。'}, 410);
      } catch (error) { return errorResponse(error); }
    },
  });
}

function tasks() {
  return devTasks(statePath(process.env.HARNESS_DB_PATH, '.harness/cloud.sqlite') + '.dev.sqlite');
}

let promotions: Promotions | undefined;
function releaseDesk() {
  return promotions ??= new Promotions(statePath(process.env.HARNESS_DB_PATH, '.harness/cloud.sqlite') + '.promotions.sqlite');
}
const member = (request: Request) => teamMember(request, loginSettings());

export const harnessRoutes = [
  registerApiRoute(apiPrefix + '/promotions/callback', {
    method: 'GET', requiresAuth: false,
    handler: () => releaseEnabled(loginSettings()) ? callbackPage() : json({ error: 'Not found' }, 404),
  }),
  ...(['GET','POST'] as const).map(method=>registerApiRoute(apiPrefix+'/promotions/automation',{
    method,requiresAuth:false,async handler(c) {
      if(!releaseEnabled(loginSettings()))return json({error:'Not found'},404);
      try {
        const request=c.req.raw, identity=await automationIdentity(request,method==='POST');
        if(method==='GET')return json({versions:releaseDesk().versions.queue().filter(v=>v.main===identity.main)});
        const input=cloudResult.parse(await readJson(request,4096));
        if(input.main!==identity.main)throw new TaskError(409,'工作流基准已变化。');
        releaseDesk().versions.result(input,identity.run,identity.attempt);
        return json({recorded:true});
      } catch(e) { return errorResponse(e); }
    },
  })),
  get('/promotions/versions',(_,request)=>{
    const m=member(request);
    return json({owner:Boolean(ownerToken(m.session)),versions:releaseDesk().versions.publicList(m.tenant)});
  }),
  get('/promotions/history',(_,request)=>json(releaseDesk().history(member(request)))),
  post('/promotions/versions/preview','operator',versionKey.extend({testPR:z.number().int().positive()}),async (input,_,request)=>
    json(await releaseDesk().preview(member(request),input)),1024),
  post('/promotions/versions','operator',scope,async (input,_,request)=>json(await releaseDesk().createVersion(member(request),input),201),65536),
  post('/promotions/versions/edit','operator',editScope,(input,_,request)=>json(releaseDesk().versions.reset(member(request),input,input.scope)),65536),
  post('/promotions/versions/freeze','operator',versionKey,async (input,_,request)=>json(await releaseDesk().freeze(member(request),input)),512),
  post('/promotions/versions/accept','operator',acceptTest,async (input,_,request)=>json(await releaseDesk().accept(member(request),input)),1024),
  post('/promotions/versions/reconcile','operator',versionKey,async (input,_,request)=>json(await releaseDesk().reconcile(member(request),input)),512),
  post('/promotions/versions/reopen','operator',versionKey,(input,_,request)=>json(releaseDesk().versions.reset(member(request),input)),512),
  post('/promotions/versions/archive','operator',versionKey,(input,_,request)=>{
    const m=member(request),v=releaseDesk().versions.current(m.tenant,input);
    if(v.state!=='draft')throw new TaskError(409,'请先退回草稿。');
    return json(releaseDesk().versions.transition(v,{state:'archived'},m.name,'归档版本'));
  },512),
  get('/promotions', async (_, request) => {
    const user = member(request);
    return json(await releaseDesk().board(user));
  }),
  post('/promotions/request', 'operator', requestSchema, async (input, _, request) => {
    const user = member(request);
    await releaseDesk().submit(user, input);
    return json({ requested: true });
  }, 2048),
  post('/promotions/authorize', 'operator', z.strictObject({}), (_, __, request) => {
    const { session, origin } = member(request);
    return json(authorize(session, origin));
  }, 64),
  post('/promotions/connect', 'operator', codeSchema, async (input, _, request) => {
    const { session, origin } = member(request);
    await connect(session, origin, input);
    return json({ connected: true });
  }, 1024),
  post('/promotions/disconnect', 'operator', z.strictObject({}), (_, __, request) => {
    revoke(member(request).session);
    return json({ connected: false });
  }, 64),
  post('/promotions/prepare', 'operator', selection, async (input, _, request) => {
    const user = member(request);
    return json(await releaseDesk().prepare(user, input));
  }, 1024),
  post('/promotions/merge', 'operator', mergeSchema, async (input, _, request) => {
    const user = member(request);
    return json(await releaseDesk().merge(user, input, async () => {
      if (await sessionAccessError(user.session) || member(request).session !== user.session) {
        throw new TaskError(403, 'Harness 登录状态已变化，请重新登录。');
      }
    }));
  }, 1024),
  registerApiRoute(apiPrefix + '/dev/diagnostics', {
    method: 'POST', requiresAuth: false,
    async handler(c) {
      if (!devEnabled() || !loginSettings()) return json({ error: '排障转交尚未启用。' }, 404);
      try {
        const request = c.req.raw;
        const { owner, source, input } = readDiagnosticTask(request, await readBody(request, 32_768));
        const task = await tasks().create(owner, input, source);
        return json({ taskId: task.id }, 200);
      } catch (error) {
        if (error instanceof SyntaxError) return json({ error: 'Invalid JSON body' }, 400);
        return errorResponse(error);
      }
    },
  }),
  get('/dev/tasks', (_, request) => {
    const owner = devOwner(request);
    const versions=releaseEnabled(loginSettings()) && adminSession(request)?.subject
      ? releaseDesk().versions.publicList(member(request).tenant).filter(v=>v.state==='draft') : [];
    return json({ tasks: tasks().store.list(owner), projects: projectOptions, versions });
  }),
  get('/dev/tasks/:id', (id, request) => json({ task: tasks().store.get(devOwner(request), devId(id)) })),
  post('/dev/tasks', 'operator', devSchemas.create, async ({binding,...input}, _, request) => {
    const owner=devOwner(request);
    if(binding && !input.repositories.includes('server'))throw new TaskError(400,'版本任务需关联 Server 项目。');
    const current=binding && await releaseDesk().binding(member(request),binding.id,binding.task);
    return json({task:await tasks().create(owner,input,undefined,current)},201);
  },32_768),
  post('/dev/tasks/:id/approve', 'operator', devSchemas.action, async (_, id, request) =>
    json({ task: await tasks().approve(devOwner(request), devId(id)) }), 256),
  post('/dev/tasks/:id/cancel', 'operator', devSchemas.action, async (_, id, request) =>
    json({ task: await tasks().cancel(devOwner(request), devId(id)) }), 256),
  registerApiRoute(apiPrefix + '/runner/enroll/start', {
    method: 'POST', requiresAuth: false,
    async handler(c) {
      try {
        if (!loginSettings()) return json({error:'此后台尚未启用团队登录。'}, 503);
        if (c.req.raw.headers.has('origin') || c.req.raw.headers.has('cookie')) return json({ error: '请从 Mac 上的 Runner 发起绑定。' }, 403);
        const parsed = runnerEnrollmentSchema.safeParse(await readJson(c.req.raw, 2048));
        if (!parsed.success) return json({error:'Invalid runner enrollment request'}, 400);
        const result = getStore().startRunnerEnrollment(parsed.data.installationSecret, parsed.data.name, parsed.data.reconfirmFrom);
        return result ? json(result) : json({error:'当前绑定请求较多，请稍后重试。'}, 429, {'Retry-After':'30'});
      } catch (error) { return errorResponse(error); }
    },
  }),
  enrollmentConfirmation(false),
  enrollmentConfirmation(true),
  registerApiRoute(apiPrefix + '/apk/publishers/start', {
    method: 'POST', requiresAuth: false,
    async handler(c) {
      try {
        const request = c.req.raw;
        if (!loginSettings()) return json({ error: '团队登录暂不可用。' }, 503);
        if (request.headers.has('origin') || request.headers.has('cookie')) return json({ error: '请从本机发布命令发起授权。' }, 403);
        const token = personalPublisherToken(request);
        if (!token || token === process.env.HARNESS_OPERATOR_TOKEN || token === process.env.HARNESS_APK_PUBLISH_TOKEN ||
            [...(runnerTokens()?.values() ?? [])].includes(token)) return json({ error: '请使用这台 Mac 的独立发布凭据。' }, 400);
        const payload = z.strictObject({ name: runnerEnrollmentSchema.shape.name }).safeParse(await readJson(request, 1024));
        if (!payload.success) return json({ error: '请提供 Mac 名称。' }, 400);
        const result = getStore().startApkPublisher(token, payload.data.name);
        return result ? json(result, 200, { 'Cache-Control': 'no-store' }) : json({ error: '请稍后重试。' }, 429, { 'Retry-After': '30' });
      } catch (error) { return errorResponse(error); }
    },
  }),
  enrollmentConfirmation(false, 'apk'),
  enrollmentConfirmation(true, 'apk'),
  registerApiRoute(apiPrefix + '/roles', {
    method: 'GET', requiresAuth: false,
    handler(c) {
      const settings = loginSettings();
      if (!settings || !catalogAuthorized(settings, feishuClient, c.req.raw.headers)) return json({ error: 'Unauthorized' }, 401);
      return json({ roles: businessRoles });
    },
  }),
  registerApiRoute(`${apiPrefix}/runner/identity`, {
    method: 'GET', requiresAuth: false,
    handler(c) {
      const nodeId = authenticatedRunnerNode(c.req.raw);
      return nodeId ? json({ nodeId }) : json({ error: 'Unauthorized' }, 401);
    },
  }),
  desktopReleaseRoute('/runner/desktop-release', 'runner'),
  desktopReleaseRoute('/runner/desktop-release/package', 'runner', true),
  desktopReleaseRoute('/runner/menu-preview', 'menu-preview'),
  desktopReleaseRoute('/runner/menu-preview/package', 'menu-preview', true),
  desktopReleaseRoute('/desktop/releases', 'operator'),
  desktopReleaseRoute('/desktop/releases/package', 'operator', true),
  desktopReleaseRoute('/desktop/previews', 'operator-preview'),
  desktopReleaseRoute('/desktop/previews/package', 'operator-preview', true),
  registerApiRoute('/healthz', {
    method: 'GET', requiresAuth: false,
    handler() {
      const operator = process.env.HARNESS_OPERATOR_TOKEN;
      if (!operator || operator.length < 32 || !runnerTokens()) {
        return json({ status: 'unavailable' }, 503);
      }
      try {
        getChat();
        const reportDir = statePath(process.env.HARNESS_REPORT_DIR, '.harness/reports');
        mkdirSync(reportDir, { recursive: true, mode: 0o700 });
        accessSync(reportDir, constants.W_OK);
        return json({ status: 'ok' });
      } catch (error) {
        console.error('Harness storage unavailable', error instanceof Error ? error.name : typeof error);
        return json({ status: 'unavailable' }, 503);
      }
    },
  }),
  registerApiRoute(apiPrefix + '/setup/apk.md', {
    method: 'GET', requiresAuth: false,
    handler: () => new Response(apkPublisherGuide, { headers: { 'Content-Type': 'text/markdown; charset=utf-8', 'X-Content-Type-Options': 'nosniff' } }),
  }),
  registerApiRoute(macSetupPath, {
    method: 'GET', requiresAuth: false,
    handler: () => new Response(macSetupGuide, { headers: {
      'Content-Type': 'text/markdown; charset=utf-8', 'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    } }),
  }),
  registerApiRoute('/admin', {
    method: 'GET', requiresAuth: false,
    handler: () => new Response(adminHtml, { headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    } }),
  }),
  registerApiRoute(`${apiPrefix}/session`, {
    method: 'GET', requiresAuth: false,
    async handler(c) {
      const session = adminSession(c.req.raw);
      const settings = loginSettings();
      const denied = session && await sessionAccessError(session);
      if (denied && denied.status !== 403 && denied.status !== 401) return denied;
      return json({ authenticated: Boolean(session) && !denied, ...(session && !denied && devEnabled() && { devEnabled: true }),
        ...(session?.subject && !denied && releaseEnabled(settings) && { promotionsEnabled: true }),
        ...(denied?.status === 403 ? { accessDenied: true } : {}), ...(settings ? { feishu: true, loginOrigin: settings.appOrigin,
        ssoSignOutUrl: settings.publicOrigin + '/login/logout' } : {}), ...(!denied && session?.name ? { name: session.name } : {}) });
    },
  }),
  registerApiRoute(`${apiPrefix}/session/feishu/start`, {
    method: 'GET', requiresAuth: false,
    async handler() {
      const settings = loginSettings();
      if (!settings) return json({ error: 'Feishu login disabled' }, 404);
      try {
        const start = await startFeishuLogin(settings, feishuClient, feishuCallbackPath);
        return new Response(null, { status: 303, headers: { Location: start.location, 'Set-Cookie': start.cookie, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
      } catch (error) {
        const reason = error instanceof FeishuLoginError && error.status === 429 ? 'limited' : 'unavailable';
        return new Response(null, { status: 303, headers: { Location: '/admin?sso=' + reason, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
      }
    },
  }),
  registerApiRoute(feishuCallbackPath, {
    method: 'GET', requiresAuth: false,
    async handler(c) {
      const settings = loginSettings();
      if (!settings) return json({ error: 'Feishu login disabled' }, 404);
      const request = c.req.raw;
      const headers = new Headers({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Set-Cookie': flowCookie(settings, feishuClient, feishuCallbackPath) });
      try {
        const tickets = new URL(request.url).searchParams.getAll('ticket');
        const identity = await redeemFeishuLogin(settings, feishuClient, request.headers.get('cookie') ?? '', tickets.length === 1 ? tickets[0] : null);
        headers.append('Set-Cookie', startAdminSession(request, new URL(settings.appOrigin), identity.name, { openId: identity.openId, tenantKey: identity.tenantKey }));
        headers.set('Location', '/admin?sso=ok');
      } catch (error) {
        const denied = error instanceof FeishuLoginError && error.status === 403;
        if (denied) headers.append('Set-Cookie', endAdminSession(request, new URL(settings.appOrigin)));
        headers.set('Location', denied ? '/admin?sso=denied' : '/admin?sso=failed');
      }
      return new Response(null, { status: 303, headers });
    },
  }),
  registerApiRoute(`${apiPrefix}/session/login`, {
    method: 'POST', requiresAuth: false,
    async handler(c) {
      const request = c.req.raw;
      const origin = browserMutationOrigin(request);
      if (!origin) return json({ error: 'Same-origin request required' }, 403);
      try {
        if (loginSettings()) return json({ error: 'Feishu login required' }, 403);
        const parsed = loginSchema.safeParse(await readJson(request, 8_192));
        if (!parsed.success) return json({ error: 'Invalid username or password' }, 401);
        const { username, password } = parsed.data;
        const verification = await verifyAdminCredentials(username, password);
        if (verification.status === 'limited') {
          return json({ error: 'Too many login attempts' }, 429, { 'Retry-After': String(verification.retryAfter) });
        }
        if (verification.status === 'unavailable') return json({ error: 'Admin sign-in is unavailable' }, 503);
        if (verification.status === 'invalid') return json({ error: 'Invalid username or password' }, 401);
        return json({ authenticated: true }, 200, { 'Set-Cookie': startAdminSession(request, origin) });
      } catch (error) {
        return errorResponse(error);
      }
    },
  }),
  registerApiRoute(`${apiPrefix}/session/logout`, {
    method: 'POST', requiresAuth: false,
    handler(c) {
      const request = c.req.raw;
      const origin = browserMutationOrigin(request);
      if (!origin) return json({ error: 'Same-origin request required' }, 403);
      const active = adminSession(request);
      if (active) revoke(active);
      return json({ authenticated: false }, 200, { 'Set-Cookie': endAdminSession(request, origin) });
    },
  }),
  get('/android-builds', (_, request) => {
    const appId = new URL(request.url).searchParams.get('appId');
    if (appId !== null && !appIdSchema.safeParse(appId).success) return json({ error: '应用包名无效。' }, 400);
    return json({ defaultAppId: process.env.HARNESS_ANDROID_APP_ID || defaultAppIds.android, builds: getStore().listAndroidBuilds(appId ?? undefined) });
  }, true),
  get('/devices', (_, request) => {
    const nodeId = new URL(request.url).searchParams.get('nodeId') ?? undefined;
    if (nodeId !== undefined && !idSchema.safeParse(nodeId).success) return json({ error: 'Invalid node ID' }, 400);
    const store = getStore();
    return json({ devices: store.listDevices(undefined, nodeId, true), nodes: store.listNodes(nodeId), pendingConnections: store.listPendingConnections(nodeId) });
  }),
  get('/overview', (_, request) => {
    const node = new URL(request.url).searchParams.get('nodeId');
    if (node !== null && !idSchema.safeParse(node).success) return json({ error: 'Invalid node ID' }, 400);
    return json(getStore().overview(node ?? undefined));
  }),
  get('/devices/events', (_, request) => watchDeviceUpdates(request)),
  get('/desktop/nodes/:id', (nodeId) => {
    if (!idSchema.safeParse(nodeId).success) return json({ error: 'Invalid node ID' }, 400);
    const store = getStore();
    const runs = store.listRuns(nodeId);
    const { totals, devices: deviceStats } = summarizeExecutions(runs);
    return json({ nodes: store.listNodes(nodeId), devices: store.listDevices(undefined, nodeId, true),
      pendingConnections: store.listPendingConnections(nodeId), batches: store.listBatches(nodeId), runs, totals, deviceStats });
  }),
  get('/desktop/nodes/:id/handoffs', (nodeId, request) => idSchema.safeParse(nodeId).success
    ? json({ handoffs: getStore().listHandoffs(nodeId, new URL(request.url).searchParams.get('state') === 'waiting') }) : json({ error: 'Invalid node ID' }, 400)),
  registerApiRoute(`${apiPrefix}/integrations/feishu/handoff`, {
    method: 'POST', requiresAuth: false,
    async handler(c) {
      const request = c.req.raw;
      try {
        const config = feishuHandoffCallbackConfigFromEnv();
        if (!config) return json({ error: 'Feishu callbacks disabled' }, 404);
        const event = verifyFeishuHandoffCallback(config, request.headers, await readBody(request, 65_536));
        if (!event) return json({ error: 'Unauthorized callback' }, 403);
        if (event.kind === 'challenge') return json({ challenge: event.challenge });
        const outcome = getStore().replyToHandoffOutcome(event.requestId, { decision: event.decision }, 'feishu');
        await rememberAcceptedReply(outcome);
        const content = !outcome ? '找不到这条请求。'
          : outcome.accepted ? '已记录回复，Runner 会重新核对现场。'
          : outcome.handoff.state === 'expired' || (outcome.handoff.state === 'waiting' && outcome.handoff.expiresAt <= Date.now()) ? '请求已超时，这次答复未采用。'
          : outcome.handoff.state === 'waiting' ? '已收到先前回复，这次答复未采用。'
          : '请求已结束，这次答复未采用。';
        return json({ toast: { type: 'info', content } });
      } catch (error) {
        return errorResponse(error);
      }
    },
  }),
  registerApiRoute(`${apiPrefix}/integrations/feishu/direct-handoff`, {
    method: 'POST', requiresAuth: false,
    async handler(c) {
      try { return await handleDirectFeishuHandoff(c.req.raw); }
      catch (error) { return errorResponse(error); }
    },
  }),
  get('/handoffs', (_, request) => json({ handoffs: getStore().listHandoffs(undefined, new URL(request.url).searchParams.get('state') === 'waiting') })),
  get('/handoffs/:id/screenshot', id => z.uuid().safeParse(id).success
    ? screenshotResponse(getStore().handoffReviewScreenshot(id)) : json({ error: 'Invalid request ID' }, 400)),
  get('/handoffs/:id/observations', id => z.uuid().safeParse(id).success
    ? fieldThreadResponse(getStore().handoffObservationContext(id)) : json({ error: 'Invalid request ID' }, 400)),
  post('/handoffs/:id/observations', 'operator', observationInput, async ({ turnId, note }, id) => {
    if (!z.uuid().safeParse(id).success) return json({ error: 'Invalid request ID' }, 400);
    const store = getStore();
    const thread = store.handoffObservationContext(id);
    if (!thread) return fieldThreadResponse(null);
    const existing = thread.observations.find(item => item.turnId === turnId);
    if (existing) {
      if (existing.note !== note) throw new StoreConflict('同一条反馈的内容已变化，请刷新。');
      return fieldThreadResponse(thread);
    }
    if (!thread.active) throw new StoreConflict('这一步已停止接收现场反馈。');
    const run = store.getRun(thread.request.runId);
    const version = store.runObservationVersion(thread.request.runId);
    thread.operatorObservations = store.runInputs(thread.request.runId, 5).map(row => row.note);
    try { thread.agentNotes = await getCaseAgentMemory().context(thread.request.runId, run?.job.steps.map(s => s.id)); }
    catch { /* The confirmed case, local evidence and earlier feedback still guide this turn. */ }
    const guidance = await fieldGuidance(thread, note);
    const current = store.handoffObservationContext(id);
    const unchanged = current?.request.recheckRevision === thread.request.recheckRevision && current?.request.reply?.decision === thread.request.reply?.decision
      && store.runObservationVersion(thread.request.runId) === version;
    const saved = store.saveHandoffObservation(id, thread.observations.length, turnId, note,
      unchanged ? guidance : '刚收到新的现场信息，请按当前待办的完成条件核对手机。');
    if (saved) await rememberCaseEvent({ runId: saved.request.runId, stepId: saved.step.id, eventId: turnId, kind: 'human-observed' });
    return fieldThreadResponse(saved);
  }, 2_048),
  post('/handoffs/:id/recheck', 'operator', z.strictObject({ turnId: z.uuid() }), ({ turnId }, id) => {
    if (!z.uuid().safeParse(id).success) return json({ error: 'Invalid request ID' }, 400);
    const outcome = getStore().requestHandoffRecheck(id, turnId);
    return outcome ? json(outcome) : json({ error: 'Handoff not found' }, 404);
  }, 1_024),
  post('/handoffs/:id/reply', 'operator', handoffReplySchema, async (reply, id) => {
    if (!z.uuid().safeParse(id).success) return json({ error: 'Invalid request ID' }, 400);
    const outcome = getStore().replyToHandoffOutcome(id, reply, 'admin');
    await rememberAcceptedReply(outcome);
    return outcome ? json(outcome) : json({ error: 'Handoff not found' }, 404);
  }, 2_048),
  get('/chat/:id/evidence', (id, request) => {
    const key = new URL(request.url).searchParams.get('key');
    return screenshotResponse(key && z.uuid().safeParse(id).success ? goalScreenshot(id, key) : undefined);
  }),
  get('/chat/:id', (id) => z.uuid().safeParse(id).success
    ? json({ conversation: getChat().read(id) }) : json({ error: 'Invalid conversation ID' }, 400)),
  post('/chat/:id/stop', 'operator', z.strictObject({ messageId: z.uuid() }), ({messageId}, id) => {
    if (!z.uuid().safeParse(id).success || !stopGoal(getStore().goals, messageId, id)) return json({error:'任务已结束或不存在'},409);
    return json({conversation:getChat().read(id)});
  }, 1024),
  post('/chat/messages', 'operator', chatRequestSchema, (input, _, request) =>
    json({ conversation: getChat().accept(input, batchFeishuRecipient(request)) }, 202), 12_000_000),
  post('/devices/:id/wireless-connect', 'operator', z.strictObject({ nodeId: idSchema, cancelExpiresAt: z.number().int().positive().optional() }), ({ nodeId, cancelExpiresAt }, deviceId) => {
    if (!hardwareHashSchema.safeParse(deviceId).success) return json({ error: 'Invalid device ID' }, 400);
    getStore().requestWirelessConnection(deviceId, nodeId, cancelExpiresAt);
    notifyDeviceWatchers();
    return json({ accepted: true }, 202);
  }, 1_024),
  post('/devices/:id/prepare', 'operator', z.strictObject({ nodeId: idSchema.optional() }), ({ nodeId }, deviceId) => {
    if (!hardwareHashSchema.safeParse(deviceId).success) return json({ error: 'Invalid device ID' }, 400);
    const preparation = getStore().requestDevicePreparation(deviceId, nodeId);
    return preparation ? json({ preparation }, 202) : json({ error: 'Device not found' }, 404);
  }, 1_024),
  post('/devices/:id/retry-test-connection', 'operator', z.strictObject({ sourceRunId: idSchema, mode: z.enum(['current','usb','wifi']).default('current') }), ({ sourceRunId, mode }, deviceId) => {
    if (!hardwareHashSchema.safeParse(deviceId).success) return json({ error: 'Invalid device ID' }, 400);
    return json(getStore().retryIosTestConnection(deviceId, sourceRunId, mode), 202);
  }, 1024),
  get('/diagnostics', (_, request) => {
    const query = new URL(request.url).searchParams;
    const values = Object.fromEntries(query);
    const parsed = diagnosticQuery.safeParse(values);
    if (!parsed.success || query.size !== Object.keys(values).length) return json({ error: 'Invalid diagnostic filters' }, 400);
    const { limit = 50, ...filters } = parsed.data;
    return json({ diagnostics: getStore().listDiagnostics(filters, limit) });
  }),
  get('/runs', () => {
    const runs = getStore().listRuns();
    return json({ runs, summary: summarizeExecutions(runs) });
  }),
  get('/runs/:id', (runId, request) => {
    if (!idSchema.safeParse(runId).success) return json({ error: 'Invalid run ID' }, 400);
    const store = getStore();
    const flow = new URL(request.url).searchParams.get('view') === 'flow';
    const run = store.getRun(runId, { includeScreenshot: !flow });
    if (!run) return json({ error: 'Run not found' }, 404);
    const lastConnection = run.status === 'interrupted' && !run.result ? store.lastRunConnection(runId) : undefined;
    const {advice, analysisEvidence} = diagnoseExecution(run, run.events, lastConnection);
    return json({ run: { ...run, batchId: run.batchId ?? null, handoffs: store.runHandoffs(runId, { operatorView: flow }),
      ...(advice && { diagnosis: advice }),
      ...(!flow && { timing: runTimingFields(run), observations: store.runInputs(runId),
        ...(analysisEvidence && diagnosticReviewer() && { canAnalyzeDiagnostics: true }) }) } });
  }),
  post('/runs/:id/analyze-diagnostics', 'operator', z.strictObject({}), async (_, runId, request) => {
    if (!idSchema.safeParse(runId).success) return json({ error: 'Invalid run ID' }, 400);
    const run = getStore().getRun(runId, { includeScreenshot: false });
    if (!run) return json({ error: 'Run not found' }, 404);
    const {analysisEvidence} = diagnoseExecution(run, run.events);
    if (!analysisEvidence) return json({ error: '当前记录无需综合分析，请查看故障诊断和处理方法。' }, 409);
    const review = diagnosticReviewer();
    if (!review) return json({ error: '故障分析暂不可用，请查看已上报的诊断记录。' }, 503);
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]);
    try {
      return json({ analysis: await review(run.job.platform, analysisEvidence, signal) });
    } catch {
      return json({ error: '这次未能完成故障分析。可以重试，也可以直接查看诊断记录。' }, 503);
    }
  }, 1024),
  get('/runs/:id/step-observations', (runId, request) => {
    const step = idSchema.safeParse(new URL(request.url).searchParams.get('step'));
    if (!idSchema.safeParse(runId).success || !step.success) return json({ error: 'Invalid run or step ID' }, 400);
    return json({ observations: getStore().stepObservations(runId, step.data) });
  }),
  get('/runs/:id/review-screenshot', (runId, request) => {
    if (!idSchema.safeParse(runId).success) return json({ error: 'Invalid run ID' }, 400);
    const at = new URL(request.url).searchParams.get('at');
    if (at !== null && !/^\d{1,15}$/.test(at)) return json({ error: 'Invalid review timestamp' }, 400);
    const encoded = getStore().reviewScreenshot(runId, at === null ? undefined : Number(at));
    return screenshotResponse(encoded);
  }),
  get('/runs/:id/screenshot', (runId) => {
    if (!idSchema.safeParse(runId).success) return json({ error: 'Invalid run ID' }, 400);
    return screenshotResponse(getStore().resultScreenshot(runId));
  }),
  post('/runs/:id/observations', 'operator', observationInput, async ({ turnId, note }, runId) => {
    if (!idSchema.safeParse(runId).success) return json({ error: 'Invalid run ID' }, 400);
    const receipt = getStore().addRunInput(runId, turnId, note);
    if (!receipt) return json({ error: 'Run not found' }, 404);
    if (!receipt.accepted) return json({ error: '本轮执行已结束，补充未采用。' }, 409);
    void rememberCaseEvent({ runId, stepId: 'case', eventId: 'operator-' + turnId, kind: 'human-observed' });
    return json(receipt);
  }),
  post('/runs/:id/resume', 'operator', z.strictObject({ confirmed: z.literal(true), reviewedAt: z.number().int().nonnegative().optional() }), ({ reviewedAt }, runId) => {
    if (!idSchema.safeParse(runId).success) return json({ error: 'Invalid run ID' }, 400);
    const store = getStore();
    if (!store.resolveRunReview(runId, reviewedAt)) return json({ error: '这条用例已无需确认，请查看设备的最新状态。' }, 409);
    const batchId = store.batchForRun(runId);
    if (batchId) refreshBatchReport(batchId);
    notifyDeviceWatchers();
    return reviewedAt === undefined ? json({ run: store.getRun(runId) }) : json({ runId, confirmed: true });
  }),
  get('/batches', (_, request) => {
    const params = new URL(request.url).searchParams;
    const node = params.get('nodeId');
    if (node !== null && !idSchema.safeParse(node).success) return json({ error: 'Invalid node ID' }, 400);
    if (!params.has('page')) return json({ batches: getStore().listBatches(node ?? undefined) });
    const page = Number(params.get('page')), query = (params.get('q') || '').trim(), status = params.get('status') || '';
    if (!Number.isSafeInteger(page) || page < 1 || query.length > 256 || !['', 'queued', 'running', 'completed', 'needs-review'].includes(status)) {
      return json({ error: '批次查询条件无效。' }, 400);
    }
    return json(getStore().batchPage(page, query, status, node ?? undefined));
  }),
  get('/batches/:id', (batchId, request) => {
    if (!idSchema.safeParse(batchId).success) return json({ error: 'Invalid batch ID' }, 400);
    const includeRecoveryEvents = new URL(request.url).searchParams.get('view') === 'report';
    const batch = getStore().getBatch(batchId, { includeRecoveryEvents });
    if (!batch) return json({ error: 'Batch not found' }, 404);
    if (!includeRecoveryEvents) return json({ batch });
    return json({ batch: { ...batch, timing: batchTimingFields(batch), cases: batch.cases.map(entry => ({
      ...entry, ...(entry.run ? { timing: runTimingFields(entry.run) } : {}), evidence: caseReportEvidence(entry),
    })) } });
  }),
  get('/batches/:id/versions', (id, request) => {
    const node = new URL(request.url).searchParams.get('nodeId');
    if (!idSchema.safeParse(id).success || (node !== null && !idSchema.safeParse(node).success)) return json({ error: 'Invalid ID' }, 400);
    const store = getStore();
    const source = store.getBatchDefinition(id);
    if (!source) return json({ versions: [] });
    const appId = regressionAppId(source);
    return json({ appId, versions: store.previousBatchBuilds(appId, source.platform, node ?? undefined) });
  }),
  get('/batches/:id/report', (batchId) => {
    if (!idSchema.safeParse(batchId).success) return json({ error: 'Invalid batch ID' }, 400);
    const batch = refreshBatchReport(batchId);
    return batch ? new Response(renderBatchReport(batch), { headers: {
      'Content-Type': 'text/markdown; charset=utf-8',
      'Content-Disposition': `attachment; filename="${batchId}.md"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    } }) : json({ error: 'Batch not found' }, 404);
  }),
  post('/batches', 'operator', batchSchema, async (input, _, request) => {
    const recipient = batchFeishuRecipient(request);
    if (input.apkId && input.androidBuild) return json({ error: '请选择一种 APK 版本来源。' }, 400);
    await requireTaskApk(input.apkId);
    const run = await batchWorkflow.createRun();
    const result = await run.start({ inputData: input });
    if (result.status !== 'success') return json({ error: 'Could not prepare batch' }, 422);
    getStore().enqueueBatch(result.result, null, recipient);
    return json({ batch: refreshBatchReport(input.batchId) }, 202);
  }),
  post('/batches/:id/regressions', 'operator', regressionSchema, async (input, parentId, request) => {
    const recipient = batchFeishuRecipient(request);
    if (!idSchema.safeParse(parentId).success || input.batchId === parentId) return json({ error: '需要独立的子批次编号。' }, 400);
    const store = getStore();
    const original = store.getBatchDefinition(parentId);
    if (!original) return json({ error: '原批次不存在。' }, 404);
    const appId = regressionAppId(original);
    let apkId, versionConfig, androidBuild;
    switch (input.versionMode) {
      case 'previous': {
        const source = store.getBatchDefinition(input.versionBatchId);
        if (!source || source.appId !== appId || source.platform !== original.platform || !(source.apkId || source.versionConfig)) {
          return json({ error: '请选择同一应用、同一平台已指定过的构建。' }, 400);
        }
        if (source.androidBuild) androidBuild = source.apkId;
        else ({ apkId, versionConfig } = source);
        break;
      }
      case 'original':
        if (appId !== original.appId && original.versionConfig) {
          return json({ error: '原批次指定的构建属于迁移前的应用。请选设备已安装版本，或为新应用指定构建。' }, 409);
        }
        if (original.androidBuild) androidBuild = original.apkId;
        else ({ apkId, versionConfig } = original);
        break;
      case 'hosted': androidBuild = input.androidBuild; break;
      case 'apk': apkId = input.apkId; break;
      case 'configured': versionConfig = input.versionConfig; break;
    }
    const batch = batchSchema.safeParse({ ...original, appId, apkId, versionConfig, androidBuild, batchId: input.batchId, deviceId: input.deviceId });
    if (!batch.success) return json({ error: '测试版本与原批次的平台或用例不匹配。' }, 400);
    await requireTaskApk(batch.data.apkId);
    store.enqueueBatch(batch.data, parentId, recipient);
    return json({ batch: refreshBatchReport(input.batchId) }, 202);
  }),
  post('/batches/normalize', 'operator', normalizeBatchSchema, async (input) => {
    try { return json({ cases: await normalizeCases(input) }); }
    catch { return json({ error: 'Could not normalize the list. Check its format and any configured model.' }, 422); }
  }),
  post('/batches/:id/resume', 'operator', z.strictObject({ confirmed: z.literal(true) }), (_, batchId) => {
    if (!idSchema.safeParse(batchId).success) return json({ error: 'Invalid batch ID' }, 400);
    if (!getStore().resolveBatch(batchId)) return json({ error: 'Batch is not waiting for review' }, 409);
    return json({ batch: refreshBatchReport(batchId) });
  }),
  post('/runner/heartbeat', 'runner', heartbeatSchema, ({ nodeId, devices, heldRuns, preparedRequests }, _, request) => {
    const store = getStore();
    const incomplete = request.headers.get('X-Harness-Incomplete-Platforms')?.split(',') ?? [];
    const incompletePlatforms = platformSchema.options.filter((platform) => incomplete.includes(platform));
    const hints = new Set(request.headers.get('X-Harness-Unconfirmed-Hardware')?.split(',') ?? []);
    const reports = devices.map(device => hints.has(device.id) && !device.hardwareHash && device.platform === 'android' && device.connection === 'connected' && hardwareHashSchema.safeParse(device.id).success
      ? { ...device, identityUnconfirmed: true } : device);
    const revision = request.headers.get('X-Harness-Inventory-Revision');
    const inventoryRevision = revision === null ? undefined : Number(revision);
    if (inventoryRevision !== undefined && (!Number.isSafeInteger(inventoryRevision) || inventoryRevision < 1)) {
      return json({ error: 'Invalid inventory revision' }, 400);
    }
    const nodeName = heartbeatNodeName(request);
    const build = macBuild(request);
    const wirelessCapable = request.headers.get('X-Harness-Wireless-Reconnect') === '1';
    const preparations = store.heartbeat(nodeId, reports, preparedRequests, nodeName, build, incompletePlatforms, inventoryRevision, wirelessCapable);
    if (deviceWatchers.size) {
      // Observation timestamps change on idle heartbeats even when the visible state is stable.
      const reported = [...reports].sort((a, b) => a.id.localeCompare(b.id)).map(({ screen, ...device }) => {
        const { observedAt, ...screenState } = screen ?? {};
        return { ...device, screen: screen && screenState };
      });
      const signature = JSON.stringify([nodeName, build, incompletePlatforms, reported, wirelessCapable]);
      if (signature !== deviceHeartbeatSignatures.get(nodeId) || preparedRequests.length) {
        deviceHeartbeatSignatures.set(nodeId, signature);
        notifyDeviceWatchers();
      }
    }
    const checking = devices.filter((device) => device.hardwareHash && device.connection === 'connected'
      && device.readiness === 'unverified' && device.verificationPhase === 'checking');
    const recheckDeviceId = checking.length === 1 && store.canRecheckDevice(nodeId, checking[0].id)
      ? checking[0].id : undefined;
    const recheckHardwareHashes = store.devicesNeedingRecheck(nodeId);
    return json({
      ok: true, supportsClaimReceipts: true, acknowledged: store.acknowledgedReviews(nodeId, heldRuns), preparations,
      ...(wirelessCapable ? { wirelessReconnect: store.wirelessPolicy(nodeId) } : {}),
      ...(recheckDeviceId ? { recheckDeviceId } : {}),
      ...(recheckHardwareHashes.length ? { recheckHardwareHashes } : {}),
    });
  }),
  post('/runner/device-screen', 'runner', screenUpdateSchema, ({ nodeId, hardwareHash, connectionId, screen }) => {
    const updated = getStore().updateDeviceScreen(nodeId, hardwareHash, connectionId, screen);
    if (updated) notifyDeviceWatchers();
    return json({ updated });
  }),
  post('/runner/claim', 'runner', claimRequestSchema, ({ nodeId, hardwareHashes, buildHardwareHashes, supportsBuildPhase, supportsHandoff, buildScope, supportsTestFlight, supportsClearData, supportsExternalCompletion, claimRequests, supportsPermissionChoice, supportsManualVerification }, _id, request) =>
    json({ assignment: getStore().claim(nodeId, hardwareHashes, buildHardwareHashes, supportsBuildPhase, supportsHandoff, buildScope, supportsTestFlight, supportsClearData, supportsExternalCompletion, claimRequests,
      supportsPermissionChoice && request.headers.get('X-Harness-Scoped-Permission') === '1' ? 'scoped' : supportsPermissionChoice, supportsManualVerification,
      request.headers.get('X-Harness-Long-Handoff') === '1', request.headers.get('X-Harness-Long-Cases') === '1', request.headers.get('X-Harness-Branches') === '1',
      request.headers.get('X-Harness-Live-Navigation') === '1',
      request.headers.get('X-Harness-Goal') === 'goal.v1' ? goalTarget() : undefined), serverTime: Date.now() })),
  post('/runner/accept-claim', 'runner', leaseSchema.extend({hardwareHash: hardwareHashSchema, connectionId: connectionIdSchema}),
    ({nodeId, runId, leaseToken, hardwareHash, connectionId}, _id, request) => {
      const grant = getStore().acceptClaim(nodeId, runId, hardwareHash, connectionId, leaseToken, request.headers.get('X-Harness-Scoped-Permission') === '1',
        request.headers.get('X-Harness-Long-Handoff') === '1', request.headers.get('X-Harness-Branches') === '1',
        request.headers.get('X-Harness-Live-Navigation') === '1');
      if (grant === 'device-unavailable') return json({error: 'Device route changed'}, 425);
      return grant ? json({...grant, serverTime: Date.now()}) : json({error: 'Offer no longer current'}, 409);
    }),
  post('/runner/handoff', 'runner', handoffRequestSchema, async ({ nodeId, runId, leaseToken, stepId, mode, challenge, previousRequestId, supportsRecheck, observation }, _, request) => {
    const store = getStore();
    const update = store.handoff(nodeId, runId, leaseToken, stepId, mode, challenge, previousRequestId, observation, request.headers.get('X-Harness-Handoff-Decisions') === '1');
    // The phone can reconnect or receive new operator evidence between the
    // model response and opening the request. Its recommendation then expires.
    if (!update && (challenge === 'pairing-button' || challenge === 'assertion-review') && mode === 'open' && store.activeJob(nodeId, runId, leaseToken)) {
      return json({ error: 'Review request no longer matches the current checkpoint and observation' }, 412);
    }
    if (!update) return json({ error: 'Handoff did not match the active run and step' }, 409);
    const { handoff } = update;
    if (update.created || (mode === 'observe' && handoff.state === 'completed')) {
      await rememberCaseEvent({ runId, stepId, eventId: handoff.requestId + '-' + mode,
        kind: update.created ? 'human-requested' : 'human-cleared' });
    }
    if (mode === 'observe' && handoff.state === 'completed' && !['skipped','attested'].includes(handoff.reply?.decision ?? '')) {
      const job = store.activeJob(nodeId, runId, leaseToken);
      const step = job?.steps.find((item) => item.id === stepId && item.action === 'handoff');
      if (job && step?.action === 'handoff' && !step.verifyAction) {
        try { getCaseMemory().rememberHandoff(job, step, handoff.requestId, getStore().batchForRun(job.runId)); }
        catch { console.warn('Could not persist verified handoff history'); }
      }
    }
    if (mode === 'open' && handoff.state === 'waiting' && handoff.reply?.decision !== 'blocked') {
      try {
        const recipient = store.feishuRecipientForRun(runId);
        const directConfig = feishuHandoffDirectConfigFromEnv();
        const direct = recipient && directConfig?.appId === recipient.appId ? directConfig : undefined;
        const auth = direct ? loginSettings() : undefined;
        const allowGroup = !auth && handoff.challenge !== 'assertion-review' && handoff.challenge !== 'manual-verification';
        const appConfig = allowGroup ? feishuHandoffAppConfigFromEnv() : undefined;
        const webhookConfig = allowGroup && !appConfig ? feishuHandoffConfigFromEnv() : undefined;
        const kind = (auth || appConfig || webhookConfig) && getCaseMemory().claimHandoffNotice(handoff);
        if (kind) {
          const deviceModel = store.observedDeviceModel(nodeId, handoff.deviceId);
          const payload = { ...handoff, deviceModel, reminder: kind === 'reminder' };
          const current = () => getCaseMemory().handoffNoticeCurrent(handoff);
          const notice = auth && direct && recipient
            ? currentBusinessRole(auth, feishuClient, recipient).then(() => {
              if (!current()) return false;
              const thread = store.handoffObservationContext(handoff.requestId);
              if (!thread?.active) return false;
              const { request: pending } = thread;
              const controls = feishuDirectHandoffCallbackConfigFromEnv()?.appId === recipient.appId ? pending : undefined;
              const details = { prompt: pending.monitoring ? thread.prompt : pending.prompt, completion: observationBrief(thread).completion,
                caseTitle: thread.caseTitle, stepNumber: thread.stepNumber, deviceName: thread.deviceName };
              const screenshot = handoff.challenge === 'assertion-review'
                && process.env.HARNESS_ALLOW_SCREENSHOTS === '1' && process.env.HARNESS_FEISHU_HANDOFF_IMAGES === '1'
                ? store.handoffReviewScreenshot(handoff.requestId) : undefined;
              return notifyFeishuAppHandoff(direct, payload, fetch, current, recipient.openId, { controls, screenshot, details });
            })
            : appConfig ? notifyFeishuAppHandoff(appConfig, payload, fetch, current)
              : webhookConfig && notifyFeishuHandoff(webhookConfig, payload);
          void notice?.then((sent) => { if (sent !== false && kind === 'initial') getCaseMemory().markNoticeSent(handoff.requestId); })
            .catch(() => console.warn('Feishu handoff notification could not be delivered; Admin remains available.'));
        }
      } catch { console.warn('Feishu handoff notification configuration is unavailable; Admin remains available.'); }
    }
    // Older Go clients strictly decode the original wire contract.
    const { reminderCount, lastReminderAt, guidance, recheckRevision, ...legacy } = handoff;
    return json({ handoff: supportsRecheck ? { ...legacy, recheckRevision } : legacy, serverTime: Date.now() });
  }, 2_048),
  post('/runner/reconnect', 'runner', reconnectRequestSchema, ({ nodeId, runId, leaseToken, hardwareHash }) => {
    const lease = getStore().reconnect(nodeId, runId, leaseToken, hardwareHash);
    return lease ? json({ ...lease, serverTime: Date.now() }) : json({ error: 'Lease cannot reconnect on this Runner' }, 409);
  }),
  post('/runner/resume-checkpoint', 'runner', resumeCheckpointSchema, (request) => {
    const lease = getStore().resumeCheckpoint(request);
    if (lease === 'settled') return json({ settled: true });
    if (lease === 'device-unavailable') return json({ error: 'Waiting for a fresh phone connection' }, 425);
    return lease ? json({ ...lease, serverTime: Date.now() }) : json({ error: 'Checkpoint cannot be resumed' }, 409);
  }),
  post('/runner/screen-restore', 'runner', screenRestoreRequestSchema, ({ nodeId, runId, hardwareHash, connectionId, releaseToken }) => {
    const store = getStore();
    if (releaseToken) return json({ ok: store.releaseScreenRestore(nodeId, runId, hardwareHash, releaseToken) });
    const token = store.grantScreenRestore(nodeId, runId, hardwareHash, connectionId);
    return token ? json({ token }) : json({ error: 'Device settings cannot be restored while another operation owns the device' }, 409);
  }),
  post('/runner/goal-exchange', 'runner', exchangeSchema, input => {
    const store = getStore();
    const job = store.goalLease(input.nodeId, input.runId, input.leaseToken, input.hardwareHash, input.connectionId);
    const reply = job && exchange(store.goals, input);
    if (reply) startGoal(store.goals, input.runId);
    return reply ? json(reply) : json({error:'Goal receipt does not match'},409);
  }, 6_000_000),
  post('/runner/goal-finish', 'runner', leaseSchema.extend({ review: z.boolean() }),
    ({nodeId, runId, leaseToken, review}) => getStore().finishGoal(nodeId, runId, leaseToken, review)
      ? json({accepted: true}) : json({error: 'Goal lease expired'}, 409)),
  post('/runner/renew', 'runner', leaseSchema, ({ nodeId, runId, leaseToken }) => {
    const lease = getStore().renew(nodeId, runId, leaseToken);
    return lease ? json({ ...lease, serverTime: Date.now() }) : json({ error: 'Lease expired or does not match' }, 409);
  }),
  post('/runner/begin-case', 'runner', leaseSchema, ({ nodeId, runId, leaseToken }) => {
    const lease = getStore().beginCase(nodeId, runId, leaseToken);
    return lease ? json({ ...lease, serverTime: Date.now() }) : json({ error: 'Lease cannot begin case execution' }, 409);
  }),
  post('/runner/apk', 'runner', leaseSchema, async ({ nodeId, runId, leaseToken }) => {
    const job = getStore().activeJob(nodeId, runId, leaseToken);
    if (!job?.apkId) return json({ error: 'APK request did not match an active task lease' }, 409);
    return await downloadTaskApk(apkDirectory(), job.apkId) ?? json({ error: 'Uploaded APK not found' }, 404);
  }, 1_024),
  post('/runner/events', 'runner', eventRequestSchema, async ({ nodeId, runId, leaseToken, event }) => {
    const store = getStore();
    if (!store.appendEvent(nodeId, runId, leaseToken, event)) return json({ error: 'Event did not match run' }, 409);
    if (event.kind === 'step' && event.stepId) {
      const saved = store.stepReceiptForMemory(runId, event.sequence);
      const step = saved?.job.steps.find(s => s.id === event.stepId);
      if (saved?.source === 'branch-not-taken' || step?.action === 'branch') return json({ok:true});
      if (saved?.source === 'operator-skipped' || (step?.action === 'handoff' && saved?.source === 'operator-confirmed')) return json({ok:true});
      if (saved && step && (step.action !== 'tap' || step.after)) {
        if (step.action === 'handoff' && step.verifyAction) {
          if (saved.source !== 'observed-transition') return json({ ok: true });
          try {
            const receipt = store.runHandoffs(runId).find(h => h.stepId === step.id && !h.challenge && h.state === 'completed');
            if (receipt) getCaseMemory().rememberHandoff(saved.job, step, receipt.requestId, store.batchForRun(runId), saved.source);
          } catch { console.warn('Could not persist verified handoff history'); }
        }
        await rememberCaseEvent({ runId, stepId: step.id, eventId: 'event-' + event.sequence, kind: 'step-verified' });
      }
    }
    return json({ ok: true });
  }),
  post('/runner/permission-vision', 'runner', permissionVisionRequestSchema, async (input, _, request) => {
    const store = getStore();
    const active = () => {
      const job = store.activeJob(input.nodeId, input.runId, input.leaseToken, input.deviceId);
      if (!job || job.buildCheckOnly || !store.isCurrentStep(job, input.stepId) ||
        store.runHandoffs(job.runId).some(task => task.stepId === input.stepId)) return;
      const step = job.steps.find(s => s.id === input.stepId);
      if (step?.action === 'tap' && step.permission) return { permission: step.permission, platform: job.platform };
    };
    const stale = () => json({ error: 'Permission observation did not match an active step lease' }, 409);
    const fresh = () => input.capturedAt >= Date.now() - 30_000 && input.capturedAt <= Date.now() + 5_000;
    const policy = active();
    if (!policy || !fresh()) return stale();
    const revision = store.runObservationVersion(input.runId);
    const png = Buffer.from(input.screenshot, 'base64');
    if (png.length < 33 || !png.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) ||
      png.toString('ascii', 12, 16) !== 'IHDR' || png.readUInt32BE(8) !== 13 ||
      [png.readUInt32BE(16), png.readUInt32BE(20)].some(size => size === 0 || size > 4096)) {
      return json({ error: 'Invalid permission screenshot' }, 400);
    }
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(12_000)]);
    try {
      const assessment = await assessPermissionScreen(input, policy.permission, policy.platform, signal);
      if (!fresh() || signal.aborted || !active() || store.runObservationVersion(input.runId) !== revision) return stale();
      return json({ assessment });
    } catch {
      return json({ error: 'Permission screenshot review unavailable' }, 503);
    }
  }, 6_000_000),
  post('/runner/handoff-vision', 'runner', handoffVisionRequestSchema, async (input, _, request) => {
    const { requestId, nodeId, runId, leaseToken, deviceId, stepId, capturedAt, recheckRevision } = input;
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(12_000)]);
    const store = getStore();
    const active = () => {
      const job = store.activeJob(nodeId, runId, leaseToken);
      if (!job || !store.isCurrentStep(job, stepId)) return;
      const thread = store.handoffObservationContext(requestId);
      if (!thread?.active || thread.request.reply?.decision === 'blocked' || thread.request.challenge || thread.step.action !== 'handoff' ||
        thread.request.deviceId !== deviceId || thread.request.runId !== runId || thread.step.id !== stepId) return;
      // Older Runners keep a one-shot reply; newer ones also support
      // repeated rechecks without closing the request.
      const recheck = 'recheckRevision' in thread.request ? thread.request.recheckRevision : 0;
      if ((recheck ?? 0) !== recheckRevision || capturedAt < thread.request.expiresAt - thread.step.waitMs) return;
      return { job, step: thread.step, fieldNotes: thread.observations.slice(-3).map(item => item.note), feedbackVersion: JSON.stringify([thread.observations.length, thread.request.reply?.decision ?? null, store.runObservationVersion(runId)]) };
    };
    const stale = () => json({ error: '人工待办或手机现场已变化，请重新观察。' }, 409);
    const wait = () => json({ assessment: { decision: 'wait', reason: handoffVisionGuidance.wait } });
    const fresh = () => capturedAt >= Date.now() - 30_000 && capturedAt <= Date.now() + 5_000;
    const current = active();
    if (!current || !fresh()) return stale();
    if (privateHandoffTask(current.step)) return wait();
    const png = Buffer.from(input.screenshot, 'base64');
    if (!png.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return json({ error: 'Invalid PNG' }, 400);
    if (!visionRecoveryEnabled()) return wait();
    const memory = getCaseMemory();
    const digest = createHash('sha256').update(png).digest('hex');
    const { job, step } = current;
    if (!memory.reserveHandoffFrame(requestId, recheckRevision, digest, capturedAt, job.recovery.maxAttempts)) return wait();
    const pages = safeHandoffPages(input.navigationLabels, job.recovery.navigationLabels);
    let assessment: Awaited<ReturnType<typeof assessHandoffScreen>>;
    try {
      assessment = await assessHandoffScreen(input, step, job.businessContext, pages, {
        signal, observationDigest:digest, operatorObservations: [...store.runInputs(runId, 5).map(row => row.note), ...current.fieldNotes],
        nearbySteps: store.nearbyStepEvidence(job, step.id),
        earlierSuggestions: memory.handoffSuggestions(requestId, job.recovery.navigationLabels ?? []), readNotes: async () => {
          const notes = await getCaseAgentMemory().context(runId, job.steps.map(s => s.id));
          if (!fresh() || active()?.feedbackVersion !== current.feedbackVersion) throw new StoreConflict('待办已变化。');
          return notes;
        },
      });
    } catch (error) {
      if (error instanceof StoreConflict) return stale();
      return json({ error: '等待中的截图辅助暂不可用。' }, 503);
    }
    if (signal.aborted || !fresh() || active()?.feedbackVersion !== current.feedbackVersion) return stale();
    const pageIndex = assessment.decision === 'navigate' ? job.recovery.navigationLabels?.indexOf(assessment.targetText) : undefined;
    const { cue, ...publicAssessment } = assessment;
    if (!memory.finishHandoffFrame(requestId, recheckRevision, digest, cue, pageIndex)) return wait();
    void rememberCaseEvent({ runId, stepId, eventId: requestId + '-' + digest, kind: 'visual-observed' });
    return json({ assessment: publicAssessment });
  }, 6_000_000),
  post('/runner/vision', 'runner', visualRequestSchema, async (input, _, request) => {
    const extendedReview = request.headers.get('X-Harness-Vision-Review-Window') === '1';
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(extendedReview ? visionRecoveryWindowMs : 12_000)]);
    const store = getStore();
    const activeJob = () => store.activeJob(input.nodeId, input.runId, input.leaseToken);
    const job = activeJob();
    const step = job?.steps.find(({ id }) => id === input.stepId);
    const stale = () => json({ error: 'Visual request did not match an active step lease' }, 409);
    const report = (reason: string) => json({ assessment: { decision: 'report', reason } });
    if (!job || !step || step.action === 'handoff' || store.hasCompletedStep(job.runId, step.id)) return stale();
    if ((input.round ?? 1) > job.recovery.maxAttempts) return report('本步骤已达到用例允许的恢复次数。');
    const allowLiveTabs = allowsLiveNavigation(job, step);
    if (job.recovery.discoverNavigation && isReadOnlyStep(step) && !store.isCurrentExecutionStep(job, step)) return stale();
    const observationVersion = store.runObservationVersion(job.runId);
    const batchId = store.batchForRun(job.runId);
    let context: ReturnType<HarnessCaseMemory['context']> | undefined;
    let reservationToken: string | undefined;
    let observationDigest: string | undefined;
    // The turn receipt is durable already. Updating optional notes must not
    // delay a verified reply, and a replay repairs a missed advisory write.
    const noteObservedRound = () => {
      if (input.round) void rememberCaseEvent({ runId: job.runId, stepId: step.id,
        eventId: JSON.stringify(['visual', step.id, input.round]), kind: 'visual-observed' });
    };
    try {
      const memory = getCaseMemory();
      if (input.round) {
        observationDigest = createHash('sha256').update(input.screenshot).update('\0')
          .update(JSON.stringify([input.kind, input.previousOutcome, input.alertText, input.buttons, input.navigationLabels])).digest('hex');
        const turn = memory.reserveVisualTurn(job, step.id, input.round, input.previousOutcome, batchId, input.kind, observationDigest,
          extendedReview ? visionRecoveryWindowMs + 7_000 : undefined);
        if (turn.state === 'decided') {
          noteObservedRound();
          const assessment = constrainVisualDecision(input, turn.suggestion, job.recovery.navigationLabels, pairingButtonRelevant(step, job.businessContext), allowLiveTabs);
          // Stored waits can also be stale choices discarded after new operator input.
          if (assessment.decision === 'wait') assessment.recheckIfUnchanged = true;
          return json({ assessment });
        }
        if (turn.state === 'in-flight') return json({ error: 'Vision round is already in progress' }, 425);
        if (turn.state === 'conflict') return json({ error: 'Visual observation changed or the round is out of sequence' }, 409);
        reservationToken = turn.token;
      }
      context = memory.context(job, step.id, store.recentRunEvents(job.runId), batchId);
    } catch {
      if (input.round) {
        if (reservationToken) getCaseMemory().releaseVisualReservation(job, step.id, input.round, reservationToken);
        return json({ error: 'Vision memory temporarily unavailable' }, 503);
      }
      console.warn('Case history is temporarily unavailable');
    }
    let assessment: Awaited<ReturnType<typeof assessDeviceScreen>>;
    try {
      assessment = await assessDeviceScreen(input, step, context, job.recovery.navigationLabels, job.businessContext, {
        signal, allowLiveTabs, extendedReview, observationDigest, nearbySteps: store.nearbyStepEvidence(job, step.id), operatorObservations: store.runInputs(job.runId, 5).map(row => row.note), readNotes: () => getCaseAgentMemory().context(job.runId, job.steps.map(s => s.id)),
      });
    } catch (error) {
      if (input.round && reservationToken) getCaseMemory().releaseVisualReservation(job, step.id, input.round, reservationToken);
      if (error instanceof VisionUnavailable) return json({ error: error.message }, 503);
      throw error;
    }
    if (!activeJob() || store.hasCompletedStep(job.runId, step.id)) return stale();
    if (store.runObservationVersion(job.runId) !== observationVersion) {
      assessment = { decision: 'wait', reason: '已收到新的现场信息，正在重新核对原步骤。', recheckIfUnchanged: true };
    }
    const review = assessment.disposition === 'assertion-review' ? {
      reason: assessment.reason,
      screenshot: input.retainScreenshot && process.env.HARNESS_ALLOW_SCREENSHOTS === '1' ? input.screenshot : undefined,
    } : undefined;
    if (input.round && reservationToken && !getCaseMemory().finishVisualTurn(job, step.id, input.round, assessment, reservationToken, review)) {
      return json({ error: 'Visual reservation expired' }, 409);
    }
    noteObservedRound();
    return json({ assessment });
  }, 6_000_000),
  post('/runner/result', 'runner', resultRequestSchema, async ({ nodeId, runId, leaseToken, result }) => {
    if (process.env.HARNESS_ALLOW_SCREENSHOTS !== '1') {
      delete result.screenshot;
      delete result.screenshotScope;
    }
    if (!getStore().complete(nodeId, runId, leaseToken, result)) return json({ error: 'Result did not match run' }, 409);
    const accepted = getStore().getRun(runId)?.result;
    if (accepted) await rememberCaseEvent({ runId, stepId: accepted.stepId || 'case', eventId: 'result', kind: `run-${accepted.verdict}` });
    const batchId = getStore().batchForRun(runId);
    if (batchId) refreshBatchReport(batchId);
    return json({ ok: true });
  }, 6_000_000),
];
