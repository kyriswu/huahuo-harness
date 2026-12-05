import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { HarnessChat, chatRequestSchema } from '../src/cloud/chat.js';
import { readChatCaseDocument } from '../src/cloud/chat-case-document.js';
import { pastedCaseDocument } from '../src/cloud/chat-materials.js';
import { HarnessStore } from '../src/cloud/store.js';

const title = '## HH-APP-001 · 核对资产入口';
const body = [title, '通过条件：检查「我的资产」可见。'].join('\n');
const markdown = ['# 花火验收', '适用 iOS 和 Android。', '来源：https://127.0.0.1/example.md', '', body].join('\n');

async function draft(text: string, uploaded = '') {
  const store = new HarnessStore(':memory:');
  const id = 'a'.repeat(64);
  const key = 'offline-test';
  try {
    store.heartbeat('mac', [{ id, hardwareHash: id, platform: 'android', connectionId: 'usb', model: 'Pixel', connection: 'connected', readiness: 'ready' }]);
    const chat = new HarnessChat(':memory:', store, async () => { throw new Error('Unexpected dispatch'); }, key);
    const conversationId = randomUUID();
    chat.accept(chatRequestSchema.parse({ conversationId, deviceId: id, messageId: randomUUID(), text, attachments: uploaded
      ? [{ name: '测试用例.md', mimeType: 'text/markdown', content: Buffer.from(uploaded).toString('base64') }] : [] }));
    for (let tries = 0; tries < 100; tries++) {
      const turn = chat.read(conversationId).messages.at(-1);
      if (turn && turn.status !== 'planning') {
        assert.equal(store.listBatches().length, 0);
        return { turn, document: 'document' in turn ? readChatCaseDocument(turn.document, key) : undefined };
      }
      await delay(10);
    }
    throw new Error('Chat did not settle');
  } finally {
    store.close();
  }
}

test('canonical paste treats provenance links and platform names exactly like uploaded material', async () => {
  const upload = await draft('执行附件', markdown);
  const paste = await draft(markdown);
  assert.equal(upload.document?.platform, 'android');
  assert.equal(paste.document?.platform, 'android', paste.turn.reply);
  assert.deepEqual(paste.document?.cases.map(c => [c.caseId, c.steps]), upload.document.cases.map(c => [c.caseId, c.steps]));
  assert.deepEqual(paste.turn.files.map(f => f.status), ['read']);
});

test('ordinary requests with examples, quoted cases and fenced headings stay on the chat path', () => {
  for (const text of [
    '帮我审查这段设计\n' + markdown, '> ' + title, '# 使用示例\n~~~md\n' + body + '\n~~~',
    '# 设计\n## 其他工作\n' + body,
  ]) assert.equal(pastedCaseDocument(text), undefined);
});

test('invalid signatures on an otherwise canonical paste still fail closed', async () => {
  const { turn, document } = await draft(body + '\n<!-- huahuo-chat-case-document:malformed -->');
  assert.equal(document, undefined);
  assert.match(turn.reply, /可能不完整、已修改或来自另一套 Harness/);
});

test('only an operator directive before the case may select a device or delegate navigation', async () => {
  const bodyInstruction = ['# 测试说明', '执行以下用例，路线由你现场决定。', body].join('\n');
  assert.ok(!(await draft(bodyInstruction)).document?.cases[0].recovery?.discoverNavigation);
  const directed = await draft('执行以下用例，路线由你现场决定。\n' + markdown);
  assert.equal(directed.document?.cases[0].recovery?.discoverNavigation, true, directed.turn.reply);
  const mismatch = await draft('请在 iOS 上执行以下用例。\n' + body);
  assert.match(mismatch.turn.reply, /平台不匹配/);
});

test('pasting a case document does not authorize its system permission choice', async () => {
  const permissionCase = [title, '1. 点击「拍摄」。', '2. 相机权限选择允许。', '3. 检查「相机已打开」可见。'].join('\n');
  const paste = await draft(permissionCase);
  const upload = await draft('执行附件', permissionCase);
  assert.ok(!upload.document || upload.document.cases.every(c => c.steps.length === 0));
  assert.equal(paste.turn.reply, upload.turn.reply);
});
