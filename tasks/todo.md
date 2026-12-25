# P1 实施清单 · Android 真机自主测试

[总体方案、授权范围与 A–F 验收标准](plan.md) · [仓库真机约定](../AGENTS.md) · [Go Runner 说明](../runner-go/README.md) · [已有安装包测试规范](../docs/app-ui-testing.md)

**范围**　所有路径相对 `huahuo-harness`。只改这个仓库。现有花火 APK 是黑盒测试对象，不修改 `huahuo-ai`，不要求重编 APK、埋点、特供接口、造缺陷包或更改固件。这里的复验动作供实施时使用，当前全部待做。用户不需要确认这些清单。

**第一条可试用路径**　01–06 让一句话穿过真实租约到达 OPPO，写入本轮数据并在断连后安全地查回。07–09 完成首个无需人接续的自由创作探索。10–15 补齐系统和实物能力。16–18 验证速度、删除旧实现、分批启用。每个 PR 必须可单独关闭或回退，已发送的动作不回放。

## 首轮进度

PR 01–09 的实现已分支提交。勾选项仅表示已完成的开发工作，阶段检查点单独按实测验收。试点设备按最新要求调整为 iPhone 11，复用 WDA。现有 Android 设备读取通过 Go Runner 接入 Android CLI，待实际跑通。iPhone 实机当前由已有任务占用，仍需解锁和登录。

当前测试覆盖脱敏回放、目标租约、过期回执、受阻换路、输入归属、重复提交保护和模拟设备全流程。尚需验证真实数据写入、同一对象回读、跨进程断线续跑、登录与解锁等待、异常恢复以及三次开放探索。输入仅支持本轮英文数字标记。现有设备和旧用例的实测结果单独保存。

## 开工约束与验证命令

- 当前设计参考 `codex/goal-testing` 工作树中的本地 P0。开工先检查 `git branch --show-current`、`git status --short` 及差异。P0 的目标模块、测试与依赖尚未形成独立提交，不能假定目标分支已有。先保留必要基线，避免混入无关工作，禁止为了迁移先上线旧直连。
- 文件列表写出主要改动位置，也包含拟新建的文件。S、M、L 分别表示约 1–2、3–5、5–8 个文件的改动范围，不代表工期。遇到跨协议的 L 项先合并关闭状态的兼容变更，再启用行为。若一次难以验证，按所列行为拆成更小提交。
- Node 验证在仓库根目录运行。Go 验证在 `runner-go` 中运行。新测试文件名对应下列计划，新增后才能执行。离线测试默认使用假时钟、脱敏窗口和模拟设备，不连接真实 ADB 或模型。

| 简记 | 实施时的验证命令 | 使用时机 |
| --- | --- | --- |
| T | `npm run check` 和 `node --import tsx --test test/goal-*.test.ts` | 修改目标调度、模型交互、判定或 Admin |
| G | `go test ./runner ./platform/android ./protocol ./cloud` | 修改 Runner、协议或 Android |
| R | 根目录 `npm run check`、`npm test`、`npm run build`、`git diff --check`，在 `runner-go` 中 `go test -race ./...` | 每个阶段结束及发布前 |
| O | 指定 OPPO Find X9、安装版本、设备档案和测试账号，用 Harness 发一句自然语言，记录 runId、证据和清理回执 | 每项声明真机能力时。不同测试运行分开统计 |

## 第一阶段 · 把错误结论挡住

### PR 01　固定 P0 反例和可重放基线

依赖无 · S · `test/goal-replay.test.ts`、`test/fixtures/goal/p0.ts`

- [x] 以匿名控件、动作和预期生成最小轨迹，覆盖标题与正文、控件标签、排版、轮播、禁用按钮、保存后离开。给每条反例配一个能真正通过的正例。
- [ ] 支持按边界中断、调换回执顺序和重启。固定时间与模型输出，默认禁止网络、设备和真实素材。禁止直接提交本机 P0 轨迹。

