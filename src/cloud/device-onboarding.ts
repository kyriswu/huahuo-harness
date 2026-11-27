export const deviceOnboardingStyles = String.raw`
    .device-onboarding-intro { margin: 12px 20px; color: var(--muted); }
    .device-onboarding {
      margin: 12px 20px 20px;
      padding: 0;
      border: 1px solid var(--border, var(--line));
      border-radius: 8px;
      overflow-wrap: anywhere;
    }
    .device-onboarding summary { padding: 12px; cursor: pointer; }
    .device-onboarding-content { max-width: 800px; padding: 0 12px 12px; }
    .device-onboarding-content ol { margin: 0 0 16px; padding-inline-start: 24px; }
    .device-onboarding-content li + li { margin-top: 8px; }
    .device-onboarding-content label { display: block; margin: 0 0 4px; }
    .device-onboarding-content .help { margin-bottom: 4px; }
    .device-onboarding-content textarea {
      display: block;
      width: 100%;
      padding: 8px;
      font: inherit;
      resize: vertical;
    }
    .device-onboarding-copy, .device-onboarding-links {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px 12px;
      margin-top: 8px;
    }
    .device-onboarding-copy p { margin: 0; }
    @media (max-width: 640px) {
      .device-onboarding, .device-onboarding-intro { margin-inline: 12px; }
    }
`;

function renderPrompt(platform: 'android' | 'ios', help: string, prompt: string) {
  return String.raw`          <label for="${platform}-onboarding-prompt">请 AI 协助接入</label>
          <p class="help" id="${platform}-onboarding-prompt-help">${help}</p>
          <textarea id="${platform}-onboarding-prompt" rows="12" spellcheck="false" aria-describedby="${platform}-onboarding-prompt-help">${prompt}</textarea>
          <div class="device-onboarding-copy">
            <button class="button" id="${platform}-onboarding-copy" type="button" hidden>复制提示词</button>
            <p class="notice" id="${platform}-onboarding-copy-status" role="status"></p>
          </div>`;
}

const androidPrompt = `请协助我把一台安卓测试手机通过无线调试接入当前花火 Harness。
Mac 芯片 [Apple 芯片或 Intel]，macOS 版本 [填写]
手机品牌和型号 [填写]，Android 版本 [填写]
仓库 [当前 Harness 仓库的本地路径]，控制台 [已打开的 Harness 地址]

先检查现有工具。我允许你为这次接入安装缺少的 Node.js、ADB、Android SDK 和 Java，优先运行仓库中的 bash scripts/setup-mac-android.sh。请指导我允许终端或当前 AI 客户端访问 macOS 本地网络，并按手机型号开启开发者选项和无线调试。配对时用配对码弹窗的端口运行 adb pair，让我在终端输入配对码。连接时用无线调试主页的端口运行 adb connect。用 adb devices -l 确认手机状态为 device。

请使用团队提供的执行器配置，指导我在本机私有 .env 填写凭证。各终端加载 source .harness/mac-android.env 后分别启动 Appium 和执行器。请带我在控制台准备设备，发送「断言可见 accessibility id=验证码登录」做一次只读测试，并查看报告。`;

