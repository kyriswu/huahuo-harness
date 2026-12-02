import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { AppiumSession } from '../src/runner/appium.js';

const wdaBundleId = 'com.example.harness.wda';
const wdaConfigFile = '/example/local-signing.xcconfig';

async function wdaCapabilities(
  t: TestContext,
  options: Partial<Parameters<typeof AppiumSession.start>[0]>,
) {
  let capabilities: Record<string, unknown> | undefined;
  t.mock.method(globalThis, 'fetch', async (url: string, request: RequestInit) => {
    if (request.method === 'DELETE') {
      assert.equal(new URL(url).pathname, '/session/wda');
      return Response.json({ value: null });
    }
    assert.equal(new URL(url).pathname, '/session');
    assert.equal(request.method, 'POST');
    capabilities = JSON.parse(String(request.body)).capabilities.alwaysMatch;
    return Response.json({ value: { sessionId: 'wda' } });
  });
  const session = await AppiumSession.start({
    baseUrl: 'http://127.0.0.1:4723',
    platform: 'ios',
    appId: 'com.example.harness.app',
    deviceId: 'iphone',
    wdaBundleId,
    wdaConfigFile,
    ...options,
  });
  await session.close();
  assert(capabilities);
  return capabilities;
}

test('preinstalled mode starts the team-signed WDA without local signing or reinstalling it', async (t) => {
  const capabilities = await wdaCapabilities(t, { wdaPreinstalled: true, autoLaunch: false });
  assert.equal(capabilities['appium:usePreinstalledWDA'], true);
  assert.equal(capabilities['appium:updatedWDABundleId'], wdaBundleId);
  assert.equal(capabilities['appium:autoLaunch'], false);
  assert(!Object.hasOwn(capabilities, 'appium:xcodeConfigFile'));
  assert(!Object.hasOwn(capabilities, 'appium:prebuiltWDAPath'));
});

test('the default iOS session keeps using the configured local signing file', async (t) => {
  const capabilities = await wdaCapabilities(t, {});
  assert.equal(capabilities['appium:xcodeConfigFile'], wdaConfigFile);
  assert.equal(capabilities['appium:updatedWDABundleId'], wdaBundleId);
  assert(!Object.hasOwn(capabilities, 'appium:usePreinstalledWDA'));
  assert(!Object.hasOwn(capabilities, 'appium:wdaBaseUrl'));
});

test('wireless iOS sessions reach WDA over the device tunnel and keep managed signing', async (t) => {
  const wdaBaseUrl = 'http://[fd01::1]';
  const capabilities = await wdaCapabilities(t, { wdaBaseUrl });
  assert.equal(capabilities['appium:wdaBaseUrl'], wdaBaseUrl);
  assert.equal(capabilities['appium:xcodeConfigFile'], wdaConfigFile);
  assert(!Object.hasOwn(capabilities, 'appium:webDriverAgentUrl'));
});

test('Android sessions use UiAutomator2 even when the runner has preinstalled WDA enabled', async (t) => {
  const capabilities = await wdaCapabilities(t, {
    platform: 'android',
    wdaPreinstalled: true,
    wdaBaseUrl: 'http://[fd01::1]',
  });
  assert.equal(capabilities['appium:automationName'], 'UiAutomator2');
  assert(!Object.hasOwn(capabilities, 'appium:usePreinstalledWDA'));
  assert(!Object.hasOwn(capabilities, 'appium:updatedWDABundleId'));
  assert(!Object.hasOwn(capabilities, 'appium:wdaBaseUrl'));
});

test('iOS observes keyguard through its existing session with cancellation and a boolean response', async (t) => {
  const statuses: unknown[] = [true, false, 'false'];
  const cancellation = new AbortController();
  let sessions = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, request: RequestInit) => {
    const { pathname } = new URL(url);
    assert.equal(request.method, 'POST');
    if (pathname === '/session') {
      sessions += 1;
      return Response.json({ value: { sessionId: 'wda' } });
    }
    assert.equal(pathname, '/session/wda/execute/sync');
    assert.deepEqual(JSON.parse(String(request.body)), { script: 'mobile: isLocked', args: [] });
    if (statuses.length) return Response.json({ value: statuses.shift() });
    assert(request.signal);
    cancellation.abort(new Error('Observation cancelled'));
    request.signal.throwIfAborted();
    return assert.fail('The observation should inherit caller cancellation');
  });
  const session = await AppiumSession.start({
    baseUrl: 'http://127.0.0.1:4723',
    platform: 'ios',
    appId: 'com.example.harness.app',
    deviceId: 'iphone',
    autoLaunch: false,
  });
  assert.equal(await session.isLocked(), true);
  assert.equal(await session.isLocked(), false);
  await assert.rejects(session.isLocked(), /lock status/);
  await assert.rejects(session.isLocked(cancellation.signal), /Observation cancelled/);
  assert.equal(sessions, 1);
});

test('deleting a known session tolerates an explicit missing driver response only', async (t) => {
  const responses = [
    Response.json({ value: { error: 'no such driver', message: 'Session ended' } }, { status: 404 }),
    Response.json({ value: { error: 'unknown error', message: 'Device is offline' } }, { status: 500 }),
  ];
  t.mock.method(globalThis, 'fetch', async (url: string, request: RequestInit) => {
    assert.equal(new URL(url).pathname, '/session/wda');
    assert.equal(request.method, 'DELETE');
    return responses.shift()!;
  });
  await AppiumSession.closeById('http://127.0.0.1:4723', 'wda');
  await assert.rejects(AppiumSession.closeById('http://127.0.0.1:4723', 'wda'), /Device is offline/);
});
