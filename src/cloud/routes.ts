import { createHash, timingSafeEqual } from 'node:crypto';
import { accessSync, constants, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { registerApiRoute, type ApiRoute } from '@mastra/core/server';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import {
  apiPrefix, batchSchema, claimRequestSchema, eventRequestSchema, heartbeatSchema, idSchema,
  leaseSchema, normalizeBatchSchema, resultRequestSchema, visualRequestSchema,
} from '../shared/protocol.js';
import { adminHtml } from './admin.js';
import { chatRequestSchema, HarnessChat } from './chat.js';
import { normalizeCases } from './normalize.js';
import { renderBatchReport, writeBatchReport } from './report.js';
import { HarnessStore, StoreConflict } from './store.js';
import { assessDeviceScreen } from './vision.js';

let store: HarnessStore | undefined;
function statePath(config: string | undefined, fallback: string) {
  const projectRoot = process.env.HARNESS_PROJECT_ROOT
    || (process.env.npm_package_json ? dirname(process.env.npm_package_json) : undefined);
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

function matchesToken(request: Request, token: string | undefined) {
  const header = request.headers.get('authorization');
  if (!header?.startsWith('Bearer ') || !token || token.length < 32) return false;
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(header.slice(7)), digest(token));
}

class RequestError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

async function readJson(request: Request, limit: number): Promise<unknown> {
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
    return JSON.parse(Buffer.concat(chunks, length).toString('utf8')) as unknown;
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError(400, 'Invalid JSON body');
  } finally {
    reader.releaseLock();
  }
}

function json(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
}

function errorResponse(error: unknown) {
  if (error instanceof RequestError) return json({ error: error.message }, error.status);
  if (error instanceof StoreConflict) return json({ error: error.message }, 409);
  console.error('Harness request failed', error instanceof Error ? error.name : typeof error);
  return json({ error: 'Harness request failed' }, 500);
}

type Role = 'operator' | 'runner';
function authorized(request: Request, role: Role) {
  const { HARNESS_OPERATOR_TOKEN, HARNESS_RUNNER_TOKEN } = process.env;
  if (HARNESS_OPERATOR_TOKEN === HARNESS_RUNNER_TOKEN) return false;
  return matchesToken(request, role === 'operator' ? HARNESS_OPERATOR_TOKEN : HARNESS_RUNNER_TOKEN);
}

function post<T extends z.ZodType>(
  path: string, role: Role, schema: T,
  handle: (input: z.output<T>, id: string) => Response | Promise<Response>, limit = 768_000,
): ApiRoute {
  return registerApiRoute(`${apiPrefix}${path}`, {
    method: 'POST',
    requiresAuth: false,
    async handler(c) {
      const request = c.req.raw;
      if (!authorized(request, role)) return json({ error: 'Unauthorized' }, 401);
      try {
        const parsed = schema.safeParse(await readJson(request, limit));
        if (!parsed.success) {
          return json({ error: 'Invalid request', issues: parsed.error.issues.slice(0, 8).map(({ path, message }) => ({ path, message })) }, 400);
        }
        if (role === 'runner' && (parsed.data as { nodeId?: string }).nodeId !== (process.env.HARNESS_NODE_ID || 'huahuo-mac')) {
          return json({ error: 'Unknown node' }, 403);
        }
        return await handle(parsed.data, c.req.param('id') ?? '');
      } catch (error) {
        return errorResponse(error);
      }
    },
  });
}

