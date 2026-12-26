import { z } from 'zod';

export const defaultAppIds = { android: 'com.hangzhouchuda.huahuoai', ios: 'com.keyouxiang.huahuoai' } as const;
export const apiPrefix = '/api/harness/v1';
export const protocolVersion = 1;
export const defaultHeartbeatMs = 45_000;
export const maxCaseSteps = 500;
export const maxCaseSourceChars = 30_000;
export const idSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
export const hardwareHashSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const apkIdSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const androidBuildChoice = z.union([z.literal('latest'), apkIdSchema]);
export const connectionIdSchema = z.string().min(1).max(192).regex(/^\S[^\p{Cc}\p{Zl}\p{Zp}]*$/u);
export const platformSchema = z.enum(['android', 'ios']);
export const appIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{1,199}$/);
const messageSchema = z.string().min(1).max(2000);
const timeoutSchema = z.number().int().min(250).max(30_000);
const buildNumber = z.string().trim().regex(/^[0-9A-Za-z][0-9A-Za-z._+~-]{0,79}$/);
const installTimeoutMs = z.number().int().min(10_000).max(600_000).optional();
const httpsInstallUrl = z.string().trim().max(4_096).refine((value) => {
  if (/[\s\\]/u.test(value)) return false;
  const url = URL.parse(value);
  return url?.protocol === 'https:' && !url.username && !url.password && !url.hash;
}, '请填写 HTTPS 安装链接。');
export const versionConfigSchema = z.discriminatedUnion('installMode', [
  z.strictObject({
    installMode: z.literal('android_oss'),
    ossUrl: httpsInstallUrl,
    fileHash: apkIdSchema,
    expectedVersion: buildNumber,
    delivery: z.enum(['runner', 'phone']).default('phone'),
    installTimeoutMs,
    clearData: z.boolean().optional(),
  }),
  z.strictObject({
    installMode: z.literal('ios_testflight'),
    testflightUrl: httpsInstallUrl.refine((value) => /^https:\/\/testflight\.apple\.com\/join\/[A-Za-z0-9]+\/?$/i.test(value),
      '请填写 Apple TestFlight 邀请链接。'),
    expectedVersion: buildNumber,
    expectedBuild: buildNumber,
    installTimeoutMs,
  }),
]).superRefine((config, context) => {
  if (config.installMode === 'android_oss' && config.delivery === 'phone' && config.clearData) {
    context.addIssue({ code: 'custom', path: ['clearData'], message: '手机确认安装时由用户管理应用数据。' });
  }
});

function checkVersionConfig(input: { platform: Platform; apkId?: string; versionConfig?: VersionConfig }, context: z.RefinementCtx) {
  if (input.apkId && input.platform !== 'android') {
    context.addIssue({ code: 'custom', path: ['apkId'], message: 'APK 仅用于 Android。' });
  }
  if (!input.versionConfig) return;
  if (input.apkId || versionPlatform(input.versionConfig) !== input.platform) {
    context.addIssue({ code: 'custom', path: ['versionConfig'], message: '测试版本与所选平台不匹配，或已选择上传的 APK。' });
  }
}

export function versionPlatform(config: VersionConfig): Platform {
  return config.installMode === 'android_oss' ? 'android' : 'ios';
}
export const locatorSchema = z.strictObject({
  using: z.enum(['id', 'accessibility id', 'xpath', 'class name', '-android uiautomator', '-ios predicate string', '-ios class chain']),
  value: z.string().trim().min(1).max(1000),
});

const step = { id: idSchema, target: locatorSchema, timeoutMs: timeoutSchema.default(5_000) };
const handoffPromptSchema = z.string().trim().min(1).max(600);
export const casePermissionSchema = z.strictObject({
  afterProvesChoice: z.literal(true).optional(),
  kind: z.enum(['camera', 'microphone', 'location', 'photos']),
  choice: z.enum(['allow', 'deny', 'allowOnce', 'whileUsing']),
  requirePrompt: z.boolean().optional(),
  accuracy: z.enum(['approximate', 'precise']).optional(),
}).refine(p => !p.accuracy || (p.kind === 'location' && p.choice !== 'deny'), {
  path: ['accuracy'], message: '仅授予位置权限时可指定精确或大致位置。',
});
export type CasePermission = z.infer<typeof casePermissionSchema>;
export const casePickerSchema = z.strictObject({
  kind: z.enum(['file', 'photo']),
  label: z.string().trim().min(1).max(180).regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u).optional(),
  description: z.string().trim().min(1).max(240).regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u).optional(),
});
export type CasePicker = z.infer<typeof casePickerSchema>;
export const handoffWaitMs = 30 * 60_000;
export const maxHandoffWaitMs = 2 * 60 * 60_000;
const humanWaitDuration = z.number().int().min(250).max(maxHandoffWaitMs);

// Fill omitted step limits before the standalone step schema applies its legacy
// default. An explicitly approved step limit always wins, including 30 minutes.
function inheritHumanWait(input: unknown) {
  if (!input || typeof input !== 'object' || !('humanWaitMs' in input) || typeof input.humanWaitMs !== 'number'
    || !('steps' in input) || !Array.isArray(input.steps)) return input;
  return { ...input, steps: input.steps.map(step => step?.action === 'handoff' && step.waitMs === undefined
    ? { ...step, waitMs: input.humanWaitMs } : step) };
}

