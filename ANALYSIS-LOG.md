# 分析日志

## 2026-12-07：修复自动启动服务附加被拒绝

- LaunchAgent 仍运行，但反复出现 `unable to access process ... from the current user account`。旧 daemon PID 32282 自 11 月 29 日运行，复用 helper PID 32289；其执行文件位于 `~/.Trash/.frida/frida-43c7cd197ad8d69e4b84fafc24170225/frida-helper`，检查时路径已经不存在，lsof 仍显示进程映射该文件。taskgated 同时反复记录 UNIX error 2（文件不存在）。系统仍为 26B123、SIP disabled，未修改系统防护或原应用签名。
- 通过 iTerm 专用会话重建后台后，同一个镜像 PID 35197 成功附加，收到 `touch-conversion-enabled` 和 `touch-service-encoding-completed`。结论：此次拒绝与已被清理的旧 Frida helper 有关，并非需要新增系统权限。Frida 17.1.5 本身使用废纸篓目录保存 helper；新 helper 仍会使用该目录，未升级共享 Frida 环境。
- `touch-daemon.py` 增加连续 3 次 PermissionDeniedError 后等待 15 秒、以 75 退出，由既有 KeepAlive 自动重建 host/helper，避免永久复用失效 helper；启动日志增加时间。隔离的错误注入验证确认三次拒绝后等待序列为 3/3/15 秒、退出码为 75；未删除运行中的新 helper 来制造故障。
- `touch-agent.sh` 修复 bootout 尚未完成就 bootstrap 导致 `Operation already in progress` 的竞态：已加载服务使用 kickstart，restart 使用 kickstart -k；未加载才 bootstrap。status 仅显示顶层状态，避免混入 coalition 的 active。Shell 与 Python 语法检查通过。
- 部署新后台期间，已附加的镜像在脱离/重新附加时于 05:52:17 以信号 10（SIGBUS）退出，与此前记录的 Frida 脱离风险一致；不能承诺在已附加时重启 host 不影响镜像。经 iTerm 调用 open 恢复镜像，后台自动等待进程成熟并附加 PID 38067，触摸服务 `0x2bd8` 编码完成。未反复重启镜像。
- 用户复测确认触摸拖动“已恢复”。最终后台 PID 37782，镜像 PID 38067。日志：`~/Library/Logs/iphone-mirroring-touch.log`。未修改本来已有工作区改动的 `observe-input.js`。
- 上游依据：Frida 17.9.4 发布说明明确说明 Darwin helper 临时文件曾放在 `~/.Trash`，后改为 Caches：https://frida.re/news/2026/05/02/frida-17-9-4-released/ 。本轮保留已验证的 17.1.5。

## 2026-11-29：定位远端不重建根因、打通直接触摸拖动并优化热路径性能

- 核对转换后事件与 Report 09：单指 `down -> move -> up` 生命周期与 58 字节 Report 09 载荷本身基本正确；纠正了此前对 `DigitizerFilter` 返回数组 `+24`（`+0x18`）的误判——该处实为 Swift `ContiguousArrayStorage.capacityAndFlags = 2`（容量 1），并非报告的设备 ID。
- 通过 hook `ContinuityMirroringSession.sendHIDReport` 读取 `x0`（`EventReportSenderID`）前 32 字节证实：悬停（19 字节 `0x13`）与滚轮（21 字节 `0x07`）发往物理鼠标 `0x100166ff1`，转换后的 58 字节 Report 09 已全部到达最终发送函数并绑定 `serviceID = 2`。
- 反汇编本机 `UniversalHID.framework` 确认远端未生效的两重根因：
  1. `HIDVirtualServicePool.updateInputDevices`（`0x236578DB4` / `0x2365790F8`）按 `EventReportSenderID` 查表，若 `serviceID` 已存在则直接复用旧 `HIDVirtualService`，不会按新属性重建。
  2. `HIDVirtualService` 配置 `DigitizerGesture`（`0x2365773A4`–`0x2365774AC`）时以 `dispatchPointerEvents = (primaryUsagePair != (13, 4))` 决定行为；旧服务 `2` 建连时为 Mouse `(1, 2)`，其 `DigitizerGesture` 始终处于 `dispatchPointerEvents = true`（将 `DigitizerEvent` 包进 `PointerEvent` 派发）。
