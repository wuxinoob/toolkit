# Toolkit 架构

## 文档与事实来源

| 内容 | 维护位置 |
|---|---|
| 模块职责、资源归属、通用约束与信任边界 | 本文 |
| 原生命令、服务/字节动作与传输清单 | [INTERFACES](INTERFACES.md) |
| 信封、方案、错误与传输语义 | [PROTOCOL](PROTOCOL.md) |
| 插件用法与 ctx/bridge 差异 | [插件 API](plugin-dev/api.md)、[对等表](plugin-dev/bridge.md) |
| 字段定义与部分 TypeScript 类型 | [contracts](../sdk/contracts.json)、[SDK](../sdk/types/README.md) |
| 内存资源、文件与数据交接 | [BINARY-IPC](BINARY-IPC.md) |
| 模型设置、授权、流控与原生 Sidecar | [LLM](LLM.md) |

当前契约放在对应参考页，验证结果与实现历史放在 [开发记录](DEVELOPMENT-LOG.md)、[发布说明](releases/v0.1.8.md) 与 [历史材料](archive/README.md)。相同清单不在多个架构页重复维护。

## 模块与调用路径

| 模块 | 职责 |
|---|---|
| src/host/plugin-sdk.js | 构造两窗口共享能力，权限提示与资源清理登记 |
| ctx.js / pluginwin-host.js | 组合主窗口视图/窗口管理或插件窗口自身操作，路由拖放 |
| src/protocol | hub、方案注册、信封/编解码和传输适配 |
| src-tauri/src/lib.rs | Tauri 命令、应用启动和窗口/托盘编排 |
| services / host/registry.rs | 服务动作声明、调用分发与权限检查 |
| sidecar_rpc.rs / Caller | 原生实例管道、身份绑定及实例代次 |
| binary_ipc.rs / file_ipc.rs | 内存资源与原生选择器发放的文件句柄 |
| llm / locale | 模型运行时与宿主持久化语言偏好 |

JSON/raw RPC 查同一服务表；binary/fs 字节读写用专用命令和资源归属检查。Sidecar 仅能调用显式注册的服务，并可通过独立 raw lane 访问获准的内存资源。窗口、凭据、偏好与插件加载是宿主管理路径。

新增公共能力先进入共享 SDK；主窗口与插件窗口的 UI、视图和拖放差异留在各自适配层。增加服务或传输时复用声明表和调用上下文，不在网关按服务名堆分支，也不建立跨进程的统一大对象。

## 通用数据协议

**协议按通用数据访问语义设计。** 接口围绕授权、资源引用、区间读写、顺序消费、容量、取消和释放组合；校验和、编辑器、图像工具、播放器、OCR 等业务使用这些能力，不新增某个插件专用的传输协议。

单次块、在途字节、内存对象驻留量和文件总量分别计量。内存会话的容量上限不是大文件的大小上限，也不代表每读一块就释放同一会话的原始缓冲。

| 路径 | 消费与释放语义 |
|---|---|
| rpc-raw | 单次完整字节答复，适合可控大小的结果 |
| binary 内存资源 | 分块读写；封存后只读，共享底层分配。关闭全部引用及原生借用后释放驻留预算 |
| fs 文件引用 | 原生选择器授权，按区间读或向暂存文件写；每次操作的块缓冲独立回收，commit 后替换目标 |
| LLM 拉取流 | 队列满暂停生产；消费完再 next，不隐式累计全文。generate 是有聚合上限的便捷方法 |
| channel-raw / 广播 | 发送完成不表示业务消费完成；不具备端到端消费确认 |
| stdio / PTY | 进程与终端数据路径；控制行有队列和写入期限，不能作为无限制的大文件缓冲 |

前端使用 ctx.fs / bridge.fs 的文件引用；files.pick/save 与 onDrop 提供路径。Sidecar 以当前用户的系统权限自行读写文件，宿主管理其进程和通信生命周期。拖放尚不发放前端文件引用。