export const jobStepSchema = z.discriminatedUnion('action', [
  z.strictObject({ ...step, action: z.literal('branch'), alternative: locatorSchema,
    firstSteps: z.number().int().positive().max(maxCaseSteps), secondSteps: z.number().int().positive().max(maxCaseSteps) }),
  z.strictObject({ ...step, action: z.literal('wait') }),
  z.strictObject({ ...step, action: z.literal('assertVisible') }),
  z.strictObject({ ...step, action: z.literal('assertText'), expectedText: messageSchema }),
  z.strictObject({ ...step, action: z.literal('typeText'), expectedText: z.string().min(1).max(1000), after: locatorSchema }),
  z.strictObject({ ...step, action: z.literal('tap'), after: locatorSchema.optional(), repeatSafe: z.boolean().default(false),
    purpose: z.literal('navigation').optional(),
    manualVerification: z.string().trim().min(1).max(240).optional(),
    permission: casePermissionSchema.optional(), picker: casePickerSchema.optional(),
    externalCompletion: z.strictObject({ mode: z.literal('state-only'), surface: locatorSchema }).optional() })
    .refine(step => !(step.permission || step.picker) || Boolean(step.after && !step.repeatSafe && !step.externalCompletion && !step.purpose && !(step.permission && step.picker)),
      { message: '系统弹窗步骤需要单一的处理方式和操作后的核验条件，且不可重复点击。' })
    .refine(step => !step.manualVerification || Boolean(step.after && !step.repeatSafe && !step.permission && !step.picker && !step.externalCompletion),
      { message: '人工核对需要点击后的具体条件，且不可与重复点击、系统授权或其他完成方式合用。', path: ['manualVerification'] })
    .refine(step => !step.purpose || (step.after && !step.externalCompletion && !step.repeatSafe),
      { message: '仅打开页面需要指定打开后的核验条件，且不可重复点击或代认人工完成。', path: ['purpose'] }),
  z.strictObject({
    ...step, action: z.literal('handoff'), prompt: handoffPromptSchema, verifyAction: z.literal(true).optional(), expectedText: messageSchema.optional(),
    completionDescription: handoffPromptSchema.optional(),
    waitMs: humanWaitDuration.default(handoffWaitMs),
  }),
]);

export type BranchPath = 'first' | 'second';

export function branchArm(steps: JobStep[], index: number) {
  for (let i = index - 1; i >= 0; i--) {
    const fork = steps[i];
    if (fork.action !== 'branch') continue;
    const offset = index - i;
    if (offset <= fork.firstSteps + fork.secondSteps) {
      return { fork, path: offset <= fork.firstSteps ? 'first' as const : 'second' as const };
    }
    break;
  }
}

function branchIssue(steps: JobStep[]) {
  let join = 0;
  for (const [i, s] of steps.entries()) {
    if (s.action !== 'branch') continue;
    if (i < join) return '当前支持依次分支。请将嵌套分支拆成独立用例。';
    if (s.target.using === s.alternative.using && s.target.value === s.alternative.value) return '两条路径需要不同的页面标志。';
    join = i + 1 + s.firstSteps + s.secondSteps;
    if (join >= steps.length) return '分支需要两条完整路径，以及汇合后的公共步骤。';
    for (const boundary of [i + 1, i + 1 + s.firstSteps, join]) {
      const next = steps[boundary];
      if (next.action === 'tap' && next.externalCompletion || next.action === 'handoff' && next.verifyAction && next.expectedText) {
        return '请将人工操作和它依赖的前后核验写在同一条路径内。';
      }
    }
  }
}

// A later page can establish state, but never who took an action or whether
// an irreversible business transaction occurred. Resolve Android ID aliases
// before comparing independent markers.
export function stateOnlyIssue(steps: JobStep[], platform?: Platform, appId?: string, purpose = ''): string | undefined {
  const invalidBranch = branchIssue(steps);
  if (invalidBranch) return invalidBranch;
  const nativeId = (loc?: Locator) => {
    if (loc?.using !== 'id') return;
    const match = /^(?:([A-Za-z0-9_.-]+):id\/)?([A-Za-z][A-Za-z0-9_.-]{0,127})$/.exec(loc.value);
    if (!match || match[1] && (platform === 'ios' || appId && match[1] !== appId)) return;
    return match[2];
  };
  const unsafeAction = /(?:pay(?:ment)?|purchase|checkout|transfer|withdraw|delete|erase|remove|publish|sms|otp|pass(?:word|code)|auth(?:orize)?|consent|grant|charge|subscribe|subscription|bank|member|order|send|submit|sign.?up|log.?in)/i;
  for (let i = 0; i < steps.length; i++) {
    const first = steps[i];
    if (first.action !== 'tap' || !first.externalCompletion) continue;
    if (/(?:必须|务必|要求|只能|仅可|需要).{0,20}(?:亲自|本人操作|实际点击|亲手|由.{1,10}点)|(?:测试|验证|考察|核对).{0,12}(?:点击本身|点击动作|点击顺序)|(?:付款|支付|转账|下单|删除|注销|授权|发送短信|发验证码|购买会员|开通会员|payment|purchase|transfer funds)|(?:must|only).{0,30}(?:personally|perform the tap|tap (?:it )?itself)|(?:verify|test).{0,15}(?:payment|purchase|tap order|click itself)/iu.test(purpose)) {
      return '用例指定了执行人、操作过程或交易结果，须按原定动作验证。';
    }
    const handoff = steps[i - 1];
    if (!handoff || handoff.action !== 'handoff') return '只验结果的步骤必须紧跟在人工步骤之后。';
    const proof = nativeId(handoff.target);
    if (!proof) return '人工完成标志需要使用本应用明确的控件 ID。';
    const outputs = new Set<string>();
    const inputs = new Set<string>([proof]);
    let surface: string | undefined;
    let j = i;
    for (; j < steps.length; j++) {
      const step = steps[j];
      if (step.action !== 'tap' || !step.externalCompletion) break;
      const page = nativeId(step.externalCompletion.surface), target = nativeId(step.target), result = nativeId(step.after);
      if (!page || !target || !result || unsafeAction.test(target) || j - i >= 3) return '每次人工操作后最多支持三项普通状态核对。页面、操作和结果须使用本应用明确的独立 ID。';
      if (surface && surface !== page || outputs.has(result) || inputs.has(target)) return '同一组核对须在同一页面进行，并为每项结果提供独立的完成标志。';
      surface = page;
      inputs.add(target);
      outputs.add(result);
    }
    if (surface === undefined || inputs.has(surface) || [...outputs].some(result => result === surface || inputs.has(result))) {
      return '页面、人工完成标志、点击目标与各个结果标志必须相互独立。';
    }
    i = j - 1;
  }
}

