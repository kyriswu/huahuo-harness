import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import {
  androidBuildChoice, apkIdSchema, appIdSchema, batchSchema, defaultAppIds, hardwareHashSchema, maxCaseSourceChars, versionConfigSchema, versionPlatform,
  type Batch, type JobEvent, type Platform,
} from '../shared/protocol.js';
import { isChatCaseDocument, maxChatCaseDocumentChars, readChatCaseDocument, renderChatCaseDocument, type ChatCaseScope } from './chat-case-document.js';
import { readChatFiles, type ChatFile } from './chat-files.js';
import { readChatLinks, redactChatLinks } from './chat-links.js';
import { ChatMaterialLimitError, pastedCaseDocument, splitChatMaterials } from './chat-materials.js';
import { chatHistoryTurns, isCaseAuthoring, isCaseRevision, loginResultQuestion, planChatMaterials } from './chat-planner.js';
import { chatUtilityRequest, readChatMaterial } from './chat-utility.js';
import { StoreConflict, type HarnessStore } from './store.js';
import { goalMessage, goalTarget, goalPlatform, executionIntent } from './goal/runtime.js';
import { goalEnabled, goalEvidence, isGoal, runGoal } from './goal-test.js';
import type { FeishuNotificationRecipient } from './feishu-login.js';

const MiB = 1024 * 1024;
const attachmentSchema = z.strictObject({
  name: z.string().trim().min(1).max(180),
  mimeType: z.string().max(100),
  content: z.string().min(4).max(4 * MiB).regex(/^[A-Za-z0-9+/]+={0,2}$/),
});
export const chatRequestSchema = z.strictObject({
  conversationId: z.uuid(), messageId: z.uuid(), text: z.string().trim().max(maxChatCaseDocumentChars + 2_000),
  deviceId: hardwareHashSchema.optional(), attachments: z.array(attachmentSchema).max(4),
  runDocumentFrom: z.uuid().optional(),
  apkId: apkIdSchema.optional(),
  androidBuild: androidBuildChoice.optional(),
  versionConfig: versionConfigSchema.optional(),
}).superRefine((message, context) => {
  if ([message.apkId, message.versionConfig, message.androidBuild].filter(Boolean).length > 1) {
    context.addIssue({ code: 'custom', path: ['versionConfig'], message: '请只选择一种测试版本来源。' });
  }
  if (message.runDocumentFrom && (message.text || message.attachments.length)) {
    context.addIssue({ code: 'custom', message: '请单独确认这份用例草稿。' });
  }
  if (!message.runDocumentFrom && !message.text && !message.attachments.length) {
    context.addIssue({ code: 'custom', message: '请输入测试需求或上传文件。' });
  }
  if (message.attachments.reduce((size, { content }) => size + Buffer.byteLength(content, 'base64'), 0) > 8 * MiB) {
    context.addIssue({ code: 'custom', path: ['attachments'], message: '附件总大小不能超过 8 MB。' });
  }
});
type Input = z.infer<typeof chatRequestSchema>;
type DraftOptions = Pick<Input, 'deviceId' | 'apkId' | 'versionConfig' | 'androidBuild'>;
type StoredFile = { name: string; status: 'read' | 'warning'; message?: string };
type StoredStatus = 'planning' | 'queued' | 'completed' | 'needs-input' | 'failed';
type MessageRow = {
  id: string; conversation_id: string; text: string; files_json: string; created_at: number;
  input_hash: string; status: StoredStatus; reply: string; feishu_recipient: string | null;
};

const useRecentDocument = /^(?:(?:请|帮我|直接|现在)\s*)?(?:执行|运行|跑(?:一遍|一下)?)\s*(?:刚才|上面|上一条|这份|刚生成)(?:的)?(?:测试)?(?:用例|文档|清单)?[。！!\s]*$/;
const holdMaterials = /^(?:请|帮我)?\s*(?:先收(?:下|集)|先保存|先看|先读|补充.*(?:素材|资料)|再给.*(?:素材|资料)).{0,160}$/;
const noDispatch = /(?:不要|不用|无需|暂不|不必|先不|请勿|禁止|仅预览|只预览)\s*(?:执行|运行|派发|下发|跑)/;
const coverageRequest = /完整(?:的)?(?:范围|测试|回归|方案|用例|覆盖)|全量|全覆盖|完整覆盖|系统性回归|全面测试|深度测试|端到端|全链路|全流程/;
const focusedRequest = /(?:只|仅|单独|先)\s*(?:看|检查|验证|测(?:试)?)|本轮.{0,8}(?:只|仅)/;
const confirmsLatest = /^(?:我)?确认(?:执行|下发|测试)[。！!\s]*$/;
const asksReason = /^(?:为什么(?:呢|会这样|失败了?)?|什么原因|怎么回事)[？?。!！]*$/u;
const confirmButtonText = '确认执行测试用例';

