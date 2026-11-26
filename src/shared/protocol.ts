import { z } from 'zod';

export const apiPrefix = '/api/harness/v1';
export const protocolVersion = 1;
export const idSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
export const platformSchema = z.enum(['android', 'ios']);
export const appIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{1,199}$/);
const messageSchema = z.string().min(1).max(2000);
const timeoutSchema = z.number().int().min(250).max(30_000);
export const locatorSchema = z.strictObject({
  using: z.enum(['id', 'accessibility id', 'xpath', 'class name', '-android uiautomator', '-ios predicate string', '-ios class chain']),
  value: z.string().trim().min(1).max(1000),
});

const step = { id: idSchema, target: locatorSchema, timeoutMs: timeoutSchema.default(5_000) };
export const jobStepSchema = z.discriminatedUnion('action', [
  z.strictObject({ ...step, action: z.literal('wait') }),
  z.strictObject({ ...step, action: z.literal('assertVisible') }),
  z.strictObject({ ...step, action: z.literal('assertText'), expectedText: messageSchema }),
  z.strictObject({ ...step, action: z.literal('tap'), after: locatorSchema.optional(), repeatSafe: z.boolean().default(false) }),
]);

export const recoveryPolicySchema = z.strictObject({
  maxAttempts: z.number().int().min(0).max(3).default(1),
  reactivate: z.boolean().default(true),
  bannerWaitMs: z.number().int().min(0).max(5_000).default(1_000),
  alerts: z.array(z.strictObject({
    stepId: idSchema,
    textIncludes: z.string().trim().min(3).max(400),
    buttonLabel: z.string().trim().min(1).max(120),
  })).max(20).default([]),
});

export const jobSchema = z.strictObject({
  runId: idSchema,
  platform: platformSchema,
  deviceId: idSchema.optional(),
  appId: appIdSchema,
  caseId: idSchema,
  caseVersion: idSchema,
  policyVersion: idSchema,
  steps: z.array(jobStepSchema).min(1).max(50),
  recovery: recoveryPolicySchema,
}).superRefine((job, context) => {
  const stepIds = new Set(job.steps.map(({ id }) => id));
  if (stepIds.size !== job.steps.length) {
    context.addIssue({ code: 'custom', path: ['steps'], message: 'Each step must have a unique ID' });
  }
  for (const [index, alert] of job.recovery.alerts.entries()) {
    if (!stepIds.has(alert.stepId)) {
      context.addIssue({ code: 'custom', path: ['recovery', 'alerts', index, 'stepId'], message: 'Unknown step ID' });
    }
  }
});

export const batchCaseSchema = z.strictObject({
  caseId: idSchema,
  title: z.string().trim().min(1).max(160).optional(),
  sourceText: z.string().max(8_000).optional(),
  caseVersion: idSchema.default('1'),
  policyVersion: idSchema.default('1'),
  steps: z.array(jobStepSchema).max(50).default([]),
  recovery: recoveryPolicySchema.prefault({}),
  beforeRunIssue: messageSchema.optional(),
}).superRefine((entry, context) => {
  if (entry.beforeRunIssue ? entry.steps.length > 0 : entry.steps.length === 0) {
    context.addIssue({ code: 'custom', path: ['steps'], message: 'Provide executable steps or a beforeRunIssue, but not both' });
  }
  const stepIds = new Set(entry.steps.map(({ id }) => id));
  if (stepIds.size !== entry.steps.length || entry.recovery.alerts.some(({ stepId }) => !stepIds.has(stepId))) {
    context.addIssue({ code: 'custom', path: ['steps'], message: 'Step IDs must be unique and contain every recovery rule target' });
  }
});
export const batchSchema = z.strictObject({
  batchId: idSchema,
  deviceId: idSchema,
  title: z.string().trim().min(1).max(160),
  platform: platformSchema,
  appId: appIdSchema,
  cases: z.array(batchCaseSchema).min(1).max(60),
}).superRefine(({ cases }, context) => {
  if (new Set(cases.map(({ caseId }) => caseId)).size !== cases.length) {
    context.addIssue({ code: 'custom', path: ['cases'], message: 'Each case must have a unique ID' });
  }
});
export const normalizeBatchSchema = z.strictObject({
  sourceText: z.string().trim().min(1).max(30_000),
  platform: platformSchema,
  appId: appIdSchema,
  screenMap: z.string().trim().max(12_000).optional(),
});