不可变资源可通过指定接收方、同插件、限时且一次性的票据交接；原生引用共享分配，预算不重复计费。图片工作还有限制并发、像素和编码缓冲的临时预算；这些预算不等于进程全部内存。数值与状态契约集中在 [BINARY-IPC](BINARY-IPC.md)。

后续若增加媒体访问或消费确认流，仍应复用资源授权、区间和在途预算。视频播放还取决于 WebView2 的容器/编码支持；当前未提供通用媒体 Range 入口。

## 生命周期和资源归属

| 所有者 | 持有什么 | 释放时机 |
|---|---|---|
| SDK cleanup scope | 插件取得的订阅、流及待完成资源获取 | 停用、激活失败或窗口 dispose |
| JS hub | 当前窗口的协议句柄、回调及配对请求 | 终止帧或显式关闭 |
| Rust session / PTY | 进程、端点、停止回调与线程 | 原生退出、Stop、断线或宿主退出 |
| FileHandles / Transfers | 文件、暂存写入、资源引用及借用 | 关闭、页面/调用者清理、提交或最后引用结束 |
| LLM runtime | 正在准备/执行的请求、HTTP 与有界队列 | 完成消费、取消、原生期限或调用者退出 |

发起资源获取前登记清理，晚到资源也要释放。激活失败与停用共用 releasePlugin；不能只删 JS Map 就认为原生工作已结束。主窗口逆序等待清理，窗口卸载并行发起关闭，共用幂等 Disposer。

普通 stdio Sidecar 跟随窗口生命周期。sidecars.start 创建的显式后台实例保留于页面刷新，插件停用或宿主退出时回收；不自动重放付费请求、不承诺跨宿主重启恢复任务。