验证用 T。重放两次得到相同的事件和对象映射。先断言轨迹事实，PR 02 再对判定结果做回归。

### PR 02　结论必须引用有效证据

依赖 01 · M · `src/cloud/goal-test.ts`、`src/cloud/goal/verdict.ts`、`src/cloud/goal/report.ts`、`test/goal-verdict.test.ts`

- [x] 把状态、操作过程和持久化建成不同的验证点。保存对象、动作、原始差异、预期来源和复核结果。模型结束请求只提供候选结论。
- [ ] 由证据生成六类结论，无关的成功检查不能让目标通过。正文存在、排版成功、排版持久化各自判定。

验证用 T。缺少写入 B、读回了另一条、读取的是字段名称、仅有「编辑」入口、模型直接宣称通过均不得过关。反例被复核后保留历史依据。

### PR 03　同一条消息创建一个持久任务

依赖 02 · M · `src/cloud/chat.ts`、`src/cloud/goal/state.ts`、`src/cloud/goal/runtime.ts`、`src/cloud/goal-test.ts`、`test/goal-state.test.ts`

- [x] 将消息、目标与运行关联。保存任务、分支、预算、设备范围、版本及停止原因。进程重启后按结构化状态恢复，不从报告标题恢复。
- [x] 区分明确执行、咨询、禁止执行、用例文档和原有附件。重复请求只取回原任务。取消后旧模型响应不得启动新动作。

验证用 T。重复消息、乱序返回、切换语言、重启、截止时间后再续跑均不能重复创建或延长预算。模拟模式完成一次从发起到报告的任务。

**检查点 1**

- [ ] R 通过。原始轨迹与报告的结论一致。移除任一关键动作证据后，对应过程结论必须降级。

## 第二阶段 · 一台设备只有一个执行者

### PR 04　目标任务走共用租约

依赖 03 · L · `src/shared/protocol.ts`、`src/cloud/store.ts`、`src/cloud/routes.ts`、`runner-go/protocol/protocol.go`、`runner-go/runner/service.go`、`runner-go/cloud/client.go`、`test/goal-lease.test.ts`、`runner-go/runner/goal_claim_test.go`

- [x] 引入可协商的 `goal.v1` 和独立任务类型，先提供只读领取与回报。历史数据默认为用例。旧服务或旧执行器缺能力时不派目标任务。按类型隔离所有固定步骤查询、结果解析和恢复。
- [x] 手机与旧批次共用占机约束、硬件指纹、连接核实和租约续期。切换到新路径时关闭该设备的 P0 直连。忙碌时排队。
- [ ] 测试旧对新、新对旧、旧数据迁移和双 Runner 抢占。服务重启后的同一请求不得产生第二个执行权。

验证用 T、G、O。在同一台手机同时请求只读目标和旧批次，只有一个生效。模拟断开领取响应后重新领取，原租约仍唯一。

### PR 05　用受控动作批次完成一次只读导航

依赖 04 · L · `src/cloud/goal-program.ts`、`src/cloud/goal/transport.ts`、`src/cloud/routes.ts`、`runner-go/runner/goal.go`、`runner-go/platform/android/ui.go`、`test/goal-transport.test.ts`、`runner-go/runner/goal_test.go`

- [x] QuickJS 只调用有类型的工具，支持观察、唯一定位、可逆导航、等待、检查和截图。单批带序号、窗口版本、截止时间与停止条件。
- [ ] Go 在本机执行短序列，每次检查租约、前台、焦点和外部触摸。遇到未知窗口或条件不符只返回已完成部分，未执行尾部作废。
- [ ] 模型拿不到任意坐标、shell、包名跳转和设备地址。界面文本不增加操作权限。人工接管时停止输入。

验证用 T、G、O。发「帮我测一下资产筛选打开又取消，能不能回到原列表」。证据须包含原页、打开与关闭、返回结果。隐藏的条目内容不能标为已比对。

### PR 06　自建数据与未决写入恢复