export const deviceReportSchema = z.strictObject({
  id: idSchema,
  platform: platformSchema,
  model: z.string().min(1).max(150),
  osVersion: z.string().min(1).max(50).optional(),
  connection: z.enum(['connected', 'unauthorized', 'offline']),
  readiness: z.enum(['unverified', 'ready', 'blocked']),
  detail: z.string().max(500).optional(),
});
export const jobEventSchema = z.strictObject({
  sequence: z.number().int().min(1),
  stepId: idSchema.optional(),
  kind: z.enum(['started', 'step', 'recovery', 'warning']),
  message: messageSchema,
});
export const jobResultSchema = z.strictObject({
  verdict: z.enum(['passed', 'failed', 'blocked', 'needs-review']),
  message: messageSchema,
  stepId: idSchema.optional(),
  screenshot: z.string().max(5_500_000).regex(/^[A-Za-z0-9+/]+={0,2}$/).optional(),
});
const runner = { nodeId: idSchema, protocolVersion: z.literal(protocolVersion) };
const lease = { ...runner, runId: idSchema, leaseToken: z.uuid() };
export const claimRequestSchema = z.strictObject(runner);
export const preparationRequestSchema = z.strictObject({ deviceId: idSchema, requestId: z.uuid() });
export const heartbeatSchema = z.strictObject({ ...runner, devices: z.array(deviceReportSchema).max(32),
  heldRuns: z.array(idSchema).max(32).default([]),
  preparedRequests: z.array(preparationRequestSchema).max(32).default([]),
});
export const leaseSchema = z.strictObject(lease);
export const eventRequestSchema = z.strictObject({ ...lease, event: jobEventSchema });
export const resultRequestSchema = z.strictObject({ ...lease, result: jobResultSchema });
export const visualRequestSchema = z.strictObject({
  ...lease, stepId: idSchema, kind: z.enum(['unexpected-alert', 'missing-target']),
  screenshot: jobResultSchema.shape.screenshot.unwrap(),
  alertText: z.string().max(1200).optional(), buttons: z.array(z.string().max(150)).max(20).optional(),
});
export const visualAssessmentSchema = z.object({
  decision: z.enum(['wait', 'dismiss', 'report']),
  reason: z.string().trim().min(1).max(400), buttonLabel: z.string().max(150).optional(),
});
export const assignmentSchema = z.strictObject({
  job: jobSchema,
  deviceId: idSchema,
  leaseToken: z.uuid(),
  leaseExpiresAt: z.number().int().positive(),
});

export type Platform = z.infer<typeof platformSchema>;
export type Locator = z.infer<typeof locatorSchema>;
export type JobStep = z.infer<typeof jobStepSchema>;
export type RecoveryPolicy = z.infer<typeof recoveryPolicySchema>;
export type Job = z.infer<typeof jobSchema>;
export type DeviceReport = z.infer<typeof deviceReportSchema>;
export type JobEvent = z.infer<typeof jobEventSchema>;
export type JobResult = z.infer<typeof jobResultSchema>;
export type Assignment = z.infer<typeof assignmentSchema>;
export type PreparationRequest = z.infer<typeof preparationRequestSchema>;
export type VisualAssessment = z.infer<typeof visualAssessmentSchema>;
export type Batch = z.infer<typeof batchSchema>;
export type BatchCase = z.infer<typeof batchCaseSchema>;