显式退出先由原生 shutdown 协调器发起准备，主页面等待插件 deactivate 和逆序 cleanup，确认后再进入原有 Exit 回收。重启必须在准备后才调用 request_restart：Tauri 的重启退出码无法被 prevent_exit 延迟。跨插件并发、同插件停用合并，第一条退出意图生效；原生独立线程持有 10 秒总期限，不依赖 renderer 或 Tokio worker 回答。隐藏至托盘和页面刷新不发起准备。强退、断电及安装器直接结束进程仍需依赖后端检查点；详细契约见 [生命周期](plugin-dev/api.md#退出重启与保存)。

## 原生执行边界

宿主命令使用 async 入口，短时同步 IO 提交 blocking pool，持续 IO 使用独立线程，网络等待使用异步运行时。async fn 本身不会把内部同步 IO 变为非阻塞操作。PTY reader 与 waiter 分持读取和子进程职责，退出通知与原生资源回收分别验证。

Windows 浮窗展示经 host/windows.rs 在 UI 线程内更新 Tauri 状态；无激活操作还须保留同线程活动窗口及输入焦点，仅检查系统前台窗口不够。局部 Tao 补丁让 ShowWindow 遵守作用期间的 WS_EX_NOACTIVATE，维护范围和移除条件见 [补丁说明](../src-tauri/vendor/tao/README.toolkit.md)。

RPC 的等待超时只限制调用者等待；服务可以另有原生取消/期限。LLM 的 cancel、文件引用 close、Sidecar 写入期限按各自契约回收，不能由通用 timeout 推导“操作没有执行”，也不能自动重试有副作用的调用。

gateway_stats 按请求 ticket 跟踪执行阶段；ui_heartbeat 与 forensics 观察活性、保留现场并运行恢复阶梯。流、PTY 和网关各有入口，单一计数不能判断全应用状态。document.title 信标尚缺原生标题转发，no-beacon 不证明 JS 未运行；证据与恢复细节见 [冻结分析](FREEZE-ROOT-CAUSE.md)。

## 首屏与宿主启动

主窗口先挂载外壳并显示，再导入 boot、插件与完整组件工厂；隐藏页面的 rAF 不是显示前提。插件窗口和模型设置分别使用独立入口，不加载宿主发现/激活路径。Tailwind 源扫描固定在前端 src，避免原生构建缓存扩大首屏样式成本。测量方法与回归边界见 [启动分析](STARTUP-ANALYSIS.md)。

## 界面语言与偏好

Rust locale 持有 language 偏好并原子写入 preferences.json，保留其他偏好字段；主窗口可修改，插件只读。快照带修订号，客户端先订阅再读取、拒绝旧修订，接收更新不回写。IO 与托盘/标题主线程更新分开，语言初始化不阻塞首屏，切换不重启插件或中断会话。

宿主 Vue I18n 词典按页面预编译加载；插件翻译核心不依赖 Vue。ctx/bridge.i18n 的 onChange 同步返回取消函数，Sidecar 目前仅按需读取快照。当前 API 见 [插件语言接口](plugin-dev/api.md#我要让插件跟随宿主语言)，未完成翻译见 [升级计划](I18N-UPGRADE.md)。

## 进程管理职责

procman-supervisor.js 保存纯规则，procman-scheduler.js 拥有每次激活独立的 timer，procman.js 处理会话、持久化和终端视图。旧控制器销毁后，晚到的启动/退出回调不能重新挂定时器。重启前重新读取配置并保留重试次数；启动历史以实际取得 PTY 句柄为准。

## 存储并发与落盘

storage 按规范化文件路径串行化单次请求，同插件跨窗口共享锁，不同文件互不阻塞；写入通过同目录临时文件原子替换。仅文件不存在表示空数据，损坏/不可读内容返回 io，不静默覆盖。

连续 get → 修改 → set 不是事务，多宿主或外部程序也不受进程内锁保护；原子替换不等于断电耐久。参数与调用约定见 [存储](plugin-dev/storage.md)。

## 信任边界

插件当前按可信 JavaScript 运行，主窗口插件共享执行环境。JS 权限用于提前报告错误，Rust 校验服务声明与操作边界，但 WebView 的插件 id 仍由调用方提供；窗口 label 检查不隔离同一主窗口内的恶意代码。

原生 Sidecar 的实例身份由宿主绑定，管道检查本机连接、DACL 和实际 PID；这不构成对同用户恶意进程的完整沙箱。SDK 不返回模型 key，也不应据此宣称完整的恶意插件隔离。

若要支持不可信插件，应先设计执行上下文隔离与身份发放，而非只增加令牌或隐藏全局对象。历史证据见 [通信审计](archive/COMMS-AUDIT-2026-09-23.md)。

## 后续优先级

| 待收敛项 | 方向 |
|---|---|
| 拖放仅提供路径，暂无媒体入口 | 按实际需求接入原生授权与文件区间访问 |
| procman 会话与终端 UI 仍在同文件 | 保留现有规则/调度模块，按会话与视图继续拆分 |
| 内置商店直接读取宿主 store 并触发重扫 | 收敛宿主管理操作边界，不复制插件消息框架 |
| lib.rs 聚合命令、窗口和托盘 | 保持唯一启动/路由入口，逐步拆分窗口管理 |

## 验证方式

Node 检查运行 npm test，前端生产检查运行 npm run build。原生检查统一使用：

```powershell
cargo run --locked --manifest-path src-tauri/Cargo.toml --example <入口>
```

| 入口 | 验证对象 |
|---|---|
| host-checks | 原生服务与核心规则 |
| screen-checks | 截图坐标、目标和几何 |
| locale-checks / locale-rpc-checks | 偏好保存和真实原生语言管道 |
| pty-lifecycle-checks | ConPTY 启动、终止与资源回收；慢输出另加 -- --overflow-only 16000 |
| storage-checks | 并发读改写与失败后保留原文件 |
| llm-checks | 模拟 HTTP、取消、原生 Sidecar 与资源交接 |
| model-window-checks | 真实 WebView2 模型窗口；需要可用运行时 |
| window-checks | 外部前台、同线程活动窗口/输入框失焦计数与展示状态；需要 Windows 桌面 |
| shutdown-checks | 原生退出/重启保存顺序、重复请求、失联总期限与后台会话刷新保留/退出回收 |

测试验证可见行为、字段及枚举一致性，不要求 SDK 必须写成某种对象字面量。自动回归不等于真实供应商、安装升级或长期运行的验证。
