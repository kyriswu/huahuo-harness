import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { HarnessChat, chatRequestSchema } from '../src/cloud/chat.js';
import { HarnessStore } from '../src/cloud/store.js';

test('chat retains status and per-case result, and a transport retry does not enqueue again', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'huahuo-chat-'));
  const harness = new HarnessStore(':memory:');
  const nodeId = 'mac';
  const deviceId = 'android-smoke';
  harness.heartbeat(nodeId, [{ id: deviceId, platform: 'android', model: 'Pixel test', connection: 'connected', readiness: 'ready' }]);
  const chat = new HarnessChat(join(directory, 'chat.sqlite'), harness, async (batch) => { harness.enqueueBatch(batch); });
  const payload = chatRequestSchema.parse({ conversationId: randomUUID(), messageId: randomUUID(), text: '检查“无限花火”是否可见', attachments: [] });
  try {
    chat.accept(payload);
    for (let i = 0; i < 25 && chat.read(payload.conversationId).messages[0]?.status === 'planning'; i++) await delay(10);
    assert.equal(chat.read(payload.conversationId).messages[0]?.status, 'queued');
    chat.accept(payload);
    assert.equal(harness.listBatches().length, 1);
    const assignment = harness.claim(nodeId);
    assert(assignment);
    assert.equal(assignment.deviceId, deviceId);
    const runId = assignment.job.runId;
    harness.appendEvent(nodeId, runId, assignment.leaseToken, { sequence: 1, kind: 'recovery', message: '测试通知已消失。', stepId: 'step-1' });
    assert.equal(chat.read(payload.conversationId).messages[0]?.status, 'running');
    harness.complete(nodeId, runId, assignment.leaseToken, { verdict: 'failed', message: '未找到标题。', stepId: 'step-1' });
    const result = chat.read(payload.conversationId).messages[0];
    assert.equal(result.status, 'completed');
    assert('cases' in result);
    assert.equal(result.cases?.[0].detail, '未找到标题。');
    assert.match(result.events?.[0].text || '', /测试通知已消失/);
    assert.equal(result.reportAvailable, true);
  } finally {
    harness.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a same-message retry can recover planning interrupted before the batch existed', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'huahuo-chat-'));
  const path = join(directory, 'chat.sqlite');
  const harness = new HarnessStore(':memory:');
  harness.heartbeat('mac', [{ id: 'android', platform: 'android', model: 'Pixel test', connection: 'connected', readiness: 'ready' }]);
  const input = chatRequestSchema.parse({
    conversationId: randomUUID(), messageId: randomUUID(), text: '检查「手机号」可见', attachments: [],
  });
  try {
    let markProcessing!: () => void;
    const processing = new Promise<void>((resolve) => { markProcessing = resolve; });
    const beforeRestart = new HarnessChat(path, harness, () => {
      markProcessing();
      return new Promise<void>(() => {});
    });
    beforeRestart.accept(input);
    await processing;
    assert.equal(beforeRestart.read(input.conversationId).messages[0]?.status, 'planning');
    const afterRestart = new HarnessChat(path, harness, async (batch) => { harness.enqueueBatch(batch); });
    afterRestart.accept(input);
    for (let i = 0; i < 25 && afterRestart.read(input.conversationId).messages[0]?.status === 'planning'; i++) await delay(10);
    assert.equal(afterRestart.read(input.conversationId).messages[0]?.status, 'queued');
    afterRestart.accept(input);
    assert.equal(harness.listBatches().length, 1);
  } finally {
    harness.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