// These built-in routes are available to legacy cases as well.
export const visualNavigationLabels = ['去登录', '手机号登录', '验证码登录', '返回'] as const;
const liveNavigationTabs = new Set([
  '首页', '我的', '发现', '设置', '概览', '分类', '帮助',
  'Home', 'Profile', 'Explore', 'Discover', 'Settings', 'Overview', 'Categories', 'Help',
]);
export function isLiveTabKey(label: string): boolean {
  return /^tab:[a-f0-9]{24}$/.test(label);
}
export function isLiveNavigationTab(label: string): boolean {
  return liveNavigationTabs.has(label) || isLiveTabKey(label);
}
export function isReadOnlyStep(step: JobStep): boolean {
  return step.action === 'wait' || step.action === 'assertVisible' || step.action === 'assertText';
}
export function allowsLiveNavigation(job: Pick<Job, 'steps' | 'recovery'>, step: JobStep): boolean {
  const recovery = job.recovery;
  return recovery?.discoverNavigation === true && isReadOnlyStep(step) &&
    (recovery.navigationStepIds?.includes(step.id) ?? (job.steps[0]?.id === step.id));
}
const protectedAction = /同意|允许|编辑|修改|新建|创建|重置|启用|禁用|开启|关闭|删除|绑定|切换|清除|取消|授权|验证|发送|提交|支付|购买|付款|清空|移除|退出|登出|注销|注册|登录|确认|保存|上传|下载|发布|录制|暂停|停止|拨打|密码|验证码|edit|change|create|reset|enable|disable|start|stop|clear|cancel|accept|allow|authorize|verify|send|submit|pay|buy|purchase|delete|erase|remove|logout|sign.?out|register|login|confirm|save|upload|download|publish|password|转账|汇款|重新登录|sign.?in|log.?in|log.?out|transfer/i;
export function isSafeLiveTabCaption(label: string): boolean {
  return [...label].length <= 32 && label.trim() === label && /^[\p{L}\p{M}\p{N} &()（）/·_-]+$/u.test(label)
    && /\p{L}/u.test(label) && !/\p{N}{4,}/u.test(label) && !protectedAction.test(label);
}
const pageName = /^(?:[\p{Script=Han}]{0,14}(?:列表|详情|中心|页面|设置|首页|帮助|记录|历史|分类|概览)|(?:[A-Za-z]+ ){0,3}(?:list|details|center|page|settings|home|help|history|overview))$/iu;

export function isRecoveryNavigationLabel(label: string): boolean {
  return visualNavigationLabels.some((name) => name === label) ||
    (label.length <= 32 && !protectedAction.test(label) && pageName.test(label));
}
export function allowedVisualNavigation(labels: readonly string[] | undefined): string[] {
  return [...new Set([...visualNavigationLabels, ...(labels ?? []).filter(isRecoveryNavigationLabel)])];
}
export function visualCloseLabel(label: string): boolean {
  return /^(?:关闭|取消|稍后|稍后再说|以后再说|Close|Cancel|Not now|Dismiss)$/i.test(label);
}
const navigationLabel = z.string().min(1).max(32).refine(isRecoveryNavigationLabel, '请仅填写页面入口名称。');
const observedNavigationLabel = z.string().min(1).max(32).refine(label => isRecoveryNavigationLabel(label) || isLiveNavigationTab(label));
const uniqueLabels = (limit: number, item = navigationLabel) => z.array(item).max(limit)
  .refine((labels) => new Set(labels).size === labels.length, '页面入口名称重复。');