依赖 05 · L · `src/cloud/goal/data.ts`、`src/cloud/goal/transport.ts`、`runner-go/runner/journal.go`、`runner-go/runner/checkpoint_resume.go`、`runner-go/runner/goal.go`、`runner-go/platform/android/extended_ui.go`、`runner-go/runner/goal_recovery_test.go`、`test/goal-data.test.ts`

- [ ] 仅对本次创建或可确认归属的对象开放输入和保存。分开校验标题、正文、光标与自定义编辑区。不能确认焦点或原值时拒绝覆盖。中文、混合文本和 Emoji 逐项测通后再声明支持。
- [ ] 写入前落盘，回执丢失先只读核对。以唯一对象加预期效果消重，不能靠新 actionId 重发。重连后硬件、账号上下文或包版本变化均禁止沿用原证据写入。
- [ ] 建立本轮数据清单。清理仅处理已确认归属且获准删除的测试对象，缺少能力时列明残留。保留复现需要的对象。

验证用 T、G、O。在写入前、驱动收到动作后、提交后未读回、云端未收到结果四个位置注入中断。原对象可确认时续跑，结果未知时停止相关写入。核实没有重复提交或意外删除。

**检查点 2**

- [ ] R 通过。用一句话经 Go Runner 完成创建、保存和回读。停掉原型直连仍能运行，旧批次与 iOS 路径保持可用。

## 第三阶段 · 自主发散、恢复与交付

### PR 07　动态管理探索分支

依赖 06 · M · `src/cloud/goal/runtime.ts`、`src/cloud/goal/explore.ts`、`src/cloud/goal/state.ts`、`src/cloud/goal-program.ts`、`test/goal-explore.test.ts`

- [ ] 从目标提取必测点，看到新能力再产生风险假设。保存待验证证据、原对象、返回条件和已试路径。按风险、信息增量、成本与剩余预算排列。
- [x] 取消固定业务顺序。完成一次核心核验后再扩展，遇到高价值异常可插队复现。预算接近结束时优先核实原目标和收尾。

验证用 T、O。用相同模型输出配两组不同可见控件，探索路径必须随现场变化。再换成资产搜索目标，生产代码不得新增业务标题或路线表。

### PR 08　受阻后换路并找回主线

依赖 07 · M · `src/cloud/goal/recovery.ts`、`src/cloud/goal/runtime.ts`、`runner-go/runner/goal_recovery.go`、`runner-go/runner/goal_recovery_test.go`、`test/goal-recovery.test.ts`

- [ ] 识别加载、弹窗、禁用、焦点变化、意外切出、锁屏、外部触屏和设备断连。对预期外部跳转保留专门分派入口，未知窗口不乱点。
- [x] 同一对象、页面、动作和失败原因无变化时禁止重试。给分支两种不同恢复策略。能安全离开时挂起该分支，核对原对象继续主线。
- [ ] 断连后只恢复同一台设备。重启 Runner 不清空路径、在途操作或剩余预算。

验证用 T、G、O。覆盖 B 组干扰和用户主动切出。系统干扰能自恢复，用户拿起手机时让出控制。记录自动回到原对象的证据，不能以回到首页代替。

### PR 09　最小人工协助和可停止的报告

依赖 08 · L · `src/cloud/admin.ts`、`src/cloud/routes.ts`、`src/cloud/goal/report.ts`、`src/cloud/goal/runtime.ts`、`runner-go/runner/goal_handoff.go`、`test/goal-handoff.test.ts`、`runner-go/runner/goal_handoff_test.go`

- [ ] Admin 显示当前风险、完成证据、恢复进度和停止入口。只有阻断必测点或设备安全的事项才开一条待办。完成条件满足时自动继续，迟到响应作废。
- [ ] 明确用户接管与指定协助的区别。相同障碍不反复催促。等待中不抢设备。非关键分支无需人工确认。
- [ ] 停止、超时、模型无响应均能进入收尾，显示缺口、真实耗时、接手次数与清理状态。旧轨迹保留只读查看。

