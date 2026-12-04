import { apiPrefix } from '../shared/protocol.js';
import { firstIphoneSigning } from './mac-setup-guide.js';

export const deviceOnboardingStyles = String.raw`
    .device-onboarding {
      margin-bottom: 16px;
      overflow-wrap: anywhere;
    }
    .device-onboarding .panel-heading { flex-wrap: wrap; }
    .device-onboarding summary { padding-block: 12px; cursor: pointer; }
    .device-onboarding-content { max-width: 960px; padding: 0 20px 12px; }
    .device-onboarding-content li + li { margin-top: 8px; }
    .device-onboarding-content label { display: block; margin: 0 0 4px; }
    .device-onboarding-mode { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; margin-bottom: 12px; }
    .device-onboarding-mode label { margin: 0; }
    .device-onboarding-mode select { max-width: 100%; }
    .device-onboarding-content textarea {
      display: block;
      width: 100%;
      padding: 8px;
      font: inherit;
      resize: vertical;
    }
    .device-onboarding-copy {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px 12px;
      margin-top: 8px;
    }
    .device-onboarding-copy p { margin: 0; }
    @media (max-width: 640px) {
      .device-onboarding-content { padding-inline: 12px; }
    }
`;

export const macSetupPath = `${apiPrefix}/setup/mac.md`;

const teamSetupGuideUrl = 'https://harness.hzkeyouxiang.cn' + macSetupPath;
const firstMacBinding = '已绑定的 Mac 直接复用。新 Mac 请从已登录的团队后台下载 Runner。安装后在这台 Mac 的浏览器用团队账号确认绑定，再继续接入手机。';

const iosCompatibilityPrompt = '最低支持 iOS 15。保留测试手机当前系统；iOS 15/16 使用旧协议接入，iOS 16 及以上才按需开启开发者模式。不要因工具或模拟器不可用要求升级手机或系统；没有对应真机时说明未验证的范围。';

const generalSetupPrompt = [
  '请把我的测试手机接入花火 Harness。先检查这台 Mac 的 Runner 和已连接的手机。', firstMacBinding,
  '只补齐这部手机需要的工具。Mac 推荐用数据线，也支持无线。已连接的设备直接复用。用数据线接 Android 时，按需提示开启 USB 调试，用无线时才引导配对。',
  iosCompatibilityPrompt, firstIphoneSigning,
  '首次接入 iPhone 时按接入说明实际读到目标 App 窗口。需要我解锁、点信任或确认权限时，一次只告诉我当前这一步，等我操作后继续。',
  '最后在后台按 Mac 名称核对手机型号和设备状态。如果受阻，说明卡在哪一步，以及接下来怎么处理。',
].join(' ');

const firstIOSSetupPrompt = [
  '请在这台 Mac 上首次接入我的 iPhone 到花火 Harness。', firstMacBinding, iosCompatibilityPrompt, '识别我刚插线的那台手机，核对机型、设备码和实际 USB 连接。',
  firstIphoneSigning,
  '按接入说明核对配对、开发设置、描述文件和目标 App。需要时补签或安装这台手机的 WDA，保存到原 Runner。以后重连复用这份配置。',
  '需要我解锁、确认信任或在手机上处理 XCTest 授权时，一次只提示眼下的操作。',
  '若 XCTest 测试连接报 74，请按接入说明的「XCTest 测试连接未建立（74）」一节引导，每次重试后先看结果。',
  '最后在后台按 Mac 名称找到同一台设备，通过 USB 针对已装的目标 App 跑一次只读检查。以实际读到目标 App 窗口为验收结果。需要无线时，拔线后单独验证 Wi-Fi 读窗。遇到问题请说清当前卡点及下一步。',
].join(' ');