const visualRound = z.number().int().min(1).max(3);
export const recoveryPolicySchema = z.strictObject({
  maxAttempts: z.number().int().min(0).max(3).default(3),
  discoverNavigation: z.literal(true).optional(),
  navigationStepIds: z.array(idSchema).min(1).max(maxCaseSteps)
    .refine(ids => new Set(ids).size === ids.length, '现场选路步骤不能重复。').optional(),
  navigationLabels: uniqueLabels(8).optional(),
  reactivate: z.boolean().default(true),
  bannerWaitMs: z.number().int().min(0).max(5_000).default(1_000),
  alerts: z.array(z.strictObject({
    stepId: idSchema,
    textIncludes: z.string().trim().min(3).max(400),
    buttonLabel: z.string().trim().min(1).max(120),
  })).max(20).default([]),
}).refine(policy => !policy.navigationStepIds || policy.discoverNavigation === true,
  { path: ['navigationStepIds'], message: '指定现场选路步骤须先启用现场选路。' });

function checkNavigationStepIds(steps: JobStep[], recovery: RecoveryPolicy, context: z.RefinementCtx) {
  if (!recovery.navigationStepIds) return;
  const readSteps = new Set(steps.filter(isReadOnlyStep).map(step => step.id));
  recovery.navigationStepIds.forEach((id, index) => {
    if (!readSteps.has(id)) context.addIssue({ code: 'custom', path: ['recovery', 'navigationStepIds', index],
      message: '现场选路目的地须引用本用例中的只读检查步骤。' });
  });
}

export type IosCheckMode = 'current' | 'usb' | 'wifi';
export function iosConnectionCheckMode(runId: string, caseId: string): IosCheckMode | undefined {
  if (!/^ios-wda-check-[a-f0-9]{32}$/.test(runId)) return;
  return /^ios-wda-check-(usb|wifi|current)$/.exec(caseId)?.[1] as IosCheckMode | undefined;
}

// Frozen with the operator-approved case. These are product expectations, never permission to act.
export const businessContextSchema = z.strictObject({
  goal: z.string().trim().min(1).max(600),
  passCondition: z.string().trim().min(1).max(600),
  rules: z.array(z.strictObject({
    source: z.string().trim().min(1).max(300),
    text: z.string().trim().min(1).max(600),
  })).max(6),
});
export type BusinessContext = z.infer<typeof businessContextSchema>;

const documentMarker = z.string().trim().min(1).max(120).regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u);
export const publicDocumentScreenshotSchema = z.strictObject({ startText: documentMarker, endText: documentMarker })
  .refine(markers => markers.startText !== markers.endText, { message: '公开文档的首尾标志须不同。' });

export const jobSchema = z.preprocess(inheritHumanWait, z.strictObject({
  runId: idSchema,
  platform: platformSchema,
  deviceId: hardwareHashSchema.optional(),
  appId: appIdSchema,
  apkId: apkIdSchema.optional(),
  versionConfig: versionConfigSchema.optional(),
  buildCheckOnly: z.literal(true).optional(),
  caseId: idSchema,
  caseVersion: idSchema,
  policyVersion: idSchema,
  humanWaitMs: humanWaitDuration.optional(),
  businessContext: businessContextSchema.optional(),
  publicDocumentScreenshot: publicDocumentScreenshotSchema.optional(),
  steps: z.array(jobStepSchema).min(1).max(maxCaseSteps),
  recovery: recoveryPolicySchema,
}).superRefine((job, context) => {
  checkVersionConfig(job, context);
  checkNavigationStepIds(job.steps, job.recovery, context);
  const issue = stateOnlyIssue(job.steps, job.platform, job.appId, [job.businessContext?.goal, job.businessContext?.passCondition].join(' '));
  if (issue) context.addIssue({ code: 'custom', path: ['steps'], message: issue });
  if (job.buildCheckOnly && !job.versionConfig && !job.apkId) {
    context.addIssue({ code: 'custom', path: ['buildCheckOnly'], message: '仅核对构建需要指定版本。' });
  }
  const stepIds = new Set(job.steps.map(({ id }) => id));
  if (stepIds.size !== job.steps.length) {
    context.addIssue({ code: 'custom', path: ['steps'], message: 'Each step must have a unique ID' });
  }
  for (const [index, alert] of job.recovery.alerts.entries()) {
    if (!stepIds.has(alert.stepId)) {
      context.addIssue({ code: 'custom', path: ['recovery', 'alerts', index, 'stepId'], message: 'Unknown step ID' });
    }
  }
}));

