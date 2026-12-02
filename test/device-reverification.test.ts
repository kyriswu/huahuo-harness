import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AppiumSession } from '../src/runner/appium.js';
import { PreparationHistory, PreparationReceipts, preparationError } from '../src/runner/preparation.js';

test('a completed setup survives restart after its request receipt is acknowledged', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'harness-preparation-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const receiptFile = join(dir, 'receipts.json');
  const historyFile = join(dir, 'history.json');
  const request = { deviceId: 'a'.repeat(64), requestId: '72bf7934-76bf-4d75-941f-d531244bd3c3' };
  const firstConfig = 'a'.repeat(64);
  const secondConfig = 'b'.repeat(64);
  const receipts = new PreparationReceipts(receiptFile);
  const history = new PreparationHistory(historyFile);
  assert.equal(receipts.begin(request), true);
  history.record(firstConfig, { readiness: 'ready' });
  receipts.finish(request, { readiness: 'ready' });
  receipts.reconcile([], [request]);
  assert.deepEqual(new PreparationReceipts(receiptFile).completed(), []);

  const restarted = new PreparationHistory(historyFile);
  assert.deepEqual(restarted.get(firstConfig), { readiness: 'ready' });
  assert.equal(restarted.get(secondConfig), undefined);
  restarted.record(firstConfig, { readiness: 'blocked', detail: '需要手动准备。' });
  assert.equal(new PreparationHistory(historyFile).get(firstConfig)?.readiness, 'blocked');
  restarted.record(firstConfig);
  assert.equal(new PreparationHistory(historyFile).get(firstConfig), undefined);
});

test('automatic verification uses installed helpers and manual preparation can still repair their installation', async (t) => {
  const sessions: Array<Record<string, unknown>> = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, request: RequestInit) => {
    if (request.method === 'POST') {
      sessions.push(JSON.parse(String(request.body)).capabilities.alwaysMatch);
      return Response.json({ value: { sessionId: 'probe' } });
    }
    return Response.json({ value: null });
  });
  const options = {
    baseUrl: 'http://127.0.0.1:4723', deviceId: 'phone', appId: 'com.example.app', autoLaunch: false,
  };
  for (const platform of ['android', 'ios'] as const) {
    await (await AppiumSession.start({ ...options, platform, verifyExisting: true, wdaConfigFile: '/tmp/signed.xcconfig' })).close();
    await (await AppiumSession.start({ ...options, platform, wdaConfigFile: '/tmp/signed.xcconfig' })).close();
  }
  const [androidAutomatic, androidManual, iosAutomatic, iosManual] = sessions;
  for (const android of [androidAutomatic, androidManual]) {
    assert.equal(android['appium:skipDeviceInitialization'], true);
    assert.equal(android['appium:mockLocationApp'], '');
    assert.equal(android['appium:autoGrantPermissions'], false);
    assert.equal(android['appium:skipUnlock'], true);
  }
  assert.equal(androidAutomatic['appium:skipServerInstallation'], true);
  assert.equal(androidManual['appium:skipServerInstallation'], undefined);
  assert.equal(iosAutomatic['appium:usePreinstalledWDA'], true);
  assert.equal(iosAutomatic['appium:prebuiltWDAPath'], undefined);
  assert.equal(iosAutomatic['appium:xcodeConfigFile'], undefined);
  assert.equal(iosManual['appium:xcodeConfigFile'], '/tmp/signed.xcconfig');
  assert.equal(iosManual['appium:mockLocationApp'], undefined);
  assert.ok(sessions.every((caps) => caps['appium:autoLaunch'] === false));
});

test('installation prompts, iOS Developer Mode and Appium reachability have distinct instructions', () => {
  assert.match(preparationError(new Error('INSTALL_FAILED_ABORTED'), 'android'), /在手机上确认出现的 Appium 安装提示/);
  assert.match(preparationError(new Error('Developer Mode is disabled'), 'ios'), /开发者模式/);
  assert.match(preparationError(new Error('fetch failed'), 'android'), /Mac 上的 Appium 服务/);
});

test('iOS WDA startup reports code 65 without guessing the cause and distinguishes timeouts', () => {
  const startup = preparationError(new Error('Unable to launch WebDriverAgent. Original error: xcodebuild failed with code 65.'), 'ios');
  assert.match(startup, /WebDriverAgent 未能启动.*Appium 和 Xcode 日志/);
  assert.doesNotMatch(startup, /签名|锁屏/);

  const timeout = new Error('Failed to start the preinstalled WebDriverAgent in 60000 ms. The WebDriverAgent might not be properly built or the device might be locked.');
  assert.match(preparationError(timeout, 'ios'), /WebDriverAgent 响应超时/);
  assert.match(preparationError(new DOMException('Operation aborted', 'TimeoutError'), 'ios'), /WebDriverAgent 响应超时/);
  assert.match(preparationError(new Error('xcodebuild failed with code 65: no provisioning profile'), 'ios'), /WebDriverAgent 签名/);
  assert.match(preparationError(new Error('Device is not trusted'), 'ios'), /信任此电脑/);
  assert.match(preparationError(new Error('Device is locked'), 'ios'), /请解锁手机/);
});

test('Android readiness probes UiAutomator2 without selecting an application', async (t) => {
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, request: RequestInit) => {
    calls.push(`${request.method} ${new URL(url).pathname}`);
    if (request.method === 'POST' && new URL(url).pathname === '/session') {
      const capabilities = JSON.parse(String(request.body)).capabilities.alwaysMatch;
      assert.equal(capabilities['appium:appPackage'], undefined);
      assert.equal(capabilities['appium:appActivity'], undefined);
      assert.equal(capabilities['appium:autoLaunch'], false);
      assert.equal(capabilities['appium:automationName'], 'UiAutomator2');
      return Response.json({ value: { sessionId: 'probe' } });
    }
    if (request.method === 'GET') return Response.json({ value: { width: 1080, height: 2400 } });
    return Response.json({ value: null });
  });
  const session = await AppiumSession.start({
    baseUrl: 'http://127.0.0.1:4723', deviceId: 'phone', platform: 'android', deviceOnly: true,
    appId: 'com.example.app', appActivity: '.MainActivity',
  });
  assert.equal(await session.checkDevice(), true);
  await session.close();
  assert.deepEqual(calls, ['POST /session', 'GET /session/probe/window/rect', 'DELETE /session/probe']);
});
test('an explicit XCTest handshake exit takes priority over generic Appium signing advice', () => {
  const detail = 'Unable to launch WebDriverAgent. Check code signing. The test runner exited with code 74 before establishing connection.';
  for (const existing of [true, false]) {
    const message = preparationError(new Error(detail), 'ios', existing);
    assert.match(message, /控制会话.*74|74.*控制会话/);
    assert.match(message, /有线.*无线/);
    assert.doesNotMatch(message, /检查.*签名/);
  }
  for (const other of ['xcodebuild exited with code 74', 'The test runner exited with code 65 before establishing connection.']) {
    assert.doesNotMatch(preparationError(new Error(other), 'ios'), /有线.*无线/);
  }
  assert.doesNotMatch(preparationError(new Error(detail), 'android', true), /有线.*无线/);
});