- 直接把事件层 `senderID` 改为 `0x200` 会导致本机服务缓存未命中、`lookUpServiceInfo(0x200)` 返回 `nil` 而丢弃报告。改为本机层保留 `senderID = 2`，仅在两个外发边界（`HIDServiceProperties.encode(to:)` 与 `ContinuityMirroringSession.sendHIDReport`）统一改写为全新 `serviceID`（初测 `0x201`，优化后 `0x202`），实测 iPhone 端开始响应按住跟手拖动。
- 解决拖动不丝滑与滚轮发涩：从 `evidence/send-audit.log` 测得调试版拖动帧间隔达 92–268ms（4–10 FPS），系热路径高频拦截 `IOHIDEventGetIntegerValue`、三个 `Filter`、`Process.findModuleByAddress` / `findRangeByAddress`、`hexdump` 及大量同步 `send()` 阻塞主线程所致。备份调试版至 `backups/observe-input-debug-0x201.js`，将 `observe-input.js` 精简为低开销热路径版本（缓存 `UniversalHIDKit` 地址区间、热路径零 IPC、去掉多余 `(11<<16)+25` 并限制 `pendingSenders` 规模）。用户复测确认拖动丝滑度与滚轮问题均基本解决。

## 2026-11-26：虚拟触摸身份实体复测日志核对

- 用户反馈设置仍不能拖动。最新手势完整 down/move/up，touch-sender-propagated 显示 originalSender=4294972032、sender=2；最新 DigitizerFilter 非空返回数组的首个报告设备 ID（数组 +24）也为 2。该证据越过创建入口，证明生成报告的绑定随之改变。
- 当前累计日志包含多次热重载及先前实验，不可把累计 639 次转换、268 条报告都当作本次单次手势。最新样本确认绑定为 2；仍无远端确认。
- 对 classification-fix.log 中累计 268 条报告按原生描述符核验，长度、ID、字段逻辑范围无违规；生成 evidence/classification-report-validation.json。decode-reports.py 增加可指定采样日志参数。
- 原生 hid 日志仍记录设备列表发送，未在本轮筛选范围发现明确 report 拒绝记录。但没有拒绝记录不等于成功送达，也不能据此断言 iPhone 已接收却主动丢弃。
- 本轮不继续随机改接触标志、不要求重复测试相同方案；后续需在最终发送函数核实报告 ID/设备 ID/载荷及远端设备创建行为。当前拖动问题未解决，保留现有转换实验状态。

## 2026-11-26：确认重发并分离鼠标与触摸身份

- 用户再次复测后确认：service-resend-dedup-bypassed 与实际物理来源的 touch-service-encode-entered 均命中，deviceType=1；原生 hid 日志 23:32:28.645 记录 sending updated input devices。此前未发送的问题已改变，不能继续以未触发去重为解释；仍无手机接收确认。
- observe-input.js 将触摸声明目标由实体 0x100001280 改为镜像自带虚拟服务 2。实际读取到原服务 2 的 DeviceTypeHint=Mouse，用途包含 mouse、pointer、digitizer 13/12 与 13/5。只在 outgoing 副本上清除提示并优先触摸屏用途；实体来源声明按系统原样重新编码。
- 仅已转换的 hand/finger 且原始 sender 非零时映射至 2，同时记录 originalSender；原生鼠标悬停、滚轮仍使用各自原始 sender，sender=0 不伪造来源。这是复用现有虚拟服务，不是新建系统注册设备，也尚未证明远端会重建已有服务 2。
- 增加实际 encode 完成检查：Swift 错误寄存器 x21 非零时不启用触摸；只有虚拟服务 2 编码无错返回才开放 touchServiceReady。门槛满足前保留原生 pointer，避免先派发触摸再声明。
- 当前 PID 50921 保持运行，日志明确出现 sender=0x2、deviceType=1 和 touch-service-encoding-completed。表示本机编码完成，不表示手机接收确认。需再次验证点击、拖动、滚轮。
- 增加 service-encoder-full 反汇编日志用于继续追踪选择性编码；语法检查通过。仅 observe-input.js、本文与运行日志在本轮改动。