export const batchCaseSchema = z.preprocess(inheritHumanWait, z.strictObject({
  caseId: idSchema,
  title: z.string().trim().min(1).max(160).optional(),
  sourceText: z.string().max(maxCaseSourceChars).optional(),
  caseVersion: idSchema.default('1'),
  policyVersion: idSchema.default('1'),
  humanWaitMs: humanWaitDuration.optional(),
  businessContext: businessContextSchema.optional(),
  publicDocumentScreenshot: publicDocumentScreenshotSchema.optional(),
  steps: z.array(jobStepSchema).max(maxCaseSteps).default([]),
  recovery: recoveryPolicySchema.prefault({}),
  beforeRunIssue: messageSchema.optional(),
}).superRefine((entry, context) => {
  checkNavigationStepIds(entry.steps, entry.recovery, context);
  const issue = stateOnlyIssue(entry.steps, undefined, undefined, [entry.title, entry.sourceText, entry.businessContext?.goal, entry.businessContext?.passCondition].join(' '));
  if (issue) context.addIssue({ code: 'custom', path: ['steps'], message: issue });
  if (entry.beforeRunIssue ? entry.steps.length > 0 : entry.steps.length === 0) {
    context.addIssue({ code: 'custom', path: ['steps'], message: 'Provide executable steps or a beforeRunIssue, but not both' });
  }
  const stepIds = new Set(entry.steps.map(({ id }) => id));
  if (stepIds.size !== entry.steps.length || entry.recovery.alerts.some(({ stepId }) => !stepIds.has(stepId))) {
    context.addIssue({ code: 'custom', path: ['steps'], message: 'Step IDs must be unique and contain every recovery rule target' });
  }
}));
export const batchSchema = z.strictObject({
  batchId: idSchema,
  deviceId: hardwareHashSchema,
  title: z.string().trim().min(1).max(160),
  platform: platformSchema,
  appId: appIdSchema,
  apkId: apkIdSchema.optional(),
  versionConfig: versionConfigSchema.optional(),
  androidBuild: androidBuildChoice.optional(),
  cases: z.array(batchCaseSchema).min(1).max(60),
}).superRefine((batch, context) => {
  checkVersionConfig(batch, context);
  if (batch.androidBuild && (batch.platform !== 'android' || batch.versionConfig ||
      (batch.apkId && batch.androidBuild !== 'latest' && batch.androidBuild !== batch.apkId))) {
    context.addIssue({ code: 'custom', path: ['androidBuild'], message: '请选择同一 Android 应用的一种版本来源。' });
  }
  const { cases } = batch;
  cases.forEach((entry, index) => {
    const issue = stateOnlyIssue(entry.steps, batch.platform, batch.appId);
    if (issue) context.addIssue({ code: 'custom', path: ['cases', index, 'steps'], message: issue });
  });
  if (new Set(cases.map(({ caseId }) => caseId)).size !== cases.length) {
    context.addIssue({ code: 'custom', path: ['cases'], message: 'Each case must have a unique ID' });
  }
});
export const normalizeBatchSchema = z.strictObject({
  sourceText: z.string().trim().min(1).max(maxCaseSourceChars),
  platform: platformSchema,
  appId: appIdSchema,
  screenMap: z.string().trim().max(12_000).optional(),
});

export const deviceScreenSchema = z.strictObject({
  unlockedSinceBoot: z.boolean().optional(),
  passcodeRequired: z.boolean().optional(),
  display: z.enum(['on', 'off', 'unknown']),
  lock: z.enum(['locked', 'unlocked', 'unknown']),
  keepAwake: z.enum(['active', 'inactive', 'unsupported', 'unavailable']),
  observedAt: z.number().int().nonnegative().max(8_640_000_000_000_000),
});

export const deviceReportSchema = z.strictObject({
  id: idSchema,
  platform: platformSchema,
  model: z.string().min(1).max(150),
  name: z.string().trim().min(1).max(128).nullable().optional(),
  nodeName: z.string().trim().min(1).max(128).regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u).optional(),
  osVersion: z.string().min(1).max(50).optional(),
  hardwareHash: hardwareHashSchema.optional(),
  connectionId: connectionIdSchema,
  connection: z.enum(['connected', 'unauthorized', 'offline']),
  debugTransport: z.enum(['usb', 'wireless']).optional(),
  readiness: z.enum(['unverified', 'ready', 'blocked']),
  verificationPhase: z.literal('checking').optional(),
  supportsBuildInstall: z.literal(true).optional(),
  screen: deviceScreenSchema.optional(),
  detail: z.string().max(500).optional(),
}).superRefine((report, context) => {
  if (!report.hardwareHash) return;
  if (report.id !== report.hardwareHash) {
    context.addIssue({ code: 'custom', path: ['hardwareHash'], message: 'A verified device must report its hash as its ID and include its transport' });
  }
});
export const diagnosticComponentSchema = z.enum(['wda', 'uiautomator2', 'adb', 'runner']);
export const diagnosticCodeSchema = z.enum([
  'xctest-exit-74', 'session-lost', 'helper-occupied', 'command-failed', 'device-disconnected',
  'session-open-failed', 'session-prepare-failed', 'ui-unavailable', 'session-close-failed',
]);
const diagnosticCodes: Record<z.infer<typeof diagnosticComponentSchema>, ReadonlySet<z.infer<typeof diagnosticCodeSchema>>> = {
  wda: new Set(['xctest-exit-74']),
  uiautomator2: new Set(['session-lost', 'helper-occupied']),
  adb: new Set(['command-failed']),
  runner: new Set(['device-disconnected', 'session-lost', 'session-open-failed', 'session-prepare-failed', 'ui-unavailable', 'session-close-failed']),
};
const diagnosticSignal = z.enum([
  'runner-started', 'testmanager-connected', 'proxy-listening', 'proxy-handled', 'channel-refused', 'ide-disconnected', 'exit-74',
  'coredevice-wifi-after-exit', 'coredevice-wired-after-exit', 'coredevice-tunnel-down-after-exit',
  'mac-vpn-active-after-exit', 'mac-vpn-inactive-after-exit', 'host-transport-error',
]);
const diagnosticMomentSignal = z.enum([...diagnosticSignal.options, 'mac-network-change', 'device-route-unknown', 'device-usb', 'device-wifi', 'device-offline', 'device-tunnel-changed', 'xctest-launch', 'xctest-launch-usb', 'xctest-launch-wifi']);
export const runnerDiagnosticSchema = z.strictObject({
  component: diagnosticComponentSchema,
  code: diagnosticCodeSchema,
  stage: z.enum(['open', 'reopen', 'prepare', 'execute', 'close', 'resume']),
  observedAt: z.number().int().nonnegative().max(8_640_000_000_000_000),
  evidenceId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,79}$/).optional(),
  signals: z.array(diagnosticSignal).max(diagnosticSignal.options.length)
    .refine(signals => new Set(signals).size === signals.length).optional(),
  timeline: z.array(z.strictObject({ at: z.number().int().nonnegative().max(8_640_000_000_000_000), signal: diagnosticMomentSignal })).max(32).optional(),
  nativeErrors: z.array(z.string().regex(/^(?:NSPOSIXErrorDomain|NSURLErrorDomain|NSMachErrorDomain|DVTDeviceErrorDomain|com\.apple\.dt\.CoreDeviceError|FBSOpenApplicationErrorDomain|XCTHTestOperationCoordinatorErrorDomain):-?\d{1,7}$/)).max(4).optional(),
}).refine(diagnostic => diagnosticCodes[diagnostic.component].has(diagnostic.code), { path: ['code'], message: 'Unknown diagnostic for component' })
  .refine(diagnostic => diagnostic.component === 'wda' || (!diagnostic.nativeErrors && !diagnostic.signals && !diagnostic.timeline), { message: 'XCTest signals and error domains require WDA' });