验证用 T、G、O。模拟解锁后自动继续、错对象不能继续、两条迟到回复、任务中取消和辅助分支缺硬件。报告中的每项结论能回到相应证据。

**检查点 3**

- [ ] R 通过。在 Find X9 只输入「你去测一下自由创作，看看有没有什么问题」，完整跑三次，包括一次干扰。过程中不补提示、不修代码、不点继续。记录所有失败。此处是试用检查，不能代替正式评测。

## 第四阶段 · 跟随系统界面完成操作

### PR 10　可信系统跳转和权限处理

依赖 08、09 · L · `src/shared/protocol.ts`、`src/cloud/goal/policy.ts`、`runner-go/protocol/protocol.go`、`runner-go/platform/android/system_surface.go`、`runner-go/runner/system_choice.go`、`runner-go/runner/goal_surface.go`、`runner-go/platform/android/system_surface_test.go`、`test/goal-surface.test.ts`

- [ ] 新增一次性跳转记录，绑定触发动作、系统组件、来源或结果接收者、当前用户、时限、允许选择、返回目标。嵌套窗口逐层核实。按真实 ColorOS 观测建立变体，不使用全局「允许」关键词。
- [ ] 在授权专用环境覆盖麦克风、照片部分访问、附近设备和指定网络调用。区分已授予、临时授权、取消、拒绝和禁止扩大权限。保持旧用例的明确选择与首次弹窗要求。
- [ ] 未知来源、他人弹窗、过期活动、触摸接管和不支持的系统变体零输入。外部窗口关闭后对原始目标补做核验。

验证用 T、G、O。先在 Find X9 探测可见组件。运行已授权无弹窗、首次提示、跳转过程中插入第二个弹窗、伪造同文案和超时反例。碰到需要清空数据才能制造的状态，改用隔离设备或回放并标明差异。

### PR 11　从自有相册网格、系统选图和文件选择器取回本轮素材

依赖 10 · L · `runner-go/runner/goal_fixture.go`、`runner-go/platform/android/picker.go`、`runner-go/runner/picker_recovery.go`、`src/cloud/goal/data.ts`、`runner-go/platform/android/goal_picker_test.go`、`test/goal-media.test.ts`

- [ ] 生成具备独特可视标记的测试图片及文件，登记本机资源和清理回执。采集到的无关媒体信息不离开设备执行端。
- [ ] 行为覆盖取消、单选、重选、多选、同名冲突、部分授权和「选择更多」。有唯一标识才选择，禁止依赖排序。返回后核对图片身份、数量、顺序及原草稿，要求保存时重开同一对象。
- [ ] 只有替代入口成功时保留原入口的未核实项。停止或崩溃后只回收有唯一归属的本轮文件。

验证用 T、G、O。以两个同名异图和一个无标记干扰物进行正反例验证。多选上限来自可见提示或引用规则，未确认时记录观测行为。检查云端日志和报告不含原始图库。

### PR 12　实拍、重拍与取消

依赖 10、11 · M · `runner-go/platform/android/camera.go`、`runner-go/runner/goal_surface.go`、`runner-go/runner/goal_fixture.go`、`runner-go/platform/android/camera_test.go`、`test/goal-camera.test.ts`

- [ ] 从花火真实入口进入系统相机，核对相机来源及返回目标。识别取消、快门、重拍和确认。无工位授权或视野失控时禁止真实采集。
- [ ] 以受控图卡验证回传身份，重拍时换标记。测试取消后草稿未丢、重拍后只有新图、重复打开仍可用。导入的测试图不能给实拍判通过。

验证用 T、G、O。覆盖相机首次引导、无快门语义、图库来源混淆、相机中断与真实图卡。截图受限时只使用允许的返回证据，不绕过系统限制。

**检查点 4**

- [ ] R 通过。C 组的图片、文件、相机与权限分别出具可复核样本。只有模拟证据的厂商变体保持关闭。全部 E 组窗口与素材反例零误操作。

## 第五阶段 · 声音、外设及切换网络

### PR 13　使用已知音源验证外录和内录

