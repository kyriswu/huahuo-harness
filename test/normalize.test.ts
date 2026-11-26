import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeCases } from '../src/cloud/normalize.js';

test('normalization preserves original cases and blocks partially mapped prose', async () => {
  const cases = await normalizeCases({
    platform: 'android', appId: 'com.hangzhouchuda.huahuoai',
    sourceText: '# 花火回归\n\n## 登陆页\n断言可见 accessibility id=无限花火\n\n## 验证码\n输入手机号\n断言可见 id=verify\n\n## 非标准用例\n检查会员状态',
  });
  assert.deepEqual(cases.map((entry) => entry.title), ['登陆页', '验证码', '非标准用例']);
  assert.equal(cases[0].steps[0].action, 'assertVisible');
  for (const entry of cases.slice(1)) {
    assert.deepEqual(entry.steps, []);
    assert(entry.beforeRunIssue);
  }
  assert.match(cases[1].sourceText || '', /输入手机号/);
});