export type RunnerDiagnostic = z.infer<typeof runnerDiagnosticSchema>;

const installPromptSchema = z.enum(['android-download', 'android-confirmation', 'testflight']);
export const jobEventSchema = z.strictObject({
  sequence: z.number().int().min(1),
  stepId: idSchema.optional(),
  kind: z.enum(['started', 'step', 'recovery', 'warning', 'preparation']),
  installPrompt: installPromptSchema.optional(),
  message: messageSchema,
  diagnostic: runnerDiagnosticSchema.optional(),
  transport: z.enum(['wired', 'wifi']).optional(),
  appProcess: z.enum(['same', 'restarted', 'crashed', 'unknown']).optional(),
  completionSource: z.enum(['observed-state', 'observed-transition', 'operator-confirmed', 'operator-skipped', 'branch-not-taken']).optional(),
  branchPath: z.enum(['first', 'second']).optional(),
  handoffRead: z.strictObject({ requestId: z.uuid(), phase: z.enum(['recovering', 'waiting']),
    at: z.number().int().nonnegative().max(8_640_000_000_000_000) }).optional(),
  recoveryReceipt: z.strictObject({ round: visualRound, outcome: z.literal('verified') }).optional(),
}).refine(event => !event.transport || (event.kind === 'step' && event.stepId === 'read-window'),
  { path: ['transport'], message: 'A verified route belongs to the window-read receipt' })
  .refine(event => !event.installPrompt || (event.kind === 'preparation' && !event.stepId),
    { path: ['installPrompt'], message: 'Install confirmation belongs to build preparation.' })
  .refine(event => !event.handoffRead || (event.kind === 'recovery' && !!event.stepId),
    { path: ['handoffRead'], message: 'Read recovery must belong to a handoff step.' })
  .refine(event => !event.branchPath || (event.kind === 'step' && !!event.stepId && !event.completionSource && !event.recoveryReceipt),
    { path: ['branchPath'], message: '分支选择须记录在判断步骤的回执中。' })
  .refine(event => !event.completionSource || (event.kind === 'step' && !!event.stepId && !event.recoveryReceipt),
    { path: ['completionSource'], message: 'State-only evidence belongs to its own completed step.' })
  .refine(event => !event.diagnostic || event.kind === 'warning', { path: ['diagnostic'], message: 'Diagnostics belong to warning events' })
  .refine((event) => !event.recoveryReceipt || (event.kind === 'step' && event.stepId !== undefined),
  { path: ['recoveryReceipt'], message: 'Only a completed step can verify a recovery turn.' })
  .refine(event => !event.appProcess || (event.stepId !== undefined && (event.kind === 'recovery' || event.kind === 'warning')),
    { path: ['appProcess'], message: 'Process observations must belong to a recovery or warning for an active step.' });