## 2026-11-26：分类修正后的实体复测

- classification-fix.log：211 次 touch-converted、211 次 sender 传递，实际来源 4294972032；可见完整 down/move/up、连续坐标、16 次 wheel 创建、88 条采样报告。
- 关键缺口：service-set-republished、service-resend-dedup-bypassed、touch-service-encode-entered 均为零。启动自检成功并不表示实际设备声明已核验或发送，上一轮不能据此视为已生效。
- PID 50921 原生 hid 日志反复出现 Received HID services update / Updated HID services are identical, no need to update。当前 lookUpServiceInfo hook 未调用，因此依赖它初始化的 resendArmed 永远未置位。
- observe-input.js 改为热加载即置位一次性 resendArmed，沿现有已验证的连接后设备更新比较器绕过一次去重；保留原查询触发重发作为补充。不增加循环强制更新，不修改设备注册表。已热重载并看到 service-resend-armed，语法检查通过；仍待下一次设备更新命中与实际编码确认。

## 2026-11-26：修正设备分类并重新启用

- audit-report.js 扩展读取 deviceTypeHint、HIDDeviceType(properties:) 及描述函数。反汇编确认 DeviceTypeHint 优先于用途判断，Mouse/Trackpad 可覆盖 PrimaryUsage；13/4 映射 Digitizer 枚举 1。
- observe-input.js 清除 outgoing 副本的 DeviceTypeHint，将触摸用途插入 DeviceUsagePairs 首位，保留原用途；原 IORegistry 和系统程序未修改。此前不能证明用途顺序就是根因，本次属于有分类核验的修正实验。
- 使用 HIDServiceProperties.deviceType 借用 getter 检查副本；不用会消费字典引用的枚举 initializer。发送前若分类不是 1，拒绝替换声明并记录错误。启动时构造内存属性自检，实际返回 1，未派发自检事件。
- 原 touch-service-encoded 日志改为 touch-service-encode-entered，明确 remoteAccepted=false，避免把函数入口修改视为远端确认。
- 第二个 Frida 连接附加失败（unexpected early end-of-stream），旧 PID 43230 同时退出。已通过专用 iTerm 正常重启镜像，确认连接恢复后只附加一个转换宿主，当前 PID 50921，conversion=true，自检通过。没有继续运行原审计宿主。
- 点击/拖动仍为原 hand+finger 转换，滚轮创建/报告逻辑没有新增改写；不能据此保证远端滚轮正常，仍须与点击和拖动共同实测。实际设备编码核验需下一次实体输入触发。
- 新建 backups/observe-input-before-classification-fix.js 为修改前副本；evidence/classification-fix.log 为 iTerm 生成运行日志。audit 日志和正常启动日志本次亦有追加。JavaScript 语法检查通过。

## 2026-11-26：真实描述符与报告逐位核验

- 新增 audit-report.js 与 attach-observe.py 的 --audit 模式，只检查 ABI、描述符和序列化代码，不替换输入、不修改设备声明。当前原镜像 PID 43230 稳定运行，触摸转换未启用；不能要求用户把此状态当作修复验收。
- 读取 UniversalHID 原生 DigitizerReport 的 481 字节描述符片段。报告 ID 09，载荷 456 位，加报告 ID 共 58 字节。首接触字段为 5 位 contact ID、1 位厂商字段、Touch/InRange 各 1 位和 X/Y 各 16 位。真实按住样本 c1 表示 ID=1、Touch=1、InRange=1；释放样本 01 两标志清零。
- decode-reports.py 对现有 150 条报告逐位解码，长度、报告 ID、逻辑值范围无违规；结果 evidence/report-validation.json。此检查不涵盖远端接收、完整时序、厂商字段语义或最终组合描述符，不能据此宣称 iPhone 已识别触摸。
- 原生 hid 日志在 23:11:31 和 23:12:08 明确记录 sending updated input devices，证明重新发送调用实际发生；其中 0x100001280 仍描述为 Mouse。描述文本基于编码前对象，不能单凭它断言线上声明未改。
- 审核 UniversalHID.HIDServiceProperties.encode(to:) 反汇编：它从字典选择性提取并编码字段，不是直接序列化整个字典。此前 touch-service-encoded 只证明 encode 入口副本替换，尚不能证明 PrimaryUsagePage/PrimaryUsage/DisplayIntegrated 最终在协议中发出。当前应优先追踪最终编码内容、设备类型和报告绑定，而不是随机修改接触位。
- 保留原鼠标设备身份与滚轮，另建触摸身份是待验证方向；未实现，也未把同一鼠标重新强行改成触摸屏，以免再次导致滚轮失效。
- 审计初版错误地把 Swift 间接返回 getter 当作 C 结构返回，导致一次镜像崩溃。已修正为 x8 间接返回 ABI 桥，正常重启恢复画面；此故障与 iPhone 拒绝报告不能混为一谈。
- evidence/report-audit.log 保存实际描述符、编码函数及辅助函数的反汇编；system-mirroring-observe.log 随正常重启追加。audit-report.js 已通过 node --check。

