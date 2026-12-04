import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { deviceOnboardingHtml, firstSetupHtml } from '../src/cloud/device-onboarding.js';
import { macSetupGuide } from '../src/cloud/mac-setup-guide.js';

test('the iPhone setup option copies a wired first-use checklist with a real window check', async () => {
  assert.match(firstSetupHtml, /<label for="mac-setup-kind">/);
  assert.match(firstSetupHtml, /<option value="ios">首次接入 iPhone<\/option>/);

  const listeners = new Map<string, () => unknown>();
  const element = (id: string) => ({
    value: '', textContent: '', hidden: true, href: 'http://127.0.0.1:4111/api/harness/v1/setup/mac.md',
    addEventListener(event: string, handler: () => unknown) { listeners.set(id + ':' + event, handler); },
  });
  const ids = ['mac-runner-installer', 'mac-setup-guide', 'mac-setup-kind', 'mac-setup-ios-note',
    'mac-setup-prompt', 'copy-mac-setup', 'mac-setup-status'];
  const elements = Object.fromEntries(ids.map(id => [id, element(id)]));
  const copied: string[] = [];
  runInNewContext(deviceOnboardingHtml.trim().replace(/^<script>|<\/script>$/g, ''), {
    document: { getElementById: (id: string) => elements[id] },
    navigator: { clipboard: { async writeText(value: string) { copied.push(value); } } },
  });

  await listeners.get('copy-mac-setup:click')!();
  assert.match(copied[0], /Android/);
  for (const text of [firstSetupHtml, copied[0]]) assert.ok(text.includes('https://harness.hzkeyouxiang.cn/api/harness/v1/setup/mac.md'));
  assert.match(copied[0], /团队账号确认绑定/);
  assert.equal(elements['mac-setup-ios-note'].hidden, true);

  elements['mac-setup-kind'].value = 'ios';
  listeners.get('mac-setup-kind:change')!();
  assert.equal(elements['mac-setup-status'].textContent, '');
  assert.equal(elements['mac-setup-ios-note'].hidden, false);
  await listeners.get('copy-mac-setup:click')!();
  for (const prompt of copied) {
    assert.match(prompt, /最低支持 iOS 15/);
    assert.match(prompt, /保留.*系统/);
    assert.match(prompt, /不要.*升级/);
  }
  assert.match(macSetupGuide, /iOS 15\/16/);
  assert.match(copied[1], /描述文件/);
  assert.match(copied[1], /XCTest/);
  const recoverySection = 'XCTest 测试连接未建立（74）';
  assert.ok(copied[1].includes('「' + recoverySection + '」'));
  assert.ok(macSetupGuide.includes('### ' + recoverySection));
  assert.match(copied[1], /读到目标 App 窗口/);
  assert.ok(copied[1].endsWith('https://harness.hzkeyouxiang.cn/api/harness/v1/setup/mac.md'));
  assert.match(copied[1], /团队账号确认绑定/);

  elements['mac-setup-kind'].value = 'general';
  listeners.get('mac-setup-kind:change')!();
  assert.equal(elements['mac-setup-ios-note'].hidden, true);
  assert.equal(elements['mac-setup-prompt'].value, copied[0]);
});

test('the download area and version lookup use only the internal channel even if a signed release exists', async () => {
  const script = deviceOnboardingHtml.trim().replace(/^<script>|<\/script>$/g, '');
  for (const published of [false, true]) {
    const requests: string[] = [];
    const previewHelp = { hidden: true };
    const view = {
      document: {
        getElementById: (id: string) => id === 'mac-preview-help' ? previewHelp : ({ addEventListener() {} }),
        createElement: () => ({ href: '', textContent: '' }),
      },
      URLSearchParams,
      fetch: async (path: string) => {
        requests.push(path);
        return !published && path.includes('/previews?') ? { status: 204 } :
          { status: 200, ok: true, json: async () => ({ arch: 'arm64', version: '0.1.60' }) };
      },
    };
    let link: { href: string; textContent: string } | undefined;
    const row = { textContent: '', dataset: { runnerRelease: 'arm64' },
      replaceChildren(value: NonNullable<typeof link>) { link = value; } };
    await runInNewContext(script + "\nshowInstallerRelease(row, 0)", { ...view, row });
    assert.deepEqual(requests, ['/api/harness/v1/desktop/previews?arch=arm64']);
    assert.equal(link?.textContent, published ? '下载 0.1.60（团队内部版）' : undefined);
    if (published) assert.equal(link?.href, '/api/harness/v1/desktop/previews/package?arch=arm64&version=0.1.60');
    else assert.equal(row.textContent, '尚未发布');
    assert.equal(previewHelp.hidden, !published);
  }
});
