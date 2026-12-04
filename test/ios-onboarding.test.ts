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
    assert.ok(prompt.includes('Hangzhou Keyouxiang Network Technology Co., Ltd.（Team ID TU57A9P2RU）'));
    assert.match(prompt, /Apple 设备清单确认未登记.*年度名额.*取得本次确认.*只登记这台手机/);
  }
  assert.match(macSetupGuide, /iOS 15\/16/);
  assert.match(copied[1], /描述文件/);
  assert.match(copied[1], /XCTest/);
  const recoverySection = 'XCTest 测试连接未建立（74）';
  assert.ok(copied[1].includes('「' + recoverySection + '」'));
  assert.ok(macSetupGuide.includes('### ' + recoverySection));
  assert.match(copied[1], /读到目标 App 窗口/);
  assert.match(copied[1], /通过 USB.*拔线后单独验证 Wi-Fi 读窗/);
  assert.match(macSetupGuide, /已登记但描述文件缺少 UDID 时，更新描述文件并重新签名/);
  assert.match(macSetupGuide, /已启用则复用登记.*处于处理中时保留进度/);
  assert.ok(copied[1].endsWith('https://harness.hzkeyouxiang.cn/api/harness/v1/setup/mac.md'));
  assert.match(copied[1], /团队账号确认绑定/);

  elements['mac-setup-kind'].value = 'general';
  listeners.get('mac-setup-kind:change')!();
  assert.equal(elements['mac-setup-ios-note'].hidden, true);
  assert.equal(elements['mac-setup-prompt'].value, copied[0]);
});

test('the Mac guide gives older iPhones a signed wireless helper and a cable-free window check', () => {
  assert.match(macSetupGuide, /iOS 15\/16 通过 USB 可复用普通团队 WDA/);
  assert.match(macSetupGuide, /支持配对通道、开发描述文件覆盖这台 iPhone/);
  assert.match(macSetupGuide, /scripts\/prepare-paired-wda\.mjs/);
  assert.ok(macSetupGuide.includes('https://github.com/kyriswu/huahuo-harness/blob/main/docs/ios-legacy-support.md'));
  assert.match(macSetupGuide, /为这台手机选择新助手实际的 \.xctrunner Bundle ID/);
  assert.match(macSetupGuide, /拔线后确认 Runner 实际读到目标 App 的可见窗口/);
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