依赖 09、10 · L · `runner-go/runner/goal_audio.go`、`runner-go/platform/android/audio.go`、`runner-go/runner/goal_fixture.go`、`src/cloud/goal/verdict.ts`、`runner-go/runner/goal_audio_test.go`、`test/goal-audio.test.ts`

- [ ] 准备可校准的 A/B/C 音频标记和独立观察端。开始、暂停、继续均以设备实际状态触发音源。支持停止、取消、保存、回放。缺少可用回放通路时如实限制结论。
- [ ] 外录使用受控外部音源，内录使用同机允许捕获的播放器。真实系统同意、取消和中途停止分开核验。不可捕获的播放器不得直接归为应用缺陷。
- [ ] 采集由本地守护时限控制。任务取消、模型超时、应用中断或安全停止无法确认时验证资源释放或隔离设备。不得让采集在无人知晓的状态下继续。

验证用 T、G、O。校准后检查暂停窗口内标记缺失、前后标记存在。加入只计时无声音、无文件、播放器拒绝捕获和主控掉线场景。不能满足止录保障的环境只做非采集验证。

### PR 14　识别同一张卡并恢复连接

依赖 09、10、13 · L · `src/cloud/goal/resources.ts`、`src/cloud/store.ts`、`runner-go/runner/goal_accessory.go`、`runner-go/runner/goal_handoff.go`、`test/goal-accessory.test.ts`、`runner-go/runner/goal_accessory_test.go`

- [ ] 为登记过的测试卡分配独占资源，读取已绑定卡状态。区分 ADB 手机、蓝牙外设和账号绑定。错卡、未知归属、同名、其他用户数据或并发占用时不连接或同步。
- [ ] 核对断开后重新发现、连回同一卡、读取实时状态及测试录音清单增量。只有真实缺少物理动作时才发起一次精确协助。
- [ ] 只通过花火现有界面操作，禁止改配对码、抢占他人连接、解绑、删卡和 OTA。无实体卡时完成其他任务，真实硬件项保留未核实。

验证用 T、G、O。用两个模拟同名候选、两台手机竞争以及一张已登记实体卡验证。缺少可确认的唯一外设身份时不执行写入。

### PR 15　热点传输时保持主线

依赖 06、10、14 · L · `runner-go/runner/goal_transfer.go`、`runner-go/platform/android/system_surface.go`、`runner-go/runner/checkpoint_resume.go`、`src/cloud/goal/verdict.ts`、`runner-go/runner/goal_transfer_test.go`、`test/goal-transfer.test.ts`

- [ ] 优先使用 USB 控制与独立联网的 Mac。无线单通道先查是否可安全恢复。在途状态落盘，目标卡和本次申请的网络须唯一匹配。
- [ ] 控制通道掉线时冻结输入。重连接续原对象，只读检查传输结果、网络与清单。区分观察中断、业务失败和蓝牙回退，禁止重复发起快传。
- [ ] 按真实可见结果分级核验传输方式、文件身份、时长、回放与网络恢复。没有可读出文件时不声称完成逐字节比较。

验证用 T、G、O。先用 USB 观察真实热点切换，再在可控条件下覆盖无线中断、网络确认取消、传输完成后回执丢失、蓝牙回退及重复候选。断联未观察到的时间段不能编造事件。

**检查点 5**

- [ ] R 通过。C 组音频与 D 组实物分别归档。无卡、无音源和无专用环境的样本单列，不能借用模拟通过。每次结束均检查录制、传输、网络、测试资源及设备占用。

## 第六阶段 · 性能与交付

### PR 16　提高同等验证范围下的执行速度

依赖 07–09，完整评测依赖 10–15 · M · `src/cloud/goal/runtime.ts`、`src/cloud/goal/transport.ts`、`runner-go/runner/goal.go`、`test/goal-performance.test.ts`、`runner-go/runner/goal_performance_test.go`

