# 真触摸路径实验模块

维护者：jeffery。日期：2026-11-26。

## 当前交付状态

用户明确要求后，当前系统镜像内的 Frida 脚本转换已经启用，日志为 touch-conversion-enabled / conversion=true。它直接替换经实测命中的 pointer 创建返回对象为 hand/finger，点击与拖动共享单接触生命周期，滚轮不改写。原 TouchBridge.dylib 仍未成功加载；本次启用的是内存脚本实现。手机端效果仍待验证，焦点/断线取消等限制尚存。

最新排查已取得明确 dlopen 错误：SSD 路径被沙盒阻止；容器内相同库被平台签名校验拒绝。现改用 attach-observe.py 加载 observe-input.js，仅监听原生 pointer 调用；已输出 observer-ready，等待真实调用日志。它不是原 TouchBridge.dylib 加载成功，也尚未启用触摸。日志位于 evidence/attach-observe.log。

重启后实测：SIP disabled，build 与框架 UUID 不变。原镜像已通过 iTerm 以观察模式启动，但没有 constructor 日志，vmmap 未见 TouchBridge，因此本次环境变量插入未生效，未启用触摸转换。详见 ANALYSIS-LOG.md 的重启后实测段；下文提到 SIP enabled 的描述是重启前记录。

TouchBridge.dylib 已在独立宿主中完成函数替换与实际 IOKit 事件对象验证。**尚未加载进系统 iPhone 镜像，也未经过 UniversalHID 的 digitizer 报告过滤器和远端设置 App 验证，不能称为接入完成。** 原镜像程序和系统保护均未修改；旧 DragScroll 服务保持停止。

## 实现

- 候选入口是 MouseEventTranslator 在 0x2B241FF38 调用的 IOHIDEventCreateRelativePointerEvent。
- TouchBridge.c 的 interpose 记录替换这个创建调用，在左键触摸生命周期内返回真实 IOHID digitizer hand/finger 对象；不生成滚轮来冒充触摸。
- 一个按下/移动/抬起序列保持同一个 identity，下一次按下分配新 identity。提供取消入口供后续会话断开、焦点丢失处理。
- 每帧保留变换后的坐标和时间，写入 touch/range、display-integrated 和 collection 属性。
- 无按键悬停、非左键、未知坐标空间及未显式开启实验时保留原指针路径；滚轮创建函数完全不替换。
- 状态按线程保存，当前只支持一个有序触摸流。多设备、跨线程、左键与其他按键混用、真实会话焦点变化尚未接入，不应直接部署。
- 仅接受已归一化到 0…1 的显示坐标。真实镜像 coordinateTransform 是否满足此条件尚待会话内验证；不是直接将 Mac 桌面像素当作手机坐标。

## 独立验证

执行 `bash build-touch.sh` 会编译动态库和 TouchBridgeProbe，并仅在该测试宿主中启用 DYLD interpose。

探针调用的仍是 IOKit 原鼠标创建函数，验证其已被替换为类型 11 的 hand/finger；检查坐标、touch/range 状态、同一序列 identity、下一轮新 identity、取消及重复取消，并确认 hover 仍为类型 17、滚轮仍为类型 6、未知坐标回退原路径。

所有测试只创建并读取内存中的事件对象，未向系统、手机或镜像窗口派发输入。测试结果保存于 evidence/touch-bridge-test.txt。

## 真正加载的阻碍与余项

接入前再次检查：系统镜像进程仍在运行，旧 DragScroll 已退出。原目标为 arm64e / arm64e.x1，而初版测试模块为 arm64；新增编译出的 TouchBridge-arm64e.dylib 以准备目标架构，构建脚本同步更新。arm64e 构建成功只证明编译，未验证在原目标中的实际选择和加载。

已核对当前 Xcode MCP 能力：提供已附加会话内的 InvokeDebuggerCommand，以及运行当前工程的 RunProject；没有发现附加任意现有系统 PID 的入口。没有改用命令行 LLDB 或界面来绕过用户的 Xcode 调试约束。

原应用目录及主程序带 restricted 标记，SIP enabled，签名 flags=0x2000(library-validation)、platform identifier=27。Apple 的运行时保护文档说明受保护程序启动时清除 DYLD 环境变量；library validation 文档说明库需 Apple 签名或匹配主程序 Team ID。因此不能将独立宿主的 DYLD_INSERT_LIBRARIES 启动方式直接当作系统镜像的有效加载方案。

参考：https://developer.apple.com/library/archive/documentation/Security/Conceptual/System_Integrity_Protection_Guide/RuntimeProtections/RuntimeProtections.html 和 https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.security.cs.disable-library-validation 。

系统保护调整和重启尚未获得明确授权，未执行；也未为了尝试加载而重启原镜像、修改签名或替换系统文件。不能承诺只关闭 SIP 即可接入成功，仍有以下会话内验证项。

系统镜像应用为 Apple 平台签名，开启 library-validation，未携带 disable-library-validation、allow-dyld-environment-variables 或 get-task-allow，SIP 开启。测试宿主能加载 dylib，并不表示原系统应用也允许加载。辅助功能权限不解除这些限制。

目前不提供会声称“原程序已接入”的启动脚本，也未对原程序进行无法保持 Apple 平台身份的重签。还需在允许加载自定义模块的调试环境中验证：

1. 该 interpose 是否覆盖共享缓存的真实调用点；目前仅验证独立宿主链接调用。
2. 真实 coordinateTransform 的坐标范围、线程模型与手势取消时机。
3. MouseEventTranslator 后续写入 pointer 专用字段对 digitizer 对象的影响。
4. EventObserver 的 digitizer 过滤器配置、HIDReport 编码和 sender/service 描述符匹配。仅创建事件不能证明后续可传输。
5. 设置列表中的按住跟手移动、点击、松开及原滚轮回归测试。

## 重启续接入口

系统程序接入方案见 REBOOT-RESUME.md。system-mirroring.sh 提供 --check、--observe、--touch 三个阶段。本轮仅执行只读检查和独立宿主测试，未启动系统程序。观察模式已在独立宿主确认保持 pointer down/move/up 与滚轮；实际系统加载仍未验证。

## 依据与来源

- 本机 IOKit 的 RelativePointerEvent 反汇编显示 x2 为本次按钮、x3 为前次按钮；API 声明保留两个按钮参数，不将 x3 错当 options。
- Apple WebKit 的私有 IOKit 声明用于核对 digitizer 函数 ABI 和枚举：https://raw.githubusercontent.com/WebKit/WebKit/main/Source/WebCore/PAL/pal/spi/ios/IOKitSPIIOS.h 。此处仅自写必要函数声明，不复制上游实现。
- 原程序、跳转桩与签名记录见 README.md 和 evidence/resolved-hid-stubs.txt。
