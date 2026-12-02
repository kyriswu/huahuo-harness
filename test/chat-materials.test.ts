import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { maxCaseSourceChars } from '../src/shared/protocol.js';
import type { ChatFile } from '../src/cloud/chat-files.js';
import { ChatMaterialLimitError, splitChatMaterials } from '../src/cloud/chat-materials.js';

const attachment = (name: string, text: string): ChatFile => ({ name, status: 'read', text });

test('keeps independent pasted cases in order and lets plain or image-only requests use the planner', () => {
  const text = '1. 检查登录页手机号输入框是否可见\n2. 输入验证码再提交\n3. 检查验证码输入框是否可见';
  const materials = splitChatMaterials(text, [])!;
  assert.deepEqual(materials.map(({ text }) => text), text.split('\n'));
  assert.equal(new Set(materials.map(({ id }) => id)).size, 3);
  assert.deepEqual(splitChatMaterials(text, []), materials);
  assert.equal(splitChatMaterials('1. 检查手机号输入框是否可见\n2. 输入验证码再提交', [])?.length, 2);
  assert.equal(splitChatMaterials('1. 点击登录\n2. 确认首页打开', []), undefined);
  assert.equal(splitChatMaterials('帮我看看手机号输入框是不是还在', []), undefined);
  assert.equal(splitChatMaterials('执行附件用例', [{ name: 'screen.png', status: 'read', image: { mimeType: 'image/png', data: 'x' } }]), undefined);
});

test('retains Markdown headings, fenced prose, shared context, and table cells in source order', () => {
  const text = [
    '# 登录回归', '共用前置条件：打开登录页', '', '## 检查手机号', '期望手机号输入框可见。',
    '```md', '## 示例标题', '```', '### 备注', '不能输入手机号。', '', '## 检查验证码', '期望验证码输入框可见。',
  ].join('\n');
  const materials = splitChatMaterials(text, [])!;
  assert.deepEqual(materials.map(({ title }) => title), ['检查手机号', '检查验证码']);
  assert.match(materials[0].text, /^# 登录回归\n共用前置条件/);
  assert.match(materials[0].text, /## 示例标题[\s\S]*### 备注/);
  assert.match(materials[1].text, /共用前置条件：打开登录页/);
  const table = '| 用例名称 | 步骤 | 预期结果 |\n| --- | --- | --- |\n| 登录 \\| 优惠 | | 标题可见 |\n| | 付款 | |';
  const rows = splitChatMaterials(table, [])!;
  assert.equal(rows[0].title, '登录 | 优惠');
  assert.match(rows[0].text, /预期结果：标题可见/);
  assert.match(rows[1].text, /步骤：付款/);
});

test('treats generic Markdown step headings as part of a case and expands tables within named sections', () => {
  const one = '# 登录成功\n## 步骤\n点击登录\n## 预期结果\n看到首页';
  assert.deepEqual(splitChatMaterials(one, [])?.map(({ title, text }) => [title, text]), [['登录成功', one]]);
  const mixed = [
    '# 回归', '## 登录用例表', '| 名称 | 预期结果 |', '| --- | --- |', '| 手机号 | 可见 |',
    '| 验证码 | 可见 |', '', '## 卡片详情', '确认详情页标题显示。',
  ].join('\n');
  const results = splitChatMaterials('', [attachment('mixed.md', mixed)])!;
  assert.deepEqual(results.map(({ title, sourceName }) => [title, sourceName]), [
    ['手机号', 'mixed.md:5'], ['验证码', 'mixed.md:6'], ['卡片详情', 'mixed.md:8'],
  ]);
  assert.match(results[0].text, /^# 回归\n## 登录用例表/);
});

test('preserves quoted CSV and each ordinary attachment while skipping the wrapper', () => {
  const files = [
    attachment('用例.csv', 'Case ID,Test Case,Steps,Expected Result\r\nC-1,登录,"第一行,逗号\r\n第二行","显示""手机号"""\r\nC-2,,短信,'),
    attachment('说明.md', '已有手机号。\n检查验证码输入框。'),
  ];
  const materials = splitChatMaterials('请按附件执行用例。', files)!;
  assert.deepEqual(materials.map(({ sourceName }) => sourceName), ['用例.csv:2', '用例.csv:4', '说明.md']);
  assert.equal(materials[0].title, '登录');
  assert.match(materials[0].text, /第一行,逗号\r?\n第二行/);
  assert.match(materials[0].text, /显示"手机号"/);
  assert.match(materials[1].text, /短信/);
  assert.equal(materials[2].text, files[1].text);
});

test('reports case count and source text limits without dropping cases or truncating content', () => {
  const text = Array.from({ length: 61 }, (_, i) => `${i + 1}. 检查输入框${i + 1}是否可见`).join('\n');
  assert.throws(() => splitChatMaterials(text, []), (error) => error instanceof ChatMaterialLimitError && /60/.test(error.message));
  assert.throws(() => splitChatMaterials('执行附件用例', [attachment('过长.txt', '长'.repeat(maxCaseSourceChars + 1))]), (error) => (
    error instanceof ChatMaterialLimitError && /过长\.txt.*30,000/.test(error.message)
  ));
});


test('the published Markdown template preserves case IDs and keeps multi-step journeys together', () => {
  const source = [
    '# 登录与写作', '## 覆盖清单', '### HH-AUTH-001 · 校验登录页',
    '| 序号 | 操作 | 目标 / 数据 | 预期结果 |', '|---|---|---|---|',
    '| 1 | 查看 | 手机号 | 可见 |', '| 2 | 查看 | 验证码 | 可见 |',
    '### HH-E2E-001 · 从注册到恢复', '- 前置条件 · 测试账号',
    '| 序号 | 操作 | 目标 / 数据 | 预期结果 |', '|---|---|---|---|',
    '| 1 | 打开 | 花火 | 显示登录页 |', '| 2 | 冷启动 | 同一账号 | 找回内容 |',
    '## 源码依据', '参考文档',
  ].join('\n');
  const cases = splitChatMaterials(source, [], false);
  assert.deepEqual(cases?.map(({ id, title }) => [id, title]), [
    ['HH-AUTH-001', '校验登录页'], ['HH-E2E-001', '从注册到恢复'],
  ]);
  assert.match(cases?.[0].text || '', /查看.*手机号[\s\S]*查看.*验证码/);
  assert.doesNotMatch(cases?.[1].text || '', /参考文档/);
});