## 2026-11-26：手指来源、设备声明与连接初始化复查

- 用户实体鼠标复测仍失败，不能将 sender ID 修补视为拖动已修复。手指子事件现在继承父事件的实际来源；真实输入来源为本次启动的 0x100001280。已删除自动化 sender=0 到实体设备 ID 的诊断替换，避免混淆测试证据。
- DigitizerFilter 实际产生非空 report 09，连续 down/move/up 的坐标及接触位变化已采样。报告生成不等于手机接收或触摸派发成功。
- 该来源的原始设备声明为 Karabiner 虚拟鼠标，PrimaryUsagePage=1、PrimaryUsage=2、DeviceUsagePairs 包含鼠标与指针。增加构造及 encode 阶段的实验钩子，将 outgoing dictionary 副本的主用途设为 13/4 并加入 DisplayIntegrated=1；没有修改 IORegistry。DeviceUsagePairs 尚未扩充，声明完整性及手机接受情况仍待验证。当前设备 ID 选择条件仅适用于本次启动，不是长期部署方案。
- 热附加时声明已经缓存，构造钩子未命中。尝试暂停 spawn 后 attach，Frida helper 被系统拒绝；失败保存在 evidence/touch-spawn.log。未修改 AMFI、启动参数或系统原签名。
- 改用普通启动后立即附加，PID30933 的 touch-service-encoded 已证明序列化钩子命中；原声明及实验主用途记录在 evidence/touch-launch.log。但该次启动出现 ProtectedDisplayKeyNegotiationResponder / KeyNegotiation 错误且画面黑屏；不能据此验收输入或认定设备声明可用。过早附加与黑屏有时间关联，尚无完整因果对照。
- 已正常退出黑屏进程，通过原 iTerm 会话重新启动；界面观察确认设置页面画面恢复，再附加现有脚本。早期 --spawn / --launch 入口已明确拒绝执行，避免重复进入已失败流程。
- 当前仍未解决：保留正常受保护画面连接的同时，安全触发外发设备声明更新，并验证手机真正接收 digitizer 输入。不能要求用户将当前同一配置重复测试当作新修复；也不能宣称点击、跟手拖动、滚轮已全部验收。
- 本轮工具生成日志：evidence/attach-observe.log（当前会话）、evidence/attach-before-restart.log、evidence/attach-service-investigation.log（重启前保留）、evidence/touch-spawn.log、evidence/touch-launch.log；system-mirroring-observe.log 由现有启动脚本追加。文本改动通过 apply_patch；日志由工具生成。
- JavaScript 语法检查与 Python AST 解析通过；这不验证私有 Swift ABI 或远端行为。

## 2026-11-26：系统镜像接入前检查