const iosPrompt = `请协助我把一台 iPhone 接入团队现有的花火 Harness。
Mac 芯片和 macOS 版本 [填写]，Xcode 版本 [知道就填]
iPhone 型号和 iOS 版本 [填写]，花火测试包的 Bundle ID [知道就填]
仓库 [当前 Harness 仓库的本地路径]，控制台 [已打开的 Harness 地址]

请先检查并复用支持这台 iPhone 的完整 Xcode，再在仓库运行 bash scripts/setup-mac-ios.sh 和 source .harness/mac-ios.env。请带我用 USB 连接解锁的 iPhone，在手机上确认信任，并在 Xcode 完成配对。带我打开开发者模式，重启后确认；如果「开发者」里显示 Enable UI Automation，也请告诉我如何开启。首次用 USB 验证，配对后如需无线且网络支持，再试同一 Wi-Fi。

请复用团队现有的 WebDriverAgent 开发签名和描述文件，必要时在本机私有 .env 配置 HARNESS_WDA_XCCONFIG 和 HARNESS_WDA_BUNDLE_ID。带我确认本轮花火测试包已装到手机上，将实际 Bundle ID 填入 HARNESS_IOS_APP_ID，并核对云端配置。请指导我在本机填入团队提供的 HARNESS_CLOUD_URL、HARNESS_NODE_ID 和 HARNESS_RUNNER_TOKEN。需要手机确认时请告诉我。

请在 Mac 的两个终端各自加载 source .harness/mac-ios.env，再分别运行 npm run appium 和 npm run runner。最后在团队控制台找到这台 iPhone，点击「准备设备」，等显示「可用」后，选一个已确认的 iOS 元素做只读可见性断言，看一次执行结果。`;

