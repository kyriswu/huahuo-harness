import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { appIdSchema, batchSchema, idSchema, type Batch, type JobEvent, type Platform } from '../shared/protocol.js';
import { readChatFiles } from './chat-files.js';
import { planChat } from './chat-planner.js';
import { StoreConflict, type HarnessStore } from './store.js';

const MiB = 1024 * 1024;
const attachmentSchema = z.strictObject({
  name: z.string().trim().min(1).max(180),
  mimeType: z.string().max(100),
  content: z.string().min(4).max(4 * MiB).regex(/^[A-Za-z0-9+/]+={0,2}$/),
});
export const chatRequestSchema = z.strictObject({
  conversationId: z.uuid(), messageId: z.uuid(), text: z.string().trim().max(20_000),
  deviceId: idSchema.optional(), attachments: z.array(attachmentSchema).max(4),
}).superRefine((message, context) => {
  if (!message.text && !message.attachments.length) {
    context.addIssue({ code: 'custom', message: '请输入测试需求或上传文件。' });
  }
  if (message.attachments.reduce((size, { content }) => size + Buffer.byteLength(content, 'base64'), 0) > 8 * MiB) {
    context.addIssue({ code: 'custom', path: ['attachments'], message: '附件总大小不能超过 8 MB。' });
  }
});
type Input = z.infer<typeof chatRequestSchema>;
type StoredFile = { name: string; status: 'read' | 'warning'; message?: string };
type StoredStatus = 'planning' | 'queued' | 'completed' | 'needs-input' | 'failed';
type MessageRow = {
  id: string; conversation_id: string; text: string; files_json: string; created_at: number;
  input_hash: string; status: StoredStatus; reply: string;
};

const knownScreens: Record<Platform, string> = {
  android: '登录页：标题「无限花火」、副标题「登录后开始沉淀你的内容资产」。可见控件「帮助中心」「联系客服」「手机号」「验证码」「获取验证码」「登录 / 注册」。',
  ios: '花火 iOS。使用需求或附件提供的明确界面标签和可验证结果。',
};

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
  if (error instanceof StoreConflict) return '所选设备或派单状态已变化。请重新选择设备后发送。';
  return '这次未能整理出可执行用例。请检查附件内容或补充关键步骤后再试。';
}

export class HarnessChat {
  private readonly db: DatabaseSync;
  private readonly planning = new Set<string>();