- 用户要求开始接入原系统镜像程序。
- 复核目标进程存在、旧鼠标适配进程不存在，未重启或修改原程序。
- 发现初版动态库为 arm64，补充编译目标匹配的 arm64e 动态库，并写入 build-touch.sh。
- 复核应用和主程序 restricted、SIP 开启、Apple platform 签名及 library-validation。
- 核对 Apple 运行时保护文档及 Xcode MCP 实际调试入口；当前既无已附加原目标的调试会话，也无任意 PID 附加工具。没有另行用 LLDB 或界面调试绕过用户约束。
- 接入仍受加载保护限制，未发送触摸至手机。需明确允许系统保护相关调试调整后才能评估下一步，不能把辅助功能授权或 arm64e 编译成功当作已加载。

## 2026-11-26：实现真正 digitizer 事件转换模块

- 用户授权开始接入触摸路径，新增 TouchBridge.c 和独立集成探针 TouchBridgeProbe.c、构建入口 build-touch.sh。
- 模块在独立宿主中通过 DYLD interpose 替换原鼠标创建调用，实际返回 IOHID digitizer hand/finger，保持同一触摸 identity、touch/range、坐标与时间戳；滚轮不替换。
- 编译开启 Wall/Wextra/Werror；验证真实事件类型、坐标、触摸生命周期、取消、悬停和滚轮，不是只测试模拟状态机。
- 首次测试发现探针读取 identity 的字段偏移错误（误读 index），结合 CFDescription 实际对象校验后改为 identity +6。对象中的 identity 本身从 1 到 2 正常变化。
- 模块尚未加载进受保护的原系统镜像，不能宣称设置 App 已获得触摸输入。后段过滤、sender/service、坐标范围及调用点覆盖仍需验证，详见 TOUCH-BRIDGE.md。

## 2026-11-26：以设置 App 为对象，确认指针与直接触摸分支

- 用户确认停用适配器后主屏左右拖动恢复，但所有 App 内拖动仍不符合预期，指定设置 App 为后续验证对象。
- 只读事件记录中，分析时包含 17 对按下/松开、2803 条拖动及 34 条滚动；各次按下与松开之间没有滚轮混入，拖动时物理左键状态始终为按住。记录未标记前台手机 App，不能把每条序列均归为设置，也不能仅凭间隔证明手机端画面连续。
- 新增独立进程工具 ResolveHIDStubs.c，以 dyld slide 校验缓存布局，mach_vm_read_overwrite 只读取自身进程的跳转桩，dladdr 解析真实目标；无跨进程调试或注入。
- 确认鼠标调用点 0x2B241FF38 经 0x2B80BEE70 调用 IOHIDEventCreateRelativePointerEvent；滚轮桩 0x2B80BEEA0 为 IOHIDEventCreateScrollEvent。
- 确认触摸桩 0x2B80BEE40 / 0x2B80BEE50 分别为 IOHIDEventCreateDigitizerEvent / IOHIDEventCreateDigitizerFingerEvent。
- Apple TN3210（https://developer.apple.com/documentation/technotes/tn3210-optimizing-your-app-for-iphone-mirroring）明确镜像使用与 iPad 相同的间接输入机制。结合用户现象，当前证据支持输入语义差异，而非 Mac 端左键拖动事件消失；尚未观测设置 App 内的 UIKit 识别结果。
- 下一步真正实现需要完整的 digitizer/finger 按下、移动、抬起以及同一触摸 identity，并经镜像会话发送。外部 CGEvent 监听目前没有提供这条转换路径。系统程序签名和 library validation 的限制尚未解决，不宣称已经实现真实触摸。
- 修复只读记录器打开文件后未 seekToEnd 导致首行表头被覆盖的问题，重新编译；既有原始记录不重写。

## 2026-11-26：纠正目标，检查原生连续拖动

- 用户明确需要原生按住跟手移动，包括 iOS 主屏左右翻页，第二版出现抖动。
- 已停止 DragScroll 并确认进程退出，不再将鼠标拖动替换成滚动。之前的兼容层方向不满足需求。
- 第二版确定存在事件流混用：原生 mouseDown 后，部分 mouseDragged 被替换成 scrollWheel，再发送原生 mouseUp；不能将这当作连续鼠标拖动实现。它足以构成当前异常的嫌疑，尚不能证明系统原生链路本身有问题。
- 静态复核 CaptureGestureRecognizer.mouseDragged: 0x4C43C 调用 0x4C3C0：逐事件更新 locationInWindow、modifierFlags、timestamp，调用 0x4B99C 入队，最后 setState:2（changed）。此段未看到把拖动主动结束或改成滚轮。
- 新增只读 NativeDragTrace.swift：listenOnly 监听原生事件，记录镜像拖动的类型、坐标、按钮状态与来源进程，不改变任何事件，120 秒后自动退出。用于区分本机输入中断与镜像后段异常。