export const firstSetupHtml = `<section class="panel device-onboarding" id="mac-first-setup" aria-labelledby="mac-setup-title">
        <div class="panel-heading">
          <h2 id="mac-setup-title">接入 Mac 或新手机</h2>
          <button class="button" id="copy-mac-setup" type="button">复制给 Codex</button>
        </div>
        <div class="device-onboarding-content">
          <div class="device-onboarding-mode">
            <label for="mac-setup-kind">接入方式</label>
            <select id="mac-setup-kind">
              <option value="general">自动识别设备</option>
              <option value="ios">首次接入 iPhone</option>
            </select>
          </div>
          <p id="mac-setup-ios-note" class="subline" hidden>用数据线接上 iPhone 并解锁。若出现「信任此电脑」或 XCTest 授权，请在手机上确认。</p>
          <label for="mac-setup-prompt">把这段话粘贴到连接手机的 Mac 上的 Codex。</label>
          <textarea id="mac-setup-prompt" rows="3" readonly spellcheck="false"></textarea>
          <div class="device-onboarding-copy">
            <a id="mac-setup-guide" href="${teamSetupGuideUrl}">查看接入说明</a>
            <p id="mac-setup-status" role="status"></p>
          </div>
          <details id="mac-runner-installer">
            <summary>下载或更新 Mac Runner</summary>
            <div class="device-onboarding-content">
              <p>在连接测试手机的 Mac 上打开「关于本机」查看芯片。按架构获取团队发布的安装包。</p>
              <ul>
                <li>Apple 芯片（M 系列） · <span data-runner-release="arm64" role="status"></span></li>
                <li>Intel 处理器 · <span data-runner-release="amd64" role="status"></span></li>
              </ul>
              <details id="mac-preview-help" hidden>
                <summary>Mac 提示无法验证开发者？</summary>
                <p>团队内部版未经 Apple 公证。请确认安装包来自已登录的团队后台，版本与上方一致。双击后如果提示无法验证开发者，请到「系统设置 → 隐私与安全性」，为这个安装包点「仍要打开」。</p>
                <p>如果没有这个按钮，或公司策略禁止安装，请联系维护人。</p>
              </details>
              <p>双击 .pkg 安装到当前用户。首次安装后打开一次「花火Harness」，或让本机 Codex 按接入说明启动。Mac 菜单栏可查看进度和待处理事项。升级请等当前用例结束后覆盖安装。</p>
            </div>
          </details>
        </div>
      </section>`;

export const deviceOnboardingHtml = String.raw`      <script>
        const installerGuide = document.getElementById('mac-runner-installer');
        const previewInstallerHelp = document.getElementById('mac-preview-help');
        let installerRequest = 0;
        installerGuide.addEventListener('toggle', () => {
          const requestId = ++installerRequest;
          if (!installerGuide.open) return;
          previewInstallerHelp.hidden = true;
          for (const item of installerGuide.querySelectorAll('[data-runner-release]')) {
            void showInstallerRelease(item, requestId);
          }
        });
        const releases = new Map();
        function releaseForMac(arch) {
          const cached = releases.get(arch);
          if (cached && cached.expires > Date.now()) return cached.request;
          const request = (async () => {
            const base = '${apiPrefix}/desktop/previews';
            const query = new URLSearchParams({ arch });
            const response = await fetch(base + '?' + query, { credentials: 'same-origin', cache: 'no-store' });
            if (response.status === 204) return null;
            if (!response.ok) throw new Error('下载信息暂时不可用');
            const release = await response.json();
            if (release.arch !== arch || !/^\d+\.\d+\.\d+$/.test(release.version)) throw new Error('无效版本');
            query.set('version', release.version);
            return { version: release.version, href: base + '/package?' + query };
          })();
          releases.set(arch, { request, expires: Date.now() + 60000 });
          return request;
        }
        async function showInstallerRelease(item, requestId) {
          item.textContent = '正在检查…';
          try {
            const release = await releaseForMac(item.dataset.runnerRelease);
            if (requestId !== installerRequest) return;
            if (!release) { item.textContent = '尚未发布'; return; }
            const link = document.createElement('a');
            link.href = release.href;
            link.textContent = '下载 ' + release.version + '（团队内部版）';
            item.replaceChildren(link);
            previewInstallerHelp.hidden = false;
          } catch {
            if (requestId === installerRequest) item.textContent = '暂时无法查询，请刷新后重试';
          }
        }
        const macSetupPrompt = document.getElementById('mac-setup-prompt');
        const setupKind = document.getElementById('mac-setup-kind');
        const iosSetupNote = document.getElementById('mac-setup-ios-note');
        const setupStatus = document.getElementById('mac-setup-status');
        function showMacSetupPrompt() {
          const firstIOS = setupKind.value === 'ios';
          iosSetupNote.hidden = !firstIOS;
          macSetupPrompt.value = (firstIOS ? ${JSON.stringify(firstIOSSetupPrompt)} : ${JSON.stringify(generalSetupPrompt)}) + '\n接入说明：${teamSetupGuideUrl}';
          setupStatus.textContent = '';
        }
        showMacSetupPrompt();
        setupKind.addEventListener('change', showMacSetupPrompt);
        document.getElementById('copy-mac-setup').addEventListener('click', async () => {
          const prompt = macSetupPrompt.value;
          try {
            await navigator.clipboard.writeText(prompt);
          } catch {
            if (prompt !== macSetupPrompt.value) return;
            macSetupPrompt.focus();
            macSetupPrompt.select();
            let copied = false;
            try { copied = document.execCommand('copy'); } catch { /* Clipboard access was denied. */ }
            if (!copied) {
              setupStatus.textContent = '提示词已选中，请按 ⌘C 复制。';
              return;
            }
            document.getElementById('copy-mac-setup').focus();
          }
          if (prompt === macSetupPrompt.value) setupStatus.textContent = '已复制，可粘贴到本机 Codex。';
        });
      </script>`;