function get(path: string, handle: (id: string) => Response): ApiRoute {
  return registerApiRoute(`${apiPrefix}${path}`, {
    method: 'GET',
    requiresAuth: false,
    handler(c) {
      if (!authorized(c.req.raw, 'operator')) return json({ error: 'Unauthorized' }, 401);
      try { return handle(c.req.param('id') ?? ''); }
      catch (error) { return errorResponse(error); }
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
}).then(prepareBatch).commit();

let chat: HarnessChat | undefined;
function getChat() {
  return chat ??= new HarnessChat(statePath(process.env.HARNESS_CHAT_DB_PATH, '.harness/chat.sqlite'), getStore(), async (batch) => {
    const run = await batchWorkflow.createRun();
    const result = await run.start({ inputData: batch });
    if (result.status !== 'success') throw new Error('Could not prepare batch');
    getStore().enqueueBatch(result.result);
    refreshBatchReport(batch.batchId);
  });
}

function refreshBatchReport(batchId: string) {
  const batch = getStore().getBatch(batchId, { includeRecoveryEvents: true });
  if (batch) writeBatchReport(batch, statePath(process.env.HARNESS_REPORT_DIR, '.harness/reports'));
  return batch;
}

export const harnessRoutes = [
  registerApiRoute('/healthz', {
    method: 'GET', requiresAuth: false,
    handler() {
      const { HARNESS_OPERATOR_TOKEN: operator, HARNESS_RUNNER_TOKEN: runner } = process.env;
      if (!operator || operator.length < 32 || !runner || runner.length < 32 || operator === runner) {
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
  registerApiRoute('/admin', {
    method: 'GET', requiresAuth: false,
    handler: () => new Response(adminHtml, { headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    } }),
  }),
  get('/devices', () => json({ devices: getStore().listDevices() })),
  get('/chat/:id', (id) => z.uuid().safeParse(id).success
    ? json({ conversation: getChat().read(id) }) : json({ error: 'Invalid conversation ID' }, 400)),
  post('/chat/messages', 'operator', chatRequestSchema, (input) => json({ conversation: getChat().accept(input) }, 202), 11_500_000),
  post('/devices/:id/prepare', 'operator', z.strictObject({}), (_, deviceId) => {
    if (!idSchema.safeParse(deviceId).success) return json({ error: 'Invalid device ID' }, 400);
    const preparation = getStore().requestDevicePreparation(process.env.HARNESS_NODE_ID || 'huahuo-mac', deviceId);
    return preparation ? json({ preparation }, 202) : json({ error: 'Device not found' }, 404);
  }, 1_024),
  get('/runs', () => json({ runs: getStore().listRuns() })),
  get('/runs/:id', (runId) => {
    if (!idSchema.safeParse(runId).success) return json({ error: 'Invalid run ID' }, 400);
    const run = getStore().getRun(runId);
    return run ? json({ run }) : json({ error: 'Run not found' }, 404);
  }),
  get('/batches', () => json({ batches: getStore().listBatches() })),
  get('/batches/:id', (batchId) => {
    if (!idSchema.safeParse(batchId).success) return json({ error: 'Invalid batch ID' }, 400);
    const batch = getStore().getBatch(batchId);
    return batch ? json({ batch }) : json({ error: 'Batch not found' }, 404);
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
  post('/batches', 'operator', batchSchema, async (input) => {
    const run = await batchWorkflow.createRun();
    const result = await run.start({ inputData: input });
    if (result.status !== 'success') return json({ error: 'Could not prepare batch' }, 422);
    getStore().enqueueBatch(result.result);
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
  post('/runner/heartbeat', 'runner', heartbeatSchema, ({ nodeId, devices, heldRuns, preparedRequests }) => {
    const preparations = getStore().heartbeat(nodeId, devices, preparedRequests);
    return json({ ok: true, acknowledged: getStore().acknowledgedReviews(nodeId, heldRuns), preparations });
  }),
  post('/runner/claim', 'runner', claimRequestSchema, ({ nodeId }) =>
    json({ assignment: getStore().claim(nodeId), serverTime: Date.now() })),
  post('/runner/renew', 'runner', leaseSchema, ({ nodeId, runId, leaseToken }) => {
    const lease = getStore().renew(nodeId, runId, leaseToken);
    return lease ? json({ ...lease, serverTime: Date.now() }) : json({ error: 'Lease expired or does not match' }, 409);
  }),
  post('/runner/events', 'runner', eventRequestSchema, ({ nodeId, runId, leaseToken, event }) =>
    getStore().appendEvent(nodeId, runId, leaseToken, event) ? json({ ok: true }) : json({ error: 'Event did not match run' }, 409)),
  post('/runner/vision', 'runner', visualRequestSchema, async (input) => {
    const job = getStore().activeJob(input.nodeId, input.runId, input.leaseToken);
    const step = job?.steps.find(({ id }) => id === input.stepId);
    if (!step) return json({ error: 'Visual request did not match an active step lease' }, 409);
    return json({ assessment: await assessDeviceScreen(input, step) });
  }, 6_000_000),
  post('/runner/result', 'runner', resultRequestSchema, ({ nodeId, runId, leaseToken, result }) => {
    if (process.env.HARNESS_ALLOW_SCREENSHOTS !== '1') delete result.screenshot;
    if (!getStore().complete(nodeId, runId, leaseToken, result)) return json({ error: 'Result did not match run' }, 409);
    const batchId = getStore().batchForRun(runId);
    if (batchId) refreshBatchReport(batchId);
    return json({ ok: true });
  }, 6_000_000),
];