## 2026-11-26：修正点击失效

- 用户实测第一版导致点击、拖动均无响应；立即停止进程，确认无 DragScroll 残留。
- 第一版缓存鼠标按下、通过 postToPid 回放，未能保留镜像所需的事件路由；具体失败环节尚未动态证实。
- 第二版删除缓存与 postToPid 路径，原样放行按下、松开和阈值内拖动，仅在回调中将超过阈值的拖动替换为滚动事件。
- 重新编译和状态机检查通过。需要继续实测镜像对按住鼠标时滚动事件的响应及松开误触情况。

## 2026-11-26：授权后启动验证

- 用户已为 iTerm 开启辅助功能权限。
- 通过既有 iTerm 专用会话重启适配器，输出 Accessibility permission: granted 和 Active for iPhone Mirroring only。
- pgrep 确认 DragScroll 进程存在；事件监听已启动，手机端点击、滑动方向和滚轮效果等待用户验证。

## 2026-11-26：开始独立兼容层实现

- 用户确认普通点击、按住拖动滑动、原滚轮均需保留。
- 发现 DirectTouchEventTranslator 在 0x2B241AA10 只接受类型 37，并读取 NSTouch 集合，不能直接接收类型 6 的鼠标拖动。
- ditto 应用副本创建受系统限制，改为 tar.gz 备份；逐一核对归档内 33 个普通文件与原件哈希一致。
- 新增 DragScroll.swift、编译产物 DragScroll 和 iTerm 服务入口 service.sh。
- 编译、状态机自检通过；当前执行上下文辅助功能权限 granted。
- 本版仅提供拖动转滚动的兼容实现；真实 digitizer 连续触摸、手机端交互和方向验证尚未完成。具体边界见 IMPLEMENTATION.md。
- iTerm 会话已创建，但实际运行报告 Accessibility permission: required 并退出。Codex 内权限状态不能代表 iTerm；当前没有常驻适配进程，需要用户在系统设置授权后重启服务。

## 2026-11-26：建立持续记录，追踪转换主体

### 本轮操作

- 在用户指定磁盘目录建立独立分析目录。
- 复核应用版本、双 arm64e 切片和 UUID，记录可复查的静态地址。
- 通过 nm、otool、dyld_info 和 swift-demangle 追踪应用内事件链路。
- 使用 dyld_info 直接读取 dyld 共享缓存中的 ScreenSharingKit、UniversalHIDKit 和 UniversalHID，无需提取或修改系统框架。
- 保存反汇编与符号证据。

### 新发现

- 确认具体转换器实现主体，区别于仅负责虚表分派的 dispatch thunk。
- 滚轮转换主体 0x2B241D264，只接受 NSEvent.type == 22。
- 鼠标转换主体 0x2B241FCBC，明确接受 NSEvent.type == 6（左键拖动），不接受 22。
- 鼠标分支在 0x2B241FD98–0x2B241FDA4 检查类型 6，命中后进入共同的鼠标事件生成分支。
- 滚轮不匹配分支 0x2B241D558–0x2B241D560 返回空数组。
- 鼠标不匹配分支 0x2B242004C–0x2B2420054 返回空数组。

### 证据边界

不能将“Mac 使用鼠标/滚轮输入”直接等同于“左键拖动被转换为滚动”。当前分支证据反而证明二者在转换入口严格区分。用户感受到的差异，仍可能来自手机端间接指针语义、应用对指针与触摸的不同处理，或更后段过滤；尚未实证确认。

### 下一轮优先项

1. 解析缓存外部跳转桩 0x2B80BEE70 / 0x2B80BEEA0，确认鼠标和滚轮创建函数。
2. 追踪 EventObserver.processEvent 的过滤和 HIDReport 编码。
3. 查明是否存在把鼠标拖动改为 digitizer/finger 流的可控分支。