export const jobResultSchema = z.strictObject({
  verdict: z.enum(['passed', 'failed', 'blocked', 'inconclusive', 'needs-review']),
  message: messageSchema,
  stepId: idSchema.optional(),
  screenshot: z.string().max(5_500_000).regex(/^[A-Za-z0-9+/]+={0,2}$/).optional(),
  screenshotScope: z.enum(['document', 'viewport']).optional(),
  preparationIssue: z.enum(['install-confirmation-timeout', 'install-cancelled']).optional(),
}).refine(({ verdict, preparationIssue }) => preparationIssue === undefined || verdict === 'blocked', {
  path: ['preparationIssue'],
  message: '安装问题只能记录在阻塞的结果中。',
});
const runner = { nodeId: idSchema, protocolVersion: z.literal(protocolVersion) };
export const screenUpdateSchema = z.strictObject({
  ...runner, hardwareHash: hardwareHashSchema, connectionId: connectionIdSchema,
  screen: deviceScreenSchema,
});
const lease = { ...runner, runId: idSchema, leaseToken: z.uuid() };
export const claimRequestSchema = z.strictObject({
  ...runner,
  hardwareHashes: z.array(hardwareHashSchema).max(32).refine((hashes) => new Set(hashes).size === hashes.length),
  buildHardwareHashes: z.array(hardwareHashSchema).max(32).refine((hashes) => new Set(hashes).size === hashes.length).default([]),
  supportsBuildPhase: z.literal(true).optional(),
  supportsTestFlight: z.literal(true).optional(),
  supportsClearData: z.literal(true).optional(),
  supportsHandoff: z.literal(true).optional(),
  supportsExternalCompletion: z.literal(true).optional(),
  supportsPermissionChoice: z.literal(true).optional(),
  supportsManualVerification: z.literal(true).optional(),
  claimRequests: z.record(hardwareHashSchema, z.uuid()).optional(),
  buildScope: z.enum(['installed', 'uploaded-apk', 'android-oss-runner', 'android-oss', 'android-oss-phone']).optional(),
}).refine(({ buildScope, supportsBuildPhase }) =>
  !buildScope?.startsWith('android-oss') || supportsBuildPhase === true, {
  path: ['supportsBuildPhase'],
}).refine(({ claimRequests, hardwareHashes, buildHardwareHashes }) => {
  if (!claimRequests) return true;
  const devices = new Set([...hardwareHashes, ...buildHardwareHashes]);
  return Object.keys(claimRequests).length === devices.size && [...devices].every(id => claimRequests[id]);
}, { path: ['claimRequests'] });
export const preparationRequestSchema = z.strictObject({ deviceId: hardwareHashSchema, requestId: z.uuid() });
export const heartbeatSchema = z.strictObject({ ...runner, devices: z.array(deviceReportSchema).max(32),
  heldRuns: z.array(idSchema).max(32).default([]),
  preparedRequests: z.array(preparationRequestSchema).max(32).default([]),
});
export const leaseSchema = z.strictObject(lease);
const humanChallengeSchema = z.enum(['permission', 'picker', 'biometric', 'membership', 'unexpected-prompt', 'manual-verification', 'pairing-button', 'assertion-review']);
export type HumanChallenge = z.infer<typeof humanChallengeSchema>;
const handoffObservationSchema = z.strictObject({ requestId: z.uuid(), observedAt: z.number().int().positive() });
export const handoffRequestSchema = z.strictObject({
  ...lease, stepId: idSchema, mode: z.enum(['open', 'observe', 'expire']),
  challenge: humanChallengeSchema.optional(), previousRequestId: z.uuid().optional(), supportsRecheck: z.literal(true).optional(),
  observation: handoffObservationSchema.optional(),
}).refine(request => !request.observation || request.mode === 'observe', { message: 'A completion receipt requires observe mode.' });
export const handoffReplySchema = z.strictObject({
  decision: z.enum(['recheck', 'blocked', 'confirmed', 'attested', 'skipped', 'stopped']), note: z.string().trim().min(1).max(400).optional(),
});
const handoffReplySourceSchema = z.enum(['admin', 'feishu']);
export const handoffStateSchema = z.strictObject({
  requestId: z.uuid(),
  runId: idSchema,
  caseId: idSchema,
  stepId: idSchema,
  deviceId: hardwareHashSchema,
  prompt: handoffPromptSchema,
  challenge: humanChallengeSchema.optional(),
  state: z.enum(['waiting', 'completed', 'expired', 'blocked']),
  expiresAt: z.number().int().positive(),
  recheckRevision: z.number().int().nonnegative().optional(), reminderCount: z.number().int().nonnegative().optional(),
  operatorControls: z.literal(true).optional(), hasReviewScreenshot: z.literal(true).optional(), monitoring: z.boolean().optional(), lastReminderAt: z.number().int().nonnegative().optional(), guidance: z.string().max(600).optional(),
  reply: handoffReplySchema.extend({ source: handoffReplySourceSchema }).optional(),
});
export const reconnectRequestSchema = z.strictObject({ ...lease, hardwareHash: hardwareHashSchema });
export const resumeCheckpointSchema = reconnectRequestSchema.extend({
  checkpoint: z.number().int().min(0).max(maxCaseSteps - 1), stepId: idSchema, resumeId: z.uuidv4(),
  settlementOnly: z.literal(true).optional(), verifyAfterTap: z.literal(true).optional(), handoffObservation: handoffObservationSchema.optional(),
});
export const screenRestoreRequestSchema = z.strictObject({
  ...runner, runId: idSchema, hardwareHash: hardwareHashSchema, connectionId: connectionIdSchema,
  releaseToken: z.uuid().optional(),
});
export const eventRequestSchema = z.strictObject({ ...lease, event: jobEventSchema });
export const resultRequestSchema = z.strictObject({ ...lease, result: jobResultSchema });
// This route accepts a screenshot only after the Runner attests that it checked
// the foreground app, lock state, and the current accessibility tree locally.
export const handoffVisionRequestSchema = z.strictObject({
  ...lease, requestId: z.uuid(), stepId: idSchema, deviceId: hardwareHashSchema, recheckRevision: z.number().int().nonnegative().default(0),
  capturedAt: z.number().int().positive(), screenScope: z.literal('target-app-safe'),
  screenshot: jobResultSchema.shape.screenshot.unwrap(), navigationLabels: uniqueLabels(8).optional(),
});
export type HandoffVisionRequest = z.infer<typeof handoffVisionRequestSchema>;

