import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { JobStep, Locator } from '../src/shared/protocol.js';
import { matchAndroidStep, readAndroidHierarchy } from '../src/runner/android-hierarchy.js';

const appId = 'com.hangzhouchuda.huahuoai';
const selector = (label: string): Locator => ({
  using: '-android uiautomator',
  value: `new UiSelector().text("${label}");new UiSelector().description("${label}")`,
});
const visible = (target: Locator): JobStep => ({ id: 'visible', action: 'assertVisible', target, timeoutMs: 250 });

function node(attributes: string, children?: string) {
  const opening = `<node package="${appId}" ${attributes}`;
  return children === undefined ? `${opening}/>` : `${opening}>${children}</node>`;
}

function xml(nodes: string) {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><hierarchy rotation="0">${nodes}</hierarchy>`;
}

function match(source: string, step: JobStep, application = appId) {
  const hierarchy = readAndroidHierarchy(source);
  assert.ok(hierarchy);
  return matchAndroidStep(hierarchy, application, step);
}

const heading = node('class="android.view.View" content-desc="验证码登录" bounds="[327,595][687,682]"');
const phonePrefix = node('class="android.view.View" content-desc="+86" bounds="[120,888][206,957]"');
const codePrefix = node('class="android.view.View" content-desc="验证码" bounds="[120,1098][264,1167]"');
const phoneField = node('class="android.widget.EditText" text="" bounds="[335,862][960,982]"');
const codeField = node('class="android.widget.EditText" text="" bounds="[335,1072][726,1192]"');
const sendCode = node('class="android.widget.Button" content-desc="获取验证码" bounds="[726,1066][960,1198]"');
const phoneRow = phonePrefix + phoneField;
const codeRow = codePrefix + codeField + sendCode;

function login(children = heading + phoneRow + codeRow) {
  return xml(node('class="android.view.View" bounds="[0,0][1080,2400]"', children));
}

test('matches exact Android resource IDs, descriptions, text labels, and assertion text', () => {
  const source = xml(node('resource-id="com.hangzhouchuda.huahuoai:id/status" content-desc="Account" text="Ready &amp; waiting" bounds="[1,4][120,70]"'));
  const id = { using: 'id', value: 'status' } as const;
  const description = { using: 'accessibility id', value: 'Account' } as const;
  assert.equal(match(source, visible(id)), true);
  assert.equal(match(source, visible({ using: 'id', value: `${appId}:id/status` })), true);
  assert.equal(match(source, visible(description)), true);
  assert.equal(match(source, visible(selector('Ready & waiting'))), true);
  assert.equal(match(source, visible(selector('Account'))), true);
  assert.equal(match(source, visible(selector('Ready'))), false);
  assert.equal(match(source, { ...visible(id), action: 'wait' }), true);
  assert.equal(match(source, { ...visible(id), action: 'assertText', expectedText: 'Ready & waiting' }), true);
  assert.equal(match(source, { ...visible(description), action: 'assertText', expectedText: 'Account' }), false);
});

test('does not use a partial, hidden, foreign, or ambiguous selector match', () => {
  const hidden = node('displayed="false" bounds="[0,0][300,300]"', node('text="Target" bounds="[10,10][100,80]"'));
  const invisible = node('text="Target" visible-to-user="false" bounds="[10,10][100,80]"');
  const emptyBounds = node('text="Target" bounds="[0,0][0,0]"');
  const foreign = '<node package="com.example.other" text="Target" bounds="[10,10][100,80]"/>';
  const partial = node('content-desc="Target status" bounds="[10,10][100,80]"');
  const target = visible(selector('Target'));
  assert.equal(match(xml(hidden + invisible + emptyBounds + foreign + partial), target), false);
  const one = node('text="Target" bounds="[10,10][100,80]"');
  const two = node('content-desc="Target" bounds="[10,90][100,180]"');
  assert.equal(match(xml(one + two), target), undefined);
  assert.equal(match(xml(one), visible({ using: '-android uiautomator', value: 'new UiSelector().textContains("Target")' })), undefined);
  assert.equal(match(xml(one), visible({ using: 'xpath', value: '//*[@text="Target"]' })), undefined);
});

test('recognizes the two Flutter login controls from the native fields and adjacent labels', () => {
  const source = login();
  assert.equal(match(source, visible(selector('请输入手机号'))), true);
  assert.equal(match(source, visible(selector('请输入验证码'))), true);
  const field = visible(selector('请输入手机号'));
  assert.equal(match(source, { ...field, action: 'assertText', expectedText: '请输入手机号' }), false);
  assert.equal(match(source, { ...field, action: 'tap', repeatSafe: true }), undefined);
});

test('requires an unambiguous app login heading, row landmark, and editable control', () => {
  const phone = visible(selector('请输入手机号'));
  const code = visible(selector('请输入验证码'));
  assert.equal(match(login(phoneRow + codeRow), phone), false);
  assert.equal(match(login(heading + phoneRow + codeRow), phone, 'com.example.other'), false);
  assert.equal(match(login(heading + phoneRow + phonePrefix + codeRow), phone), false);
  assert.equal(match(login(heading + phoneRow + codePrefix + codeField.replace('class="android.widget.EditText"', 'class="android.widget.TextView"')), code), false);
  assert.equal(match(login(heading + phoneRow + codePrefix + codeField.replace('[335,1072][726,1192]', '[335,1200][726,1320]')), code), false);
  assert.equal(match(login(heading + phoneRow + codeRow.replace('bounds="[335,1072][726,1192]"', 'displayed="false" bounds="[335,1072][726,1192]"')), code), false);
  assert.equal(match(login(heading + phoneRow + codeRow + codeField), code), false);
  assert.equal(match(login(heading + phoneRow + codePrefix + node('bounds="[335,1072][726,1192]"', codeField)), code), false);
});

test('rejects malformed or unsupported Android source without passing a partial tree', () => {
  assert.equal(readAndroidHierarchy('<hierarchy><node></hierarchy>'), undefined);
  assert.equal(readAndroidHierarchy('<root><node/></root>'), undefined);
  assert.equal(readAndroidHierarchy('<!DOCTYPE hierarchy [<!ENTITY sample "test">]><hierarchy/>'), undefined);
});