  constructor(path: string, private readonly harness: HarnessStore, private readonly dispatch: (batch: Batch) => Promise<void>) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path, { timeout: 5000 });
    this.db.exec(`CREATE TABLE IF NOT EXISTS harness_chat_messages (
      conversation_id TEXT NOT NULL, id TEXT NOT NULL, text TEXT NOT NULL, files_json TEXT NOT NULL,
      created_at INTEGER NOT NULL, input_hash TEXT NOT NULL, status TEXT NOT NULL, reply TEXT NOT NULL,
      PRIMARY KEY (conversation_id, id)
    )`);
  }

  accept(input: Input) {
    const inputHash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    const pendingFiles = input.attachments.map(({ name }) => ({ name, status: 'read' as const, message: '正在读取。' }));
    this.db.prepare(`INSERT INTO harness_chat_messages
      (conversation_id,id,text,files_json,created_at,input_hash,status,reply) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
      .run(input.conversationId, input.messageId, input.text, JSON.stringify(pendingFiles), Date.now(), inputHash, 'planning', '正在读取需求并整理测试步骤。');
    const row = this.db.prepare('SELECT * FROM harness_chat_messages WHERE conversation_id = ? AND id = ?')
      .get(input.conversationId, input.messageId) as MessageRow;
    if (row.input_hash !== inputHash) throw new StoreConflict('此消息 ID 已用于不同内容。');
    const id = batchId(row);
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

  read(id: string) {
    const rows = this.rows(id, 40).reverse();
    return { id, messages: rows.map((row) => {
      const { text, created_at: createdAt } = row;
      const payload = { id: row.id, text, createdAt, files: JSON.parse(row.files_json) as StoredFile[] };
      const batch = this.harness.getBatch(batchId(row));
      if (!batch) {
        if (row.status === 'planning' && !this.planning.has(batchId(row)) && Date.now() - row.created_at > 65_000) {
          return { ...payload, status: 'failed', reply: '整理过程已中断，请重新发送这条需求。' };
        }
        return { ...payload, status: row.status, reply: row.reply };
      }
      const { status, total, finished } = batch;
      const events = this.harness.getRecentBatchEvents(batch.batchId).map(({ position, event }) => ({
        kind: event.kind, text: `${batch.cases[position].case.caseId} · ${eventText(event)}`, stepId: event.stepId,
      }));
      const cases = batch.cases.map(({ case: item, run }) => ({
        title: item.title ?? item.caseId,
        status: run?.result?.verdict ?? run?.status ?? 'unmapped',
        detail: resultText(run?.result?.message) ?? item.beforeRunIssue,
      }));
      const reply = status === 'completed' ? `这批已结束，${cases.filter((item) => item.status === 'passed').length} 项通过，报告已更新。`
        : status === 'needs-review' ? '有一步操作的结果还无法确认，已暂停该设备并保存现场。请在批次详情核对后继续。'
        : row.status === 'planning' ? '已下发测试批次。' : row.reply;
      return { ...payload, status, total, finished, reply, batchId: batch.batchId, cases, events, reportAvailable: true };
    }) };
  }

  private rows(id: string, limit: number) {
    return this.db.prepare(`SELECT * FROM harness_chat_messages WHERE conversation_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(id, limit) as MessageRow[];
  }

  private finish(row: MessageRow, status: StoredStatus, reply: string, files: StoredFile[]) {
    this.db.prepare('UPDATE harness_chat_messages SET status=?,reply=?,files_json=? WHERE conversation_id=? AND id=?')
      .run(status, reply, JSON.stringify(files), row.conversation_id, row.id);
  }

  private async process(row: MessageRow, input: Input) {
    let files: StoredFile[] = [];
    try {
      const parsedFiles = await readChatFiles(input.attachments);
      files = parsedFiles.map(({ name, status, message }) => ({ name, status, message }));
      const devices = this.harness.listDevices();
      const available = devices.filter((device) => device.status === 'ready' || (device.status === 'busy' && device.readiness === 'ready'));
      const preferred: Platform | undefined = /(?:iPhone|\biOS\b)/i.test(input.text) ? 'ios' : /(?:安卓|Android)/i.test(input.text) ? 'android' : undefined;
      const selected = input.deviceId ? available.find((device) => device.id === input.deviceId)
        : available.find((device) => device.status === 'ready' && (!preferred || device.platform === preferred))
          ?? available.find((device) => !preferred || device.platform === preferred);
      const platform = selected?.platform ?? preferred ?? 'android';
      const appId = appIdSchema.parse((platform === 'ios' ? process.env.HARNESS_IOS_APP_ID : process.env.HARNESS_ANDROID_APP_ID) || 'com.hangzhouchuda.huahuoai');
      const history = this.rows(row.conversation_id, 6).reverse().filter((entry) => entry.id !== row.id)
        .map((entry) => ({ text: entry.text.slice(0, 1_500), reply: entry.reply }));
      const plan = await planChat({ text: input.text, files: parsedFiles, platform, appId, history, screenMap: knownScreens[platform] });
      if (plan.kind !== 'run' || !plan.cases?.length) {
        this.finish(row, plan.kind === 'answer' ? 'completed' : 'needs-input', plan.reply, files);
        return;
      }
      if (!selected) {
        this.finish(row, 'needs-input', '已经理解测试需求。当前没有匹配的可用设备，请先在设备列表完成准备，再发送这条需求。', files);
        return;
      }
      const batch = batchSchema.parse({
        batchId: batchId(row), deviceId: selected.id, platform, appId,
        title: (plan.title || '对话测试任务').slice(0, 160), cases: plan.cases,
      });
      await this.dispatch(batch);
      this.finish(row, 'queued', `${plan.reply} 已下发到 ${selected.model}，我会在这里更新每条结果。`, files);
    } catch (error) {
      this.finish(row, 'failed', errorReason(error), files);
    }
  }
}
