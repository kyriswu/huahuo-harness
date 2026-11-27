export const androidOnboardingStyles = String.raw`
    .android-onboarding {
      margin: 12px 20px 20px;
      padding: 0;
      border: 1px solid var(--border, var(--line));
      border-radius: 8px;
      overflow-wrap: anywhere;
    }
    .android-onboarding summary { padding: 12px; cursor: pointer; }
    .android-onboarding-content { max-width: 800px; padding: 0 12px 12px; }
    .android-onboarding-content ol { margin: 0 0 16px; padding-inline-start: 24px; }
    .android-onboarding-content li + li { margin-top: 8px; }
    .android-onboarding-content label { display: block; margin: 0 0 4px; }
    .android-onboarding-content .help { margin-bottom: 4px; }
    .android-onboarding-content textarea {
      display: block;
      width: 100%;
      padding: 8px;
      font: inherit;
      resize: vertical;
    }
    .android-onboarding-copy, .android-onboarding-links {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px 12px;
      margin-top: 8px;
    }
    .android-onboarding-copy p { margin: 0; }
    @media (max-width: 640px) {
      .android-onboarding { margin-inline: 12px; }
    }
`;

export const androidOnboardingHtml = String.raw`      <details class="android-onboarding">
        <summary>接入安卓真机 · Mac 无线调试</summary>
        <div class="android-onboarding-content">
          <ol>
            <li><strong>准备 Mac。</strong> 在当前 Harness 仓库运行 <code>bash scripts/setup-mac-android.sh</code>，补齐 Node.js、ADB 等依赖，再运行 <code>source .harness/mac-android.env</code>。如果 macOS 提示本地网络访问，在「系统设置」→「隐私与安全性」→「本地网络」允许终端或负责执行命令的 AI 客户端。</li>
            <li><strong>配对手机。</strong> Android 11 或更新版本的手机与 Mac 连接同一个 Wi-Fi。首次通常在「关于手机」连续点击「版本号」来开启开发者选项，菜单有差异可让下方的 AI 按型号查。打开手机的「开发者选项」→「无线调试」→「使用配对码配对设备」。运行 <code>adb pair 配对IP:配对端口</code>，使用弹窗里的地址和端口，在终端输入弹窗里的配对码。</li>
            <li><strong>连接并检查。</strong> 回到手机的「无线调试」主页，使用主页显示的 IP 和连接端口运行 <code>adb connect 连接IP:连接端口</code>。运行 <code>adb devices -l</code>，确认目标手机的状态为 <code>device</code>。</li>
            <li><strong>启动执行器。</strong> 在仓库的私有 <code>.env</code> 配置团队提供的执行器令牌、节点 ID、云端地址及测试包信息。云端地址使用 <code>/admin</code> 前的控制台地址。打开两个终端，在仓库里分别加载 <code>source .harness/mac-android.env</code>，再各自运行 <code>npm run appium</code> 和 <code>npm run runner</code>。</li>
            <li><strong>准备设备并试跑。</strong> 连接控制台，在设备列表点击「准备设备」，按手机提示确认并等待状态变为「可用」。把手机停在花火「验证码登录」页，在「测试对话」选择该手机，发送 <code>断言可见 accessibility id=验证码登录</code> 做只读检查。完成后在批次列表查看报告。</li>
          </ol>
          <label for="android-onboarding-prompt">请 AI 协助接入</label>
          <p class="help" id="android-onboarding-prompt-help">补齐括号里的信息，再复制到能操作这台 Mac 的 AI 对话。配对码在终端输入，令牌填入本机配置。</p>
          <textarea id="android-onboarding-prompt" rows="12" spellcheck="false" aria-describedby="android-onboarding-prompt-help">请协助我把一台安卓测试手机通过无线调试接入当前花火 Harness。
Mac 芯片 [Apple 芯片或 Intel]，macOS 版本 [填写]
手机品牌和型号 [填写]，Android 版本 [填写]
仓库 [当前 Harness 仓库的本地路径]，控制台 [已打开的 Harness 地址]

先检查现有工具。我允许你为这次接入安装缺少的 Node.js、ADB、Android SDK 和 Java，优先运行仓库中的 bash scripts/setup-mac-android.sh。请指导我允许终端或当前 AI 客户端访问 macOS 本地网络，并按手机型号开启开发者选项和无线调试。配对时用配对码弹窗的端口运行 adb pair，让我在终端输入配对码。连接时用无线调试主页的端口运行 adb connect。用 adb devices -l 确认手机状态为 device。

请使用团队提供的执行器配置，指导我在本机私有 .env 填写凭证。各终端加载 source .harness/mac-android.env 后分别启动 Appium 和执行器。请带我在控制台准备设备，发送「断言可见 accessibility id=验证码登录」做一次只读测试，并查看报告。</textarea>
          <div class="android-onboarding-copy">
            <button class="button" id="android-onboarding-copy" type="button" hidden>复制提示词</button>
            <p class="notice" id="android-onboarding-copy-status" role="status"></p>
          </div>
          <p class="android-onboarding-links">
            <a href="https://developer.android.com/tools/adb?hl=zh-CN#wireless-android11-command-line">Android 无线调试说明</a>
            <a href="https://support.apple.com/zh-hans/guide/mac-help/mchla4f49138/mac">macOS 本地网络权限说明</a>
          </p>
        </div>
      </details>
      <script>
        (() => {
          const prompt = document.getElementById('android-onboarding-prompt');
          const button = document.getElementById('android-onboarding-copy');
          const status = document.getElementById('android-onboarding-copy-status');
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
        })();
      </script>`;
