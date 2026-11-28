# 鼠标拖动适配器

**当前状态：已停用。** 用户要求连续跟手的原生鼠标拖动；拖动转滚动不满足目标。第二版实测抖动，禁止将服务启动成功等同于功能实现。后续围绕原生事件连续性排查，NativeDragTrace 是只读诊断工具。

当前实现是独立兼容层，不修改系统程序，也不注入真正的触屏事件。

## 行为

- 仅当前台应用为 com.apple.ScreenContinuity，且鼠标位于镜像窗口内部时处理左键。
- 左键按下、松开始终原样放行，不再缓存或回放点击。
- 移动不足 6 个屏幕坐标点：拖动事件也原样放行。
- 超过阈值：在事件监听回调中直接将拖动事件替换为横向、纵向像素滚动，不使用 postToPid 注入。
- 滚轮、其他应用、窗口标题栏及底部系统手势区域保持原有事件处理。
- 内部区域暂按窗口左右各 12、顶部 48、底部 40 点排除；不同显示比例仍需实测。

## 使用

在本目录执行 `bash service.sh start`。通过 iTerm 专用会话运行，不抢前台。

停止：`bash service.sh stop`；重启：`bash service.sh restart`。

编译：`swiftc DragScroll.swift -o DragScroll -framework AppKit -framework ApplicationServices`。

检查权限：`./DragScroll --check`；状态机检查：`./DragScroll --self-test`。

## 验证与限制

已编译通过，状态机检查通过。用户为 iTerm 授权辅助功能后，重启输出 permission: granted 和 Active，pgrep 确认进程持续存在，事件监听已启动。尚未完成用户手机上的交互验证；进程成功运行不能证明所有手机应用都按预期翻页。

需要实测：单击按钮、双击、纵向翻页、横向翻页、原滚轮、切换到其他 Mac 应用，以及拖出窗口后松开。滚动方向和不同应用的响应仍待确认。

第一版缓存点击并通过 postToPid 回放，用户实测点击和拖动均失效，已停用该路径。第二版保留原生按下、松开，只替换超过阈值的拖动，尚待用户验证。手机端在收到按下的同时是否接受滚动，以及滑动结束是否误触，需要实测。

不支持连续画线和拖动物体，不能把这一版称为完整真机触摸。长按沿用原生事件处理，未针对手机端验证。当前滚动事件未模拟触控板惯性与 phase。

## 原程序与后续方向

原程序归档位于 backups/iPhone-Mirroring-original.tar.gz；verification.json 保存归档 SHA-256 和 33 个普通文件逐一对比结果。原程序未修改。初次 ditto 创建的 .app 副本因系统限制不完整，不可用于恢复；归档才是有效备份。

DirectTouchEventTranslator 实体在 0x2B241A978，0x2B241AA10 比较类型 0x25（37），随后通过 NSEventProtocol.TouchType / NSTouchProtocol 读取触摸集合。仅改类型编号无法构造有效触摸，不能直接修改条件跳转冒充完整触摸实现。
