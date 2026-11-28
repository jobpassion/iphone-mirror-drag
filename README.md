# iPhone 镜像事件分析

维护者：jeffery

本目录用于持续记录 iPhone 镜像鼠标拖动、滚轮、HID 转换和远端输入的分析。后续继续分析时先阅读本文件和分析日志，在 evidence 中保留可复核的原始工具输出。

## 环境

- 记录日期：2026-11-26（Asia/Shanghai）
- macOS：27.2，26B123
- iPhone 镜像：2.1，126.12.5.2；Bundle ID：com.apple.ScreenContinuity
- 应用：/System/Applications/iPhone Mirroring.app
- 应用内框架：Contents/Frameworks/ScreenContinuityUI.framework/Versions/A/ScreenContinuityUI
- 二进制同时包含 arm64e 与 arm64e.x1。下列应用内地址仅指 arm64e，不能混用另一切片的地址。
- ScreenContinuityUI arm64e UUID：11DDBF8A-B334-3B6A-ADD3-CE786B6FA4A9。

## 已确认链路

```text
左键拖动 → CaptureGestureRecognizer.mouseDragged:
         → CaptureViewController.handleGestureAction:
         → ViewModel 消费事件队列
滚轮     → CaptureViewController.scrollWheel:
         → 共用事件转发函数
         → ViewModel 共用事件处理函数
         → ScreenSharingKit.HIDEventObserverPrimitives.processEvent(NSEvent)
         → UniversalHIDKit.EventObserver<NSEvent>
         → EventTranslator / HID 过滤与报告生成
         → MirroringSession.sendHIDReport(sender:reportData:eventID:)
```

ScreenSharingKit 导出表明确包含 EventObserver<NSEvent> 对 HIDEventObserverPrimitives 的协议遵循。UniversalHIDKit 分别提供 MouseEventTranslator、ScrollEventTranslator 等转换组件。

## 应用内地址（未加 ASLR）

| 地址 | 含义 |
|---|---|
| 0x04C43C | CaptureGestureRecognizer.mouseDragged: |
| 0x1189D4 | CaptureViewController.handleGestureAction: |
| 0x119698 | CaptureViewController.scrollWheel:，直接跳到 0x118B28 |
| 0x118B28 | 共用转发函数，调用 0x0DC080 |
| 0x0DBA0C | 消费 CaptureGestureRecognizer 的事件队列，并逐个调用 0x0DC080 |
| 0x0DC080 | ViewModel 共用事件处理函数，Swift 私有名称已裁剪 |
| 0x0DC8B4 | 调用 0x12E4B4 桩 |
| 0x12E4B4 | 经 __auth_got 0x181F88 调用 processEvent(NSEvent) |

## 转换器的实际实现入口

以下为 dyld_info 输出的共享缓存虚拟地址，不是应用内偏移或运行中断点地址；升级系统后必须重新核对。

| 实现 | 缓存虚拟地址 | 相对 UniversalHIDKit 镜像基址 0x2B2416000 的偏移 |
|---|---|---|
| ScrollEventTranslator 的 translateEvent 实现（名称裁剪） | 0x2B241D264 | 0x7264 |
| MouseEventTranslator 的 translateEvent 实现（名称裁剪） | 0x2B241FCBC | 0x9CBC |
| ScrollEventTranslator.translateEvent dispatch thunk | 0x2B241D8E8 | 0x78E8 |
| MouseEventTranslator.translateEvent dispatch thunk | 0x2B2420248 | 0xA248 |
| EventObserver.processEvent | 0x2B241E8F0 | 0x88F0 |

实际实现入口结合方法附近代码和协议适配跳转确定；dispatch thunk 只是虚表分派，不能误当成转换主体。

## 当前结论

更新：ResolveHIDStubs 在独立诊断进程内解析共享缓存跳转桩，已确认 0x2B80BEE70 = IOHIDEventCreateRelativePointerEvent、0x2B80BEEA0 = IOHIDEventCreateScrollEvent、0x2B80BEE40 = IOHIDEventCreateDigitizerEvent、0x2B80BEE50 = IOHIDEventCreateDigitizerFingerEvent。证据见 evidence/resolved-hid-stubs.txt。此过程没有附加镜像进程或修改其内存。

1. ScrollEventTranslator 在 0x2B241D3AC 比较 NSEvent.type 与 0x16（22），不匹配则返回空数组。
2. MouseEventTranslator 从 0x2B241FD40 开始检查类型，接受 1、2、3、4、5、6、7、25、26、27；其中 6 为左键拖动，22 不在接受集合内。
3. SDK 的 AppKit/NSEvent.h 明确给出 LeftMouseDragged = 6、ScrollWheel = 22。
4. 因此本机这两个转换器没有把左键拖动统一当作滚轮处理。此前“拖动被直接转换成滚动”的判断证据不足，已撤回。
5. MouseEventTranslator 读取 locationInWindow，应用 coordinateTransform，按下/抬起/移动阶段与按钮信息参与生成 HID 事件；ScrollEventTranslator 读取滚动增量、阶段及动量信息。
6. MouseEventTranslator 在 0x2B241FF38 创建 RelativePointerEvent；ScrollEventTranslator 在 0x2B241D604 创建 ScrollEvent；DirectTouchEventTranslator 在 0x2B241ABFC / 0x2B241AC20 分别调用 FingerEvent / DigitizerEvent。鼠标指针路径与直接触摸路径不同。

## 未完成与下一步

- 已完成外部跳转桩解析；接下来检查直接触摸路径的调用与完整触摸生命周期能否由独立工具接入。
- 追踪 EventObserver 的过滤器，检查 pointer / digitizer / scroll 如何编码为报告。
- 检查镜像会话声明的鼠标设备属性，以及手机端是否将鼠标作为间接指针输入处理。
- 目前仅静态读取。没有修改系统程序、注入、附加调试器、重启应用或连接手机。

## 证据

- evidence/UniversalHIDKit-disassembly.txt：完整反汇编，Swift 名称已 demangle。
- evidence/binary-evidence.txt：版本、UUID、SDK 枚举、相关框架导出与导入。
- evidence/ScreenContinuityUI-disassembly.txt：应用内框架 arm64e 反汇编。
- ANALYSIS-LOG.md：每轮进展与待办记录。