## 2026-11-26：连接建立后的设备声明重发

- 已实现实际重发：在当前连接首次查询 HID 服务后，调用原 UHIDBackedHIDServicePrimitives 的 currentHIDServices getter，使用其原 key path 通过 Combine Published setter 再发布现有服务集合。只对 ScreenContinuityUI 的服务字典相等判断（调用返回偏移 0xe3fa0）跳过一次去重，保留原服务集合与系统注册表。
- 本轮先后出现桥接地址未签名的 PAC 异常，以及 key path 重复释放导致的延迟 PAC 异常。已对生成的函数指针和调用目标使用 IA 签名；核实 Published setter 接管 set、self 和两个 key path 后，移除重复释放。原系统 App 自动重启后，已恢复正常镜像画面，再做后附加。
- 修正后的 PID 39588 已输出 service-set-republished、service-resend-dedup-bypassed、touch-service-encoded，且进程保持运行。此证据证明当前会话重新走到设备声明编码，不证明远端已接受或 Settings 已能拖动。
- 编码仅修改发出的字典副本：触摸主用途为 13/4、DisplayIntegrated=1，DeviceUsagePairs 在保留原鼠标 1/2、指针 1/1 的基础上追加触摸屏 13/4。不再修改构造出的服务字典，以免破坏 Swift Set 哈希成员。当前目标来源仍为本次启动实测的 Karabiner sender 0x100001280；重启后需重新核对。
- 点击/左键持续按住仍走 hand+finger 转换，保持 identity；滚轮创建及报告路径未改写。自动化输入 sender=0 仍不伪装实体设备，故不能替代物理鼠标验收。已请求用户分别验证单击返回、设置列表按住拖动和滚轮。
- attach-observe.py 增加系统 build 26B123 与框架 UUID 校验，防止系统更新后沿用私有偏移。无需重签系统原件或修改安全配置。实验模块仍需正常镜像画面建立后附加。

## 2026-11-26：重启前准备

## 2026-11-26：重启后实测

### 后续排查与修改：进程内观察

### 首次真实手势日志核对

### 用户明确要求启用转换后

observe-input.js 已热重载至原系统镜像 PID12594，并输出 touch-conversion-enabled / conversion=true；进程仍运行。转换仅作用于来自 UniversalHIDKit 的类型17 pointer创建返回值，左键产生hand+finger，按住保持identity，松开up；未知坐标或其他按钮混入时活动接触转cancel，悬停保持原生。替换返回值时释放原创建对象，交还新对象的创建所有权；滚轮只观察不改写。

本次用户手势已证明 DigitizerFilter、PointerFilter、ScrollFilter 在真实输入时均被调用；不等于digitizer已产生有效远端报告。启用前同进程digitizer内存测试已通过。当前等待转换后的实际Settings效果，不能宣称验收成功。窗口外释放、断线和焦点取消仍未完整绑定；这是受控实验会话，不应作为长期部署。热重载前应先松开鼠标，避免清除活动接触状态。

用户反馈“试过了”后，读取100条真实 pointer 记录：60条 buttons=0、40条 buttons=1，采样线程均259；x范围0.420365…0.816425，y范围0.498683…0.979109。按住期间坐标连续变化，采样含松开后 buttons=0；caller 相同，证明 IOKit 创建调用 hook 确实覆盖系统镜像。oldButtons 在该批记录始终为0，不可用它判断接触是否开始，必须维护独立触摸状态。这份采样有100条上限，不证明所有手势均已完整采集，也未记录滚轮。

已保存 evidence/first-real-pointer-events.jsonl。observe-input.js 扩充按下采样、滚轮观察和原生内存对象测试；attach-observe.py 增加脚本热重载，避免每次修改都脱离并重新附加进程。

镜像进程内真实 IOKit hand/finger 创建及坐标、touch状态读取通过（digitizer-memory-test-pass，四组对象均未派发）；首次比较因 Frida long 返回对象需要 Number 转换而失败，已修复并热重载验证。此测试不证明完整cancel语义或远端报告传递。