export const deviceOnboardingHtml = String.raw`      <p class="device-onboarding-intro">团队云端运行 Admin，管理用例、模型和报告。只用控制台时，在浏览器打开团队地址即可。连接真机的 Mac 只需准备本轮测试对应的工具。iPhone 使用 Xcode，Android 使用 Android SDK、ADB 和 JDK。</p>
      <details class="device-onboarding">
        <summary>接入安卓真机 · Mac 无线调试</summary>
        <div class="device-onboarding-content">
          <ol>
            <li><strong>准备 Mac。</strong> 在当前 Harness 仓库运行 <code>bash scripts/setup-mac-android.sh</code>，补齐 Node.js、ADB 等依赖，再运行 <code>source .harness/mac-android.env</code>。如果 macOS 提示本地网络访问，在「系统设置」→「隐私与安全性」→「本地网络」允许终端或负责执行命令的 AI 客户端。</li>
            <li><strong>配对手机。</strong> Android 11 或更新版本的手机与 Mac 连接同一个 Wi-Fi。首次通常在「关于手机」连续点击「版本号」来开启开发者选项，菜单有差异可让下方的 AI 按型号查。打开手机的「开发者选项」→「无线调试」→「使用配对码配对设备」。运行 <code>adb pair 配对IP:配对端口</code>，使用弹窗里的地址和端口，在终端输入弹窗里的配对码。</li>
            <li><strong>连接并检查。</strong> 回到手机的「无线调试」主页，使用主页显示的 IP 和连接端口运行 <code>adb connect 连接IP:连接端口</code>。运行 <code>adb devices -l</code>，确认目标手机的状态为 <code>device</code>。</li>
            <li><strong>启动执行器。</strong> 在仓库的私有 <code>.env</code> 配置团队提供的执行器令牌、节点 ID、云端地址及测试包信息。云端地址使用 <code>/admin</code> 前的控制台地址。打开两个终端，在仓库里分别加载 <code>source .harness/mac-android.env</code>，再各自运行 <code>npm run appium</code> 和 <code>npm run runner</code>。</li>
            <li><strong>准备设备并试跑。</strong> 连接控制台，在设备列表点击「准备设备」，按手机提示确认并等待状态变为「可用」。把手机停在花火「验证码登录」页，在「测试对话」选择该手机，发送 <code>断言可见 accessibility id=验证码登录</code> 做只读检查。完成后在批次列表查看报告。</li>
          </ol>
${renderPrompt('android', '补齐括号里的信息，再复制到能操作这台 Mac 的 AI 对话。配对码在终端输入，令牌填入本机配置。', androidPrompt)}
          <p class="device-onboarding-links">
            <a href="https://developer.android.com/tools/adb?hl=zh-CN#wireless-android11-command-line">Android 无线调试说明</a>
            <a href="https://support.apple.com/zh-hans/guide/mac-help/mchla4f49138/mac">macOS 本地网络权限说明</a>
          </p>
        </div>
      </details>
      <details class="device-onboarding">
        <summary>接入 iPhone 真机 · Mac USB / Wi-Fi</summary>
        <div class="device-onboarding-content">
          <ol>
            <li><strong>准备 Mac。</strong> 复用一套支持当前 iOS 版本的完整 Xcode。打开 Xcode，按提示完成首次配置。在 Harness 仓库运行 <code>bash scripts/setup-mac-ios.sh</code>，再运行 <code>source .harness/mac-ios.env</code>。</li>
            <li><strong>用 USB 信任并配对。</strong> 解锁 iPhone，用数据线连接 Mac，按手机提示信任这台电脑。在 Xcode 的 Device Hub（旧版为「窗口」→「设备与模拟器」）选中 iPhone，按提示配对。</li>
            <li><strong>开启手机开发者模式。</strong> 在 iPhone 打开「设置」→「隐私与安全性」→「开发者模式」，按提示重启并确认。如果「设置」→「开发者」里有「启用 UI 自动化」（Enable UI Automation），将它开启。先用 USB 确认 Xcode 可用。如需无线，把两台设备连到同一个可互通的 Wi-Fi，确认拔线后 Xcode 仍能看到手机；连不上时继续用 USB。</li>
            <li><strong>确认签名和测试包。</strong> 用团队现有的 Apple 开发签名和描述文件运行 WebDriverAgent。团队有独立的 <code>.xcconfig</code> 或 WDA Bundle ID 时，在本机私有 <code>.env</code> 分别配置 <code>HARNESS_WDA_XCCONFIG</code>（绝对路径）和 <code>HARNESS_WDA_BUNDLE_ID</code>。在 iPhone 上安装本轮花火测试包，将实际 Bundle ID 填入 <code>HARNESS_IOS_APP_ID</code>，并与团队云端的同名配置核对。</li>
            <li><strong>启动 Mac 执行器。</strong> 在私有 <code>.env</code> 配置团队提供的 <code>HARNESS_CLOUD_URL</code>（<code>/admin</code> 前的地址）、<code>HARNESS_NODE_ID</code> 和 <code>HARNESS_RUNNER_TOKEN</code>。在两个终端分别执行 <code>source .harness/mac-ios.env</code>，再各自运行 <code>npm run appium</code> 和 <code>npm run runner</code>。</li>
            <li><strong>回控制台试跑。</strong> 登录团队 Admin，在「设备」页找到这台 iPhone，点「准备设备」。首次可能需要在手机上确认提示。显示「可用」后，在「测试对话」选中这台 iPhone，用一个已确认的 iOS 元素做只读可见性断言，并查看执行结果。</li>
          </ol>
${renderPrompt('ios', '补齐括号里的信息，再复制到能操作这台 Mac 的 AI 对话。执行器令牌填入本机私有配置。', iosPrompt)}
          <p class="device-onboarding-links">
            <a href="https://developer.apple.com/documentation/xcode/managing-your-simulated-and-physical-devices-in-device-hub">Xcode 配对 iPhone</a>
            <a href="https://developer.apple.com/documentation/xcode/enabling-developer-mode-on-a-device">iPhone 开发者模式</a>
            <a href="https://appium.github.io/appium-xcuitest-driver/latest/getting-started/device-setup/#real-devices">Appium iOS 真机准备</a>
          </p>
        </div>
      </details>
      <script>
        for (const guide of document.querySelectorAll('.device-onboarding')) {
          const prompt = guide.querySelector('textarea');
          const button = guide.querySelector('button');
          const status = guide.querySelector('[role="status"]');
          button.hidden = false;
          prompt.addEventListener('input', () => { status.textContent = ''; });
          button.addEventListener('click', async () => {
            try {
              await navigator.clipboard.writeText(prompt.value);
              status.textContent = '已复制提示词。';
            } catch {
              prompt.focus();
              prompt.select();
              status.textContent = '已选中提示词，请用浏览器的复制快捷键。';
            }
          });
        }
      </script>`;
