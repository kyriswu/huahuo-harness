import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { AppiumCommandError, AppiumSession } from '../src/runner/appium.js';

const appId = 'com.hangzhouchuda.huahuoai';
const permissionApp = 'com.android.permissioncontroller';
const elementKey = 'element-6066-11e4-a52e-4f735466cecf';

async function androidSession(t: TestContext, enabled = true) {
  const previous = process.env.HARNESS_VISION_RECOVERY;
  process.env.HARNESS_VISION_RECOVERY = enabled ? '1' : '0';
  t.after(() => {
    if (previous === undefined) delete process.env.HARNESS_VISION_RECOVERY;
    else process.env.HARNESS_VISION_RECOVERY = previous;
  });
  const screen = {
    foreground: appId, panel: true, buttons: ['close', 'more'], hidden: [] as string[],
    texts: { title: '活动提醒', message: '稍后可以继续浏览', close: '关闭', more: '更多', allow: '允许', permission: '允许使用相机？' } as Record<string, string>,
    changeForeground: undefined as string | undefined,
  };
  const clicks: string[] = [];
  let dialogProbes = 0;
  const envelope = (value: unknown) => Response.json({ value });
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    const path = new URL(url).pathname;
    if (path === '/session') return envelope({ sessionId: 'android' });
    const suffix = path.replace('/session/android', '');
    if (suffix === '/execute/sync') {
      const body = JSON.parse(String(options.body));
      assert.equal(body.script, 'mobile: getCurrentPackage');
      return envelope(screen.foreground);
    }
    if (suffix === '/elements') {
      dialogProbes += 1;
      const locator = JSON.parse(String(options.body));
      const response = (...ids: string[]) => envelope(ids.map((id) => ({ [elementKey]: id })));
      if (locator.using === 'id') {
        assert.equal(locator.value, 'android:id/parentPanel');
        return screen.panel ? response('panel') : response();
      }
      assert.equal(locator.using, 'xpath');
      assert(locator.value.startsWith(`//*[@resource-id='android:id/parentPanel' and @package='${appId}']`));
      if (locator.value.includes('android:id/buttonPanel')) {
        assert.match(locator.value, /android\.widget\.Button\[.*@enabled='true' and @clickable='true'/);
        assert.match(locator.value, /android:id\/button1.*android:id\/button2.*android:id\/button3/);
        return response(...screen.buttons);
      }
      if (locator.value.includes('android:id/topPanel') && locator.value.includes('android:id/alertTitle')) return response('title');
      if (locator.value.includes('android:id/contentPanel') && locator.value.includes('android:id/message')) return response('message');
      assert.fail(`Unexpected dialog selector ${locator.value}`);
    }
    if (suffix === '/element') {
      const { value } = JSON.parse(String(options.body));
      const id = value === `${permissionApp}:id/permission_message` ? 'permission'
        : value === `${permissionApp}:id/permission_allow_button` ? 'allow' : undefined;
      return id ? envelope({ [elementKey]: id })
        : Response.json({ value: { error: 'no such element' } }, { status: 404 });
    }
    const match = /^\/element\/([^/]+)\/(displayed|text|click)$/.exec(suffix);
    assert(match, `Unexpected request ${path}`);
    const [, id, method] = match;
    if (method === 'displayed') return envelope(!screen.hidden.includes(id));
    if (method === 'text') {
      if (id === 'message' && screen.changeForeground) screen.foreground = screen.changeForeground;
      return envelope(screen.texts[id]);
    }
    clicks.push(id);
    return envelope(null);
  });
  const session = await AppiumSession.start({ baseUrl: 'http://127.0.0.1:4723', platform: 'android', deviceId: 'test', appId });
  return { session, screen, clicks, dialogProbes: () => dialogProbes };
}

test('an app-owned framework alert limits candidates to exact displayed native close buttons', async (t) => {
  const { session, screen, clicks } = await androidSession(t);
  const expectedText = `${screen.texts.title}\n${screen.texts.message}\n更多`;
  assert.deepEqual(await session.alert(), { text: expectedText, buttons: ['关闭'] });
  await assert.rejects(session.clickAlert('允许', expectedText), AppiumCommandError);
  await assert.rejects(session.clickAlert('关闭'), AppiumCommandError);
  assert.deepEqual(clicks, []);
  await session.clickAlert('关闭', expectedText);
  assert.deepEqual(clicks, ['close']);

  screen.hidden.push('close');
  assert.deepEqual(await session.alert(), { text: expectedText, buttons: [] });
  screen.hidden.push('more');
  assert.deepEqual(await session.alert(), { kind: 'passive', text: `${screen.texts.title}\n${screen.texts.message}`, buttons: [] });
});

test('a changed dialog, duplicate label, or switched app prevents closing', async (t) => {
  const { session, screen, clicks } = await androidSession(t);
  let alert = await session.alert();
  assert(alert);
  screen.texts.message = '弹窗内容已改变';
  await assert.rejects(session.clickAlert('关闭', alert.text), AppiumCommandError);
  alert = await session.alert();
  assert(alert);
  screen.buttons.push('other-close');
  screen.texts['other-close'] = '关闭';
  await assert.rejects(session.clickAlert('关闭', alert.text), AppiumCommandError);
  screen.buttons.pop();
  screen.changeForeground = 'com.example.other';
  await assert.rejects(session.clickAlert('关闭', alert.text), AppiumCommandError);
  assert.deepEqual(clicks, []);
});

test('arbitrary app views and unrelated apps never match a framework alert', async (t) => {
  const { session, screen, clicks, dialogProbes } = await androidSession(t);
  screen.panel = false;
  assert.equal(await session.alert(), null);
  assert.equal(dialogProbes(), 1);
  screen.foreground = 'com.example.other';
  screen.panel = true;
  assert.equal(await session.alert(), null);
  assert.equal(dialogProbes(), 1);
  assert.deepEqual(clicks, []);
});

test('a platform permission prompt remains observable with vision off and cannot be clicked by recovery', async (t) => {
  const { session, screen, clicks, dialogProbes } = await androidSession(t, false);
  assert.equal(await session.alert(), null);
  screen.foreground = permissionApp;
  const alert = await session.alert();
  assert.deepEqual(alert, { kind: 'permission', text: '允许使用相机？', buttons: ['允许'] });
  await assert.rejects(session.clickAlert('允许', alert?.text), AppiumCommandError);
  assert.equal(dialogProbes(), 0);
  assert.deepEqual(clicks, []);
});