已发现 UniversalHID 的 DigitizerFilter、PointerFilter、ScrollFilter 真实导出，并增加只读调用观察。仍未启用触摸转换；下一步核实当前会话哪些过滤器实际生效及 digitizer 报告路径，滚轮观察也待实测。

1. Frida 17.1.5 可附加原进程，但首次附加后退出期间原镜像出现 SIGBUS；不能把“attach 返回成功”视为稳定可用。测试未重签原程序。
2. 进程内 Module.load SSD 上 dylib 返回 `file system sandbox blocked open()`。将相同二进制复制至镜像自身容器 `~/Library/Containers/com.apple.ScreenContinuity/Data/Library/Application Support/TouchBridge/TouchBridge-arm64e.dylib` 后，返回 `mapping process is a platform binary, but mapped file is not`。后者完整错误保存在 evidence/dlopen-platform-rejection.txt；原件及 AMFI 未改动。
3. 新增 attach-observe.py / observe-input.js，改用 Frida 内存脚本直接监听 IOKit pointer 创建调用，不再 dlopen 自定义库，不替换返回值，不派发输入，不 hook 滚轮。记录前100个返回事件的时间、线程、按键、调用方及对象字段。
4. iTerm 专用会话 iphone-mirroring-attach 输出 observer-ready，当前 PID 9376（后续不能沿用此 PID）。这只证明观察脚本已装载；必须有真实 pointer 日志才证明 hook 覆盖。目前等待用户在设置列表点击、按住拖动及滚轮验证。触摸转换仍未开启。
5. 之前原生库 interpose 方案不能直接用于这次 dlopen；后加载库也不自动证明已有缓存调用被替换。后续触摸实现需基于实测调用点、坐标、报告链路重新验证。

Frida API 依据：https://frida.re/docs/javascript-api/ 。

- SIP 已实际关闭；系统 build 26B123、目标框架 UUID 未变化，未发现旧 DragScroll。
- 重建独立测试通过。通过 iTerm 专用会话 iphone-mirroring-observe 启动原镜像（本轮 PID 3838），conversion=0。
- evidence/system-mirroring-observe.log 只有启动提示，没有模块 constructor 日志；vmmap 完整记录 evidence/post-reboot-mirror-vmmap.txt 未包含 TouchBridge。结论：本次 DYLD_INSERT_LIBRARIES 方式未加载模块，不能进入触摸验证；尚不能单凭此区分具体是哪一层清除了变量或忽略了插入。
- SIP disabled 不等于允许 DYLD 插入。Apple dyld 的安全配置分别从 AMFI 策略获取 allowEnvVarsPath 与 allowInterposing；官方 entitlement 文档也区分允许 DYLD 变量与库校验。来源：https://github.com/apple-oss-distributions/dyld/blob/main/dyld/DyldProcessConfig.cpp 及 https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.security.cs.allow-dyld-environment-variables 。
- 未重签、未替换系统原件、未修改 AMFI。现有 Xcode MCP 无附加任意 PID 接口，不能改用 shell LLDB 绕过用户约束。下一步需可访问的 Xcode 调试会话，或另行准备并验证保留平台认证能力的接入方式；不能要求用户测试尚未加载的触摸模块。
- system-mirroring.sh 增加仅在 iTerm 启动阶段将 stdout/stderr 同时保存至 evidence/system-mirroring-<mode>.log。重启检查见 evidence/post-reboot-check.txt。

已准备 REBOOT-RESUME.md 和 system-mirroring.sh，按只读检查、保持原输入的加载观察、触摸验证分阶段继续。原程序未修改，本轮未启动实验镜像。关闭 SIP 不代表模块必定可加载或手机必定接受事件。

TouchBridge 增加可选加载/调用诊断、线程编号和原子计数上限；Probe 增加观察模式检查。重新构建两个架构动态库及测试宿主，触摸模式和观察模式均通过。证据见 evidence/reboot-preparation-tests.txt 与 evidence/pre-reboot-check.txt。焦点取消、真实坐标、报告过滤等仍须继续核对，具体验收以 REBOOT-RESUME.md 为准。