function draftIssueQuestion(issue?: string) {
  if (issue && /请(?:仅|只|先)?补充登录成功标志|^缺少登录成功后[^。]{0,35}(?:文字|控件 ID|标题|标志)|^请用引号写出登录完成后才出现的页面文字/u.test(issue)) {
    return loginResultQuestion;
  }
  return issue || '请告诉我在手机上看到什么，就算这条用例通过。';
}

function pendingCaseReply(entry: Batch['cases'][number]) {
  return '「' + entry.title + '」\n' + draftIssueQuestion(entry.beforeRunIssue);
}

function availableDevices(store: HarnessStore, options: DraftOptions) {
  return store.listDevices(options.deviceId).filter(device => {
    if (options.versionConfig) return device.canInstallBuild;
    if (options.androidBuild && !device.canInstallHostedApk) return false;
    return device.status === 'ready' || (device.status === 'busy' && device.readiness === 'ready');
  });
}

export function configuredApp(platform: Platform) {
  return appIdSchema.parse((platform === 'ios' ? process.env.HARNESS_IOS_APP_ID : process.env.HARNESS_ANDROID_APP_ID)
    || defaultAppIds[platform]);
}

function buildPlatform(options: DraftOptions) {
  return options.versionConfig ? versionPlatform(options.versionConfig) : options.apkId || options.androidBuild ? 'android' : undefined;
}

function batchId(row: Pick<MessageRow, 'id' | 'conversation_id'>) {
  return 'chat-' + createHash('sha256').update(`${row.conversation_id}/${row.id}`).digest('hex').slice(0, 32);
}

function eventText(event: JobEvent) {
  const translated: Record<string, string> = {
    'Started executing the case.': '开始执行用例。',
    'Step completed.': '步骤已完成。',
    'Handling the expected alert for this step.': '正在处理预期的系统弹窗。',
    'Bringing the target app back to the foreground.': '已尝试把花火切回前台，正在核对页面。',
    'The expected result was observed after an interrupted tap.': '中断后已确认该操作生效。',
    'Checking the target again before retrying a repeat-safe tap.': '正在重新定位后重试可安全重复的操作。',
  };
  return translated[event.message] || event.message;
}

function resultText(message: string | undefined) {
  if (message === 'All steps completed.') return '所有步骤已执行。';
  return message;
}

function errorReason(error: unknown) {
  const status = (error as { statusCode?: number; status?: number } | undefined)?.statusCode
    ?? (error as { status?: number } | undefined)?.status;
  if (status === 401 || status === 403) return 'OpenAI 拒绝了本次调用。请检查项目的模型权限。';
  if (status === 429) return 'OpenAI 暂时限制本次调用。请稍后重试。';
  if (error instanceof StoreConflict) return error.message.startsWith('版本库') ? error.message : '所选设备或派单状态已变化。请重新选择设备后发送。';
  return '这次未能整理出可执行用例。请检查附件内容或补充关键步骤后再试。';
}

export class HarnessChat {
  private readonly db: DatabaseSync;
  private readonly planning = new Set<string>();
  private readonly dispatching = new Set<string>();