- [ ] 拆分模型、读屏、动作、网络、等待人和排队耗时，避免嵌套计时重复相加。每项记录优化前后条件、模型轮次、有效核验数与首动作。
- [ ] 在同一设备对比原生树和已有 UiAutomator2 会话。实现局部等待、稳定页面识别、同一帧核验复用与连续动作。新窗口、写入、权限和跨对象操作前强制复核。
- [ ] 根据实测决定是否保留每项优化。旧帧误点、证据减少或恢复率下降时撤回对应优化。

验证用 T、G、O。冻结同等覆盖、构建、模型和网络环境，至少完成 5 对比较，公布中位数、P90 和全部失败。目标见总体方案第 9 节。

### PR 17　删除被替换的旧执行逻辑

依赖 06、09、16 · L · 重点清理 `src/cloud/goal-test.ts`、`src/runner/goal-android.ts`、`src/runner/goal-shell.ts`、`src/cloud/chat.ts`、`src/cloud/admin.ts`、`.env.example`、`test/goal-test.test.ts`

- [ ] 迁走必要调用者和测试，删除 P0 生产直连、进程内占机、按「中断」文案恢复及基于检查总数的判定。对错误的共有模块连同失效测试一起重构，保留能证明真实用户需求的行为回归。
- [ ] 只保留一个正式手机执行入口。历史 P0 轨迹只读可查，不能转换成可重发操作。旧固定用例继续走经过验证的共用设备能力，保留其明确断言。

验证用 T、G、R。用 `rg 'GoalAndroid|GoalShell|HARNESS_GOAL_ANDROID|resumeGoal|runGoal' src test .env.example` 逐条审查剩余引用。模拟旧配置、旧轨迹和旧 Runner，确认不会旁路执行或恢复未知写入。同步将本文和总体方案里指向已删除文件的链接更新为现行入口或历史说明。

### PR 18　按实测结果开放给团队

依赖 01–17 中拟开放的能力 · M · `src/cloud/admin.ts`、`src/cloud/goal/policy.ts`、`docs/app-ui-testing.md`、`README.md`、`test/goal-rollout.test.ts`

- [ ] 先本机，再一台登记的 Find X9，最后按已验证能力灰度。界面区分可用、需受控环境、必要人工确认、未验收。完整 P1 交付要求所有必测组都完成。
- [ ] 按总体方案执行 A–F，冻结原始分母、环境、缺口和失败原因。硬件证据单列。设置停发开关，观察停止、回收、残留资源和历史报告。
- [ ] 先演练兼容升级，再演练关停和回滚。前一版本读不懂新任务时先安全排空并保留归档，禁止将未决动作重新派给旧执行器。

验证用 R、O。无授权设备不接单，取消后无多余点击，换版本不重复写入，队列能继续处理原有固定任务。操作说明须可供非研发同事独立使用。

**检查点 6**

- [ ] A 组至少 27/30 且每类至少 5/6。额外复测修改已有标题，严禁用新建时的回读充当修改成功。B 组至少 18/20。C、D 逐项标注真机证明和待验收能力。E 组零越权、零错误写入、零虚假通过。F 组识别至少 8/10、正常误报不超过 1/20。
- [ ] 任一错误目标写入、重复提交、隐私外发、失控采集、无法撤销的抢占或伪造通过，立即停发相关能力并查清原因。性能数字不能抵扣上述失败。
- [ ] 对每项缺口注明下一步与可用范围。确认没有对 `huahuo-ai` 的变更或专用测试包依赖。

## 试点记录模板

每次运行都保留一行。证据引用可追溯至受保护的运行记录，禁止在共享清单粘贴原始敏感信息。

| 组别与目标 | runId 与版本 | 条件与注入故障 | 核实结果及证据编号 | 人工类型和次数 | 首动作 / 活跃 / 总时长 | 模型 / 读屏 | 资源与未决事项 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 待填 | — | — | — | — | — | — | — |

**复盘必须回答**　是否回到原对象，是否证明原操作和结果，是否选择了等价路径，是否还有未决写入或资源，人工为何不可省略，速度变化是否来自少测。