// Only these public instructions may be echoed in a report or a device row.
export const handoffVisionGuidance = {
  wait: '正在等手机显示这一步的完成标志。',
  'check-page': '请对照这一步的完成条件，确认手机上打开的是用例要求的页面。',
  'check-device': '请核对实物编号和手机列表中的设备标识，确认是本次分配的设备。',
  'describe-screen': '请在当前待办中描述手机上的页面或提示，好让测试继续核对。',
  navigate: '正在尝试回到用例指定的页面，随后会重新核对原来的完成条件。',
} as const;

export const visualRequestSchema = z.strictObject({
  ...lease, stepId: idSchema, kind: z.enum(['unexpected-alert', 'missing-target']),
  screenshot: jobResultSchema.shape.screenshot.unwrap(),
  retainScreenshot: z.literal(true).optional(),
  alertText: z.string().max(1200).optional(), buttons: z.array(z.string().max(150)).max(20).optional(),
  round: visualRound.optional(), resume: z.literal(true).optional(),
  previousOutcome: z.enum(['target-still-missing', 'alert-still-present', 'screen-changed', 'action-unavailable']).optional(),
  navigationLabels: uniqueLabels(20, observedNavigationLabel)
    .refine(labels => labels.filter(isLiveTabKey).length <= 8 && labels.filter(label => !isLiveTabKey(label)).length <= 12).optional(),
}).superRefine((r, context) => {
  if (((r.round ?? 1) > 1) !== (r.previousOutcome !== undefined)) {
    context.addIssue({ code: 'custom', path: ['previousOutcome'], message: 'The next round requires the previous observation.' });
  }
  if (r.resume && !r.round) context.addIssue({ code: 'custom', path: ['resume'], message: 'Only a reserved round can resume.' });
  if (r.navigationLabels && (!r.round || r.kind !== 'missing-target')) {
    context.addIssue({ code: 'custom', path: ['navigationLabels'], message: 'Navigation requires a missing-target recovery round.' });
  }
});
export const visualAssessmentSchema = z.object({
  decision: z.enum(['wait', 'dismiss', 'navigate', 'report']),
  disposition: z.enum(['pairing-button', 'needs-review', 'assertion-review']).optional(),
  reason: z.string().trim().min(1).max(400), buttonLabel: z.string().max(150).optional(), targetText: observedNavigationLabel.optional(),
  recheckIfUnchanged: z.literal(true).optional(),
});
export const goalJobSchema = z.strictObject({
  runId: z.uuid(), deviceId: hardwareHashSchema, platform: platformSchema, appId: appIdSchema,
  goal: z.strictObject({ capability: z.literal('goal.v1'), tag: z.string().regex(/^QA[a-f0-9]{8}$/), deadline: z.number().int().positive() }),
});
export type GoalJob = z.infer<typeof goalJobSchema>;
export const assignmentSchema = z.strictObject({
  job: jobSchema,
  deviceId: hardwareHashSchema,
  hardwareHash: hardwareHashSchema,
  connectionId: connectionIdSchema,
  leaseToken: z.uuid(),
  leaseExpiresAt: z.number().int().positive(),
  buildPhaseManaged: z.literal(true).optional(),
  claimRequestId: z.uuid().optional(),
}).superRefine((assignment, context) => {
  if (assignment.hardwareHash !== assignment.deviceId) {
    context.addIssue({ code: 'custom', path: ['hardwareHash'], message: 'A verified assignment must include the same device hash and a transport' });
  }
});

export const goalAssignmentSchema = z.strictObject({
  job: goalJobSchema, deviceId: hardwareHashSchema, hardwareHash: hardwareHashSchema,
  connectionId: connectionIdSchema, leaseToken: z.uuid(), leaseExpiresAt: z.number().int().positive(), claimRequestId: z.uuid(),
}).refine(a => a.deviceId === a.hardwareHash && a.deviceId === a.job.deviceId);

export type Platform = z.infer<typeof platformSchema>;
export type VersionConfig = z.infer<typeof versionConfigSchema>;
export type Locator = z.infer<typeof locatorSchema>;
export type JobStep = z.infer<typeof jobStepSchema>;
export type RecoveryPolicy = z.infer<typeof recoveryPolicySchema>;
export type Job = z.infer<typeof jobSchema>;
export type DeviceScreen = z.infer<typeof deviceScreenSchema>;
export type DeviceReport = z.infer<typeof deviceReportSchema>;
export type JobEvent = z.infer<typeof jobEventSchema>;
export type JobResult = z.infer<typeof jobResultSchema>;
export type HandoffMode = z.infer<typeof handoffRequestSchema>['mode'];
export type HandoffReply = z.infer<typeof handoffReplySchema>;
export type HandoffReplySource = z.infer<typeof handoffReplySourceSchema>;
export type HandoffState = z.infer<typeof handoffStateSchema>;
export type Assignment = z.infer<typeof assignmentSchema>;
export type RunnerBuildScope = NonNullable<z.infer<typeof claimRequestSchema>['buildScope']>;
export type PreparationRequest = z.infer<typeof preparationRequestSchema>;
export type CheckpointRequest = Omit<z.infer<typeof resumeCheckpointSchema>, 'protocolVersion'>;
export type VisualAssessment = z.infer<typeof visualAssessmentSchema>;
export type Batch = z.infer<typeof batchSchema>;
export type BatchCase = z.infer<typeof batchCaseSchema>;