  constructor(path: string, private readonly harness: HarnessStore, private readonly dispatch: (batch: Batch, recipient?: FeishuNotificationRecipient) => Promise<void>,
    private readonly documentKey = process.env.HARNESS_OPERATOR_TOKEN || randomBytes(32).toString('hex')) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path, { timeout: 5000 });
    this.db.exec(`CREATE TABLE IF NOT EXISTS harness_chat_messages (
      conversation_id TEXT NOT NULL, id TEXT NOT NULL, text TEXT NOT NULL, files_json TEXT NOT NULL,
      created_at INTEGER NOT NULL, input_hash TEXT NOT NULL, status TEXT NOT NULL, reply TEXT NOT NULL, feishu_recipient TEXT,
      PRIMARY KEY (conversation_id, id)
    );
    CREATE TABLE IF NOT EXISTS harness_chat_materials (
      conversation_id TEXT NOT NULL, message_id TEXT NOT NULL, contents TEXT NOT NULL,
      PRIMARY KEY (conversation_id, message_id)
    );
    CREATE TABLE IF NOT EXISTS harness_chat_drafts (
      conversation_id TEXT NOT NULL, message_id TEXT NOT NULL, options TEXT NOT NULL,
      PRIMARY KEY (conversation_id, message_id)
    );
    CREATE TABLE IF NOT EXISTS harness_chat_confirmations (
      conversation_id TEXT NOT NULL, message_id TEXT NOT NULL, draft_id TEXT NOT NULL,
      PRIMARY KEY (conversation_id, message_id)
    )`);
    if (!this.db.prepare('PRAGMA table_info(harness_chat_messages)').all().some(({ name }) => name === 'feishu_recipient')) {
      this.db.exec('ALTER TABLE harness_chat_messages ADD COLUMN feishu_recipient TEXT');
    }
  }

  accept(input: Input, recipient?: FeishuNotificationRecipient) {
    const inputHash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    // Signed documents (including invalid ones) keep their own validation path.
    // Store a plain pasted sheet as material so later turns also see only its
    // external run command as the operator's instruction.
    const pasted = !input.runDocumentFrom && !input.attachments.length && !isChatCaseDocument(input.text)
      ? pastedCaseDocument(input.text) : undefined;
    if (pasted) input = { ...input, text: pasted.instruction, attachments: [{
      name: '粘贴的测试用例.md', mimeType: 'text/markdown', content: Buffer.from(pasted.markdown).toString('base64'),
    }] };
    const pendingFiles = input.attachments.map(({ name }) => ({ name, status: 'read' as const, message: '正在读取。' }));
    this.db.prepare(`INSERT INTO harness_chat_messages
      (conversation_id,id,text,files_json,created_at,input_hash,status,reply,feishu_recipient) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
      .run(input.conversationId, input.messageId, input.runDocumentFrom ? confirmButtonText : input.text, JSON.stringify(pendingFiles),
        Date.now(), inputHash, 'planning', input.runDocumentFrom ? '正在为已确认的用例匹配设备。'
          : !input.attachments.length && isGoal(input.text) && !confirmsLatest.test(input.text) ? '正在连接测试手机。' : '正在读取需求并整理测试步骤。',
        recipient && (input.runDocumentFrom || (!input.attachments.length && confirmsLatest.test(input.text))) ? JSON.stringify(recipient) : null);
    const row = this.db.prepare('SELECT * FROM harness_chat_messages WHERE conversation_id = ? AND id = ?')
      .get(input.conversationId, input.messageId) as MessageRow;
    if (row.input_hash !== inputHash) throw new StoreConflict('此消息 ID 已用于不同内容。');
    const id = batchId(row);
    if (this.harness.goals.load(row.id)) return this.read(input.conversationId);
    if (row.status === 'planning' && !this.planning.has(id) && !this.harness.getBatch(id)) {
      if (this.planning.size >= 3) {
        this.finish(row, 'failed', '当前有多条需求正在整理，请稍后重新发送。', pendingFiles);
      } else {
        this.planning.add(id);
        void this.process(row, input).finally(() => this.planning.delete(id)).catch(() => undefined);
      }
    }
    return this.read(input.conversationId);
  }

  resumeGoal(conversationId: string, messageId: string) {
    const row = this.rows(conversationId, 1)[0];
    if (!goalEnabled() || !row || row.id !== messageId || row.status !== 'completed'
      || !row.reply.startsWith('中断 · ') || !isGoal(row.text) || row.files_json !== '[]') {
      throw new StoreConflict('当前对话没有可恢复的测试。');
    }
    const id = batchId(row);
    if (this.planning.has(id)) throw new StoreConflict('测试正在执行。');
    this.planning.add(id);
    this.finish(row, 'planning', '正在恢复手机现场。', []);
    void runGoal(row.text, configuredApp('android'), row.id, reply => this.finish(row, 'planning', reply, []), true)
      .then(report => this.finish(row, 'completed', report, []))
      .catch(() => this.finish(row, 'failed', '恢复测试失败，请检查本机执行记录。', []))
      .finally(() => this.planning.delete(id));
    return this.read(conversationId);
  }

  read(id: string) {
    const rows = this.rows(id, 40).reverse();
    return { id, messages: rows.map((row) => {
      const { text, created_at: createdAt } = row;
      const payload = { id: row.id, text: isChatCaseDocument(text) ? '已提交 Harness 测试用例文档' : text, createdAt, files: JSON.parse(row.files_json) as StoredFile[] };
      const live = goalMessage(this.harness.goals, row.id, row.conversation_id);
      if (live) return { ...payload, ...live, screenshots: goalEvidence(row.id) };
      const draft = readChatCaseDocument(row.reply, this.documentKey);
      if (draft) {
        const runnable = draft.cases.filter(({ steps }) => steps.length > 0).length;
        const pending = draft.cases.find(entry => !entry.steps.length);
        const id = batchId(row);
        const settings = this.db.prepare('SELECT options FROM harness_chat_drafts WHERE conversation_id=? AND message_id=?')
          .get(row.conversation_id, row.id) as { options: string } | undefined;
        const options = settings ? JSON.parse(settings.options) as DraftOptions : {};
        const device = options.deviceId ? this.harness.listDevices(options.deviceId)[0] : undefined;
        const deviceName = device?.name || device?.model || (options.deviceId ? '草稿所选设备' : draft.platform === 'ios' ? '自动匹配 iOS 设备' : '自动匹配 Android 设备');
        const version = options.versionConfig?.expectedVersion ? '版本 ' + options.versionConfig.expectedVersion : options.androidBuild === 'latest' ? '版本库最新版（确认时确定）' : options.androidBuild ? '指定构建 ' + options.androidBuild.slice(0, 8) : options.apkId ? '草稿所选 APK' : '使用已安装版本';
        const submitted = this.harness.getBatch(id);
        const canRunDocument = runnable > 0 && !this.dispatching.has(id) && !submitted;
        let reply = submitted ? '已下发测试批次。' : '正在提交测试批次。';
        if (!runnable && pending) {
          reply = pendingCaseReply(pending);
        } else if (canRunDocument) {
          reply = `有 ${runnable} 条用例可以确认执行。`;
          if (pending) reply += `其余 ${draft.cases.length - runnable} 条已在草稿中标出原因。`;
        }
        return { ...payload, status: row.status, reply, document: draft.markdown, canRunDocument,
          draftTarget: [deviceName, version].join(' · '), ...(submitted ? { batchId: submitted.batchId } : {}) };
      }
      const confirmation = this.db.prepare('SELECT draft_id FROM harness_chat_confirmations WHERE conversation_id=? AND message_id=?')
        .get(row.conversation_id, row.id) as { draft_id: string } | undefined;
      const batch = this.harness.getBatch(batchId(confirmation ? { ...row, id: confirmation.draft_id } : row));
      if (!batch) {
        if (row.status === 'planning' && !this.planning.has(batchId(row)) && Date.now() - row.created_at > 75_000) {
          return { ...payload, status: 'failed', reply: '整理过程已中断，请重新发送这条需求。' };
        }
        const screenshots = row.status === 'completed' && row.files_json === '[]' ? goalEvidence(row.id) : [];
        const canResumeGoal = goalEnabled() && row.status === 'completed' && row.reply.startsWith('中断 · ')
          && isGoal(text) && row.files_json === '[]';
        return { ...payload, status: row.status, reply: row.reply, ...(screenshots.length ? { screenshots } : {}),
          ...(canResumeGoal ? { canResumeGoal } : {}) };
      }
      const { status, total, finished } = batch;
      const events = this.harness.getRecentBatchEvents(batch.batchId).map(({ position, event }) => ({
        kind: event.kind, text: `${batch.cases[position].case.caseId} · ${eventText(event)}`, stepId: event.stepId,
      }));
      const cases = batch.cases.map(({ case: item, run }) => {
        const preparationInterrupted = run?.interruptionReason === 'build-preparation-interrupted' && !run.reviewPending;
        const installConfirmationTimedOut = run?.result?.verdict === 'blocked'
          && run.result.preparationIssue === 'install-confirmation-timeout' && !run.reviewPending;
        const reviewClosed = run?.result?.verdict === 'needs-review' && !run.reviewPending;
        const detail = resultText(run?.result?.message);
        return {
          title: item.title ?? item.caseId,
          status: preparationInterrupted ? 'build-preparation-interrupted' : installConfirmationTimedOut ? 'install-confirmation-timeout'
            : reviewClosed ? 'inconclusive'
            : run?.result?.verdict ?? run?.status ?? 'unmapped',
          detail: reviewClosed && detail ? '当时记录 · ' + detail : detail ?? (preparationInterrupted ? '安装准备期间设备租约到期。' : item.beforeRunIssue),
        };
      });
      const inconclusive = cases.filter(item => item.status === 'inconclusive').length;
      const reply = status === 'completed' ? `这批已结束，${cases.filter(item => item.status === 'passed').length} 项通过${inconclusive ? `，${inconclusive} 项结果未能核实` : ''}。报告已更新。`
        : status === 'needs-review' ? '设备暂缓接新任务。请在首页对应设备上查看需人工复核的步骤。'
        : row.status === 'planning' ? '已下发测试批次。' : row.reply;
      return { ...payload, status, total, finished, reply, batchId: batch.batchId, cases, events, reportAvailable: true };
    }) };
  }

  private rows(id: string, limit: number) {
    return this.db.prepare(`SELECT * FROM harness_chat_messages WHERE conversation_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(id, limit) as MessageRow[];
  }

  private finish(row: MessageRow, status: StoredStatus, reply: string, files: StoredFile[]) {
    this.db.prepare('UPDATE harness_chat_messages SET status=?,reply=?,files_json=?,feishu_recipient=NULL WHERE conversation_id=? AND id=?')
      .run(status, reply, JSON.stringify(files), row.conversation_id, row.id);
  }

  private rememberMaterials(row: MessageRow, files: ChatFile[]) {
    const readable = files.filter(({ status }) => status === 'read');
    if (!readable.length) return;
    this.db.prepare(`INSERT OR REPLACE INTO harness_chat_materials (conversation_id,message_id,contents) VALUES (?,?,?)`)
      .run(row.conversation_id, row.id, JSON.stringify(readable));
  }

  private recentMaterials(row: MessageRow) {
    const entries = this.db.prepare(`SELECT material.contents FROM harness_chat_materials material
      JOIN harness_chat_messages message ON message.conversation_id = material.conversation_id AND message.id = material.message_id
      WHERE material.conversation_id = ? AND message.rowid < (
        SELECT rowid FROM harness_chat_messages WHERE conversation_id=? AND id=?
      ) ORDER BY message.rowid DESC LIMIT 5`).all(row.conversation_id, row.conversation_id, row.id) as { contents: string }[];
    return entries.reverse().flatMap(({ contents }) => JSON.parse(contents) as ChatFile[]);
  }

  // Follow edits of the current single-case draft back to its submitted material.
  // A different drafting request starts a new lineage, even if it reused a case ID.
  private revisionEvidence(rows: MessageRow[], platform: Platform, appId: string) {
    for (const row of rows) {
      if (!isChatCaseDocument(row.reply)) continue;
      const draft = readChatCaseDocument(row.reply, this.documentKey);
      if (!draft || draft.platform !== platform || draft.appId !== appId || draft.cases.length !== 1) return;
      if (confirmsLatest.test(row.text)) continue;
      if (isCaseRevision(row.text) && row.files_json === '[]') continue;
      const { sourceText, caseId } = draft.cases[0];
      if (!sourceText?.trim()) return;
      const stored = this.db.prepare('SELECT contents FROM harness_chat_materials WHERE conversation_id=? AND message_id=?')
        .get(row.conversation_id, row.id) as { contents: string } | undefined;
      const files: ChatFile[] = stored ? JSON.parse(stored.contents) : [];
      const sources = [redactChatLinks(row.text), ...files.flatMap(f => f.status === 'read' && f.text ? [f.text] : [])]
        .filter(source => !isChatCaseDocument(source) && source.includes(sourceText));
      if (sources.length !== 1) return;
      const source = sources[0];
      try {
        const cases = splitChatMaterials(source, [], false);
        if (cases && cases.length > 1) {
          const matched = cases.filter(c => c.id === caseId && c.text.includes(sourceText));
          return matched.length === 1 ? matched[0].text : undefined;
        }
      } catch (error) {
        if (!(error instanceof ChatMaterialLimitError)) throw error;
        return;
      }
      return source.length <= maxCaseSourceChars ? source : sourceText;
    }
  }

  private saveDraft(row: MessageRow, markdown: string, { deviceId, apkId, versionConfig, androidBuild }: DraftOptions, files: StoredFile[]) {
    this.db.prepare('INSERT OR REPLACE INTO harness_chat_drafts (conversation_id,message_id,options) VALUES (?,?,?)')
      .run(row.conversation_id, row.id, JSON.stringify({ deviceId, apkId, versionConfig, androidBuild }));
    this.finish(row, 'completed', markdown, files);
  }

  private async confirm(row: MessageRow, draftId: string, input: DraftOptions) {
    const draftRow = this.db.prepare(`SELECT message.reply, draft.options FROM harness_chat_drafts draft
      JOIN harness_chat_messages message ON message.conversation_id=draft.conversation_id AND message.id=draft.message_id
      WHERE draft.conversation_id=? AND draft.message_id=? AND message.status='completed'`)
      .get(row.conversation_id, draftId) as { reply: string; options: string } | undefined;
    const document = draftRow ? readChatCaseDocument(draftRow.reply, this.documentKey) : undefined;
    if (!draftRow || !document) {
      this.finish(row, 'needs-input', '找不到本对话中可执行的草稿。请先生成或粘贴一份用例文档。', []);
      return;
    }
    if (!document.cases.some(({ steps }) => steps.length > 0)) {
      this.finish(row, 'needs-input', pendingCaseReply(document.cases[0]), []);
      return;
    }
    const id = batchId({ ...row, id: draftId });
    if (this.harness.getBatch(id)) {
      this.finish(row, 'completed', '这份草稿已经确认，执行进度见本对话的原执行记录。', []);
      return;
    }
    if (this.dispatching.has(id)) {
      this.finish(row, 'needs-input', '已有确认正在提交。请查看上一条确认的结果。', []);
      return;
    }
    const defaults = JSON.parse(draftRow.options) as DraftOptions;
    const options: DraftOptions = {
      deviceId: input.deviceId ?? defaults.deviceId,
      ...(input.versionConfig || input.apkId || input.androidBuild ? { androidBuild: input.androidBuild, versionConfig: input.versionConfig, apkId: input.apkId } : {
        versionConfig: defaults.versionConfig, apkId: defaults.apkId, androidBuild: defaults.androidBuild,
      }),
    };
    const targetPlatform = buildPlatform(options);
    if ((targetPlatform && targetPlatform !== document.platform) || document.appId !== configuredApp(document.platform)
      || (options.deviceId && this.harness.listDevices(options.deviceId).some(({ platform }) => platform !== document.platform))) {
      this.finish(row, 'needs-input', '设备、版本或当前应用配置与文档不匹配。请核对后重新确认。', []);
      return;
    }
    const available = availableDevices(this.harness, options).filter(({ platform }) => platform === document.platform);
    const selected = available.find(({ status }) => status === 'ready') ?? available[0];
    if (!selected) {
      this.finish(row, 'needs-input', options.androidBuild ? '请连接一台可用的 Android 手机，并确认其 Runner 已启用 APK 安装，再确认执行。'
        : '当前没有符合用例平台和版本要求的可用设备。请在设备页完成准备后再确认。', []);
      return;
    }
    const batch = batchSchema.parse({
      batchId: id, deviceId: selected.id, platform: document.platform, appId: document.appId,
      ...(options.androidBuild ? { androidBuild: options.androidBuild } : {}),
      ...(options.apkId ? { apkId: options.apkId } : {}),
      ...(options.versionConfig ? { versionConfig: options.versionConfig } : {}),
      title: document.title, cases: document.cases,
    });
    this.dispatching.add(id);
    try {
      this.db.prepare('INSERT OR REPLACE INTO harness_chat_confirmations (conversation_id,message_id,draft_id) VALUES (?,?,?)')
        .run(row.conversation_id, row.id, draftId);
      const recipient = row.feishu_recipient ? JSON.parse(row.feishu_recipient) as FeishuNotificationRecipient : undefined;
      await this.dispatch(batch, recipient);
      const name = selected.name?.trim() || selected.model;
      this.finish(row, 'queued', `已确认并下发到 ${name}。我会在这里更新每条用例的结果。`, []);
    } finally {
      this.dispatching.delete(id);
    }
  }

  private async process(row: MessageRow, input: Input) {
    let files: StoredFile[] = [];
    try {
      const device = goalTarget();
      if (device && !input.runDocumentFrom && !input.attachments.length && executionIntent(input.text)
        && !confirmsLatest.test(input.text) && !useRecentDocument.test(input.text) && !holdMaterials.test(input.text)
        && !noDispatch.test(input.text) && !isChatCaseDocument(input.text) && !isCaseAuthoring(input.text, false)) {
        if (input.deviceId && input.deviceId !== device || input.apkId || input.androidBuild || input.versionConfig) {
          this.finish(row, 'needs-input', '自主测试使用指定测试机和已安装版本。', []);
          return;
        }
        this.harness.enqueueGoal({ id: row.id, conversation: row.conversation_id, goal: input.text, device, platform: goalPlatform(), app: configuredApp(goalPlatform()) });
        return;
      }
      if (!input.runDocumentFrom && !input.attachments.length && isGoal(input.text) && !confirmsLatest.test(input.text)
        && !useRecentDocument.test(input.text) && !holdMaterials.test(input.text) && !noDispatch.test(input.text)
        && !isChatCaseDocument(input.text) && !isCaseAuthoring(input.text, false)) {
        if (input.deviceId || input.apkId || input.androidBuild || input.versionConfig) {
          this.finish(row, 'needs-input', '直接测试使用本机绑定的 Android 和已安装版本，请选择自动设备及已安装版本。', []);
          return;
        }
        const report = await runGoal(input.text, configuredApp('android'), row.id, reply => this.finish(row, 'planning', reply, []));
        this.finish(row, 'completed', report, []);
        return;
      }
      if (input.runDocumentFrom) {
        await this.confirm(row, input.runDocumentFrom, input);
        return;
      }
      const historyRows = this.db.prepare(`SELECT * FROM harness_chat_messages
        WHERE conversation_id=? AND rowid < (SELECT rowid FROM harness_chat_messages WHERE conversation_id=? AND id=?)
        ORDER BY rowid DESC LIMIT ?`).all(row.conversation_id, row.conversation_id, row.id, chatHistoryTurns) as MessageRow[];
      const last = historyRows[0];
      if (!input.attachments.length && last && ['failed', 'needs-input'].includes(last.status)
        && asksReason.test(input.text)) {
        const reason = last.reply === '云端模型这次未能整理用例。请检查素材是否可读，再重试。'
          ? '上一次在整理用例时就停了，当时没有记录更具体的原因，任务尚未下发到设备。' : last.reply;
        this.finish(row, 'completed', reason, []);
        return;
      }
      const previous = historyRows.find((entry) => entry.status === 'completed' && isChatCaseDocument(entry.reply));
      if (!input.attachments.length && confirmsLatest.test(input.text)) {
        const bound = this.db.prepare('SELECT draft_id FROM harness_chat_confirmations WHERE conversation_id=? AND message_id=?')
          .get(row.conversation_id, row.id) as { draft_id: string } | undefined;
        if (!bound && previous) {
          const latestRequest = historyRows.find(entry => entry === previous || entry.files_json !== '[]'
            || (entry.text !== confirmButtonText && !confirmsLatest.test(entry.text) && !asksReason.test(entry.text)));
          if (latestRequest && latestRequest !== previous) {
            const reply = ['failed', 'planning', 'needs-input'].includes(latestRequest.status) ? latestRequest.reply
              : '最近一条要求还没有可确认的用例草稿。请先整理这次要执行的用例。';
            this.finish(row, 'needs-input', reply, []);
            return;
          }
        }
        const draftId = bound?.draft_id || previous?.id;
        if (draftId) await this.confirm(row, draftId, input);
        else this.finish(row, 'needs-input', '本对话还没有可确认的用例草稿。', []);
        return;
      }
      const inlineDocument = isChatCaseDocument(input.text) ? readChatCaseDocument(input.text, this.documentKey) : undefined;
      const invalidDocument = '这份用例文档可能不完整、已修改或来自另一套 Harness。请粘贴原始 Markdown，或移除末尾生成标记，让 Harness 根据正文重新整理。';
      if (!inlineDocument && isChatCaseDocument(input.text)) {
        this.finish(row, 'needs-input', invalidDocument, []);
        return;
      }
      const [uploaded, linked] = await Promise.all([
        readChatFiles(input.attachments), readChatLinks(inlineDocument ? inlineDocument.instruction : input.text),
      ]);
      const parsedFiles = [...uploaded, ...linked.files];
      files = parsedFiles.map(({ name, status, message }) => ({ name, status, message }));
      const attachedDocuments = parsedFiles.flatMap(({ text }) => text && isChatCaseDocument(text) ? [text] : []);
      if (attachedDocuments.length + Number(Boolean(inlineDocument)) > 1) {
        this.finish(row, 'needs-input', '检测到多份 Harness 用例文档，请每次确认一份。', files);
        return;
      }
      const documentText = attachedDocuments[0] ?? (useRecentDocument.test(linked.text) ? previous?.reply : undefined);
      const document = inlineDocument ?? (documentText ? readChatCaseDocument(documentText, this.documentKey) : undefined);
      if (documentText && !document) {
        this.finish(row, 'needs-input', invalidDocument, files);
        return;
      }
      const text = linked.text;
      const authoring = isCaseAuthoring(text, Boolean(previous));
      const utility = chatUtilityRequest(text, parsedFiles.some(file => file.status === 'read'));
      if (document && !authoring && !utility) {
        this.saveDraft(row, document.markdown, input, files);
        return;
      }
      const context = parsedFiles.map((file) => file.text && isChatCaseDocument(file.text) && document
        ? { ...file, text: document.markdown.split('<!-- huahuo-chat-case-document:')[0] } : file);
      if (document && isChatCaseDocument(input.text)) {
        context.push({ name: 'Harness 用例正文.md', status: 'read', text: document.markdown.split('<!-- huahuo-chat-case-document:')[0] });
      }
      this.rememberMaterials(row, context);
      if (utility) {
        const response = await readChatMaterial(utility, text, context);
        this.finish(row, response.status, response.reply, files);
        return;
      }
      if (!authoring && holdMaterials.test(text)) {
        this.finish(row, 'completed', '已收下本轮资料。可以继续补充，也可以告诉我想覆盖的范围。', files);
        return;
      }
      if (parsedFiles.length && !context.some(({ status }) => status === 'read')
        && (!text || /(?:执行|检查|生成|整理|测试).*(?:附件|资料|文件|链接|文档|表格)/.test(text))) {
        this.finish(row, 'needs-input', '这些素材暂未读到可用内容。请查看附件提示，上传文件或粘贴正文后重试。', files);
        return;
      }
      const detected: Platform | undefined = /(?:iPhone|\biOS\b)/i.test(text) ? 'ios'
        : /(?:安卓|Android)/i.test(text) ? 'android' : undefined;
      const currentBuildPlatform = buildPlatform(input);
      const selectedDevice = input.deviceId ? this.harness.listDevices(input.deviceId)[0] : undefined;
      const previousDraft = authoring && previous ? readChatCaseDocument(previous.reply, this.documentKey) : undefined;
      const platform = detected ?? document?.platform ?? currentBuildPlatform ?? selectedDevice?.platform ?? previousDraft?.platform
        ?? availableDevices(this.harness, input).find(({ status }) => status === 'ready')?.platform ?? 'android';
      const appId = configuredApp(platform);
      if ((currentBuildPlatform && currentBuildPlatform !== platform) || (selectedDevice && selectedDevice.platform !== platform)) {
        this.finish(row, 'needs-input', '测试版本或所选设备与需求的平台不匹配。请核对平台后重新发送。', files);
        return;
      }
      const revisingSingleCase = previousDraft?.cases.length === 1 && isCaseRevision(text);
      const revisionEvidence = revisingSingleCase && !parsedFiles.length ? this.revisionEvidence(historyRows, platform, appId) : undefined;
      const history = historyRows.reverse().map((entry) => ({
        text: isChatCaseDocument(entry.text) ? '提交了 Harness 用例文档' : redactChatLinks(entry.text).slice(0, 4_000),
        reply: isChatCaseDocument(entry.reply)
          ? entry.reply.split('<!-- huahuo-chat-case-document:')[0].slice(0, entry === previous ? 18_000 : 2_000)
          : entry.reply.slice(0, 2_000),
      }));
      if (!revisingSingleCase && (authoring || /按(?:刚才|前面|上面)|前面的?资料|之前的?资料/.test(text))) {
        let textBudget = 120_000 - context.reduce((sum, { text }) => sum + (text?.length || 0), 0);
        let imageBudget = 10 * MiB - context.reduce((sum, { image }) => sum + (image?.data.length || 0), 0);
        let imageCount = context.filter(({ image }) => image).length;
        for (const file of this.recentMaterials(row).reverse()) {
          if ((file.text?.length || 0) > textBudget || (file.image && (imageCount >= 4 || file.image.data.length > imageBudget))) continue;
          textBudget -= file.text?.length || 0;
          imageBudget -= file.image?.data.length || 0;
          if (file.image) imageCount++;
          context.push(file);
        }
      }
      const materialSize = text.length + context.reduce((total, item) => total + (item.text?.length || 0), 0);
      const sources = !authoring || /原有用例|原顺序|逐条整理|照原样/.test(text)
        ? splitChatMaterials(text, context, false) : undefined;
      const comprehensive = !focusedRequest.test(text) && (coverageRequest.test(text) || (!sources && materialSize > 3_000));
      const scope: ChatCaseScope = comprehensive ? 'comprehensive' : 'focused';
      const plan = await planChatMaterials({ text, files: context, platform, appId, history, revisionEvidence },
        authoring || noDispatch.test(text), scope, sources);
      if (!plan.cases?.length) {
        if (plan.kind === 'failed') this.finish(row, 'failed', '任务尚未发到设备。' + plan.reply, files);
        else this.finish(row, plan.kind === 'answer' ? 'completed' : 'needs-input', plan.reply, files);
        return;
      }
      try {
        const markdown = renderChatCaseDocument({
          title: (plan.title || '花火测试用例').slice(0, 160), platform, appId, cases: plan.cases, notes: plan.notes, scope,
        }, this.documentKey);
        this.saveDraft(row, markdown, input, files);
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        this.finish(row, 'needs-input', '用例文档太长，请拆成几份较小的测试清单再生成。', files);
      }
    } catch (error) {
      this.finish(row, error instanceof ChatMaterialLimitError ? 'needs-input' : 'failed',
        error instanceof ChatMaterialLimitError ? error.message : errorReason(error), files);
    }
  }
}
