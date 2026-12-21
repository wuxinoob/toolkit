# 通信接口清单

本文只维护原生命令、服务动作和传输入口。参数与返回值见 [插件 API](plugin-dev/api.md) 和 [字段契约](../sdk/contracts.json)；模块职责与已知限制见 [架构](ARCHITECTURE.md)。历史评审收录于 [archive](archive/README.md)。

## 1. 原生入口：32 个命令

范围为 src-tauri/src 下的宿主命令，包含模型设置与语言偏好。项目内 PTY 插件另有兼容命令，不计入本表；生命周期见 [冻结根因](FREEZE-ROOT-CAUSE.md)。

| # | 命令 | 用途 | 谁调用 | 在网关内 | 闸口 |
|---|---|---|---|---|---|
| 1 | `plugin_rpc` | JSON 服务网关（信封进、信封出） | `rpc` 方案 | — 它本身就是网关 | `rpc:<svc>` |
| 2 | `plugin_rpc_raw` | **一次性二进制读**：同一个服务表、同一道闸口，答复是字节而不是信封（图片、文件块） | `rpc-raw` 方案 | — 字节答复网关 | `rpc:<svc>` |
| 3 | `plugin_stream_open` | 开一条 json-envelope 推送流 | `channel-json` 方案 | ✗ 需携带 `Channel` 句柄 | `rpc:stream` + 提供者自己的 |
| 4 | `plugin_stream_open_raw` | 开一条 raw-binary 推送流 | `channel-raw` 方案 | ✗ 同上 | 同上 |
| 5 | `plugin_stream_close` | 取消一条流 | 两个 channel 方案的 `close()` | ✗ 同上 | `rpc:stream` |
| 6 | `plugin_dialog` | 原生对话框和选定文件的 SHA-256（`ctx.files.pick/save/message/sha256`） | 公共插件 SDK | ✗ 专用命令 | `rpc:dialog` |
| 7 | `plugin_register` | 上报插件声明的权限 | `lifecycle.loadPlugin` | ✗ 加载期引导 | — |
| 8 | `plugin_reap_orphans` | 回收上一次前端上下文的窗口会话，保留显式后台实例 | `boot()` | ✗ 宿主内部操作 | 仅主窗口 |
| 9 | `plugin_scan` | 扫描磁盘插件目录（读 manifest **+ 每个入口文件**算 digest） | `host/external.js` | ✗ 同上 | — |
| 10 | `plugin_info` | 按 id 查**一个**插件的位置（只读 manifest） | `pluginwin-host.js` | ✗ 同上 | — |
| 11 | `plugin_read_entry` | 读插件入口源码 | 同上 | ✗ 同上 | — |
| 12 | `plugin_open_dir` | 打开插件目录 | `SettingsView` | ✗ 同上 | — |
| 13 | `host_autostart_get` | 读开机自启状态 | `SettingsView` | ✗ 同上 | 仅主窗口 |
| 14 | `host_autostart_set` | 设置开机自启（返回 OS 的**实际**状态，不是请求值） | `SettingsView` | ✗ 同上 | 仅主窗口 |
| 15 | `host_update_check` | 问一次有没有新版本（只回答，不改状态） | `host/updater.js` | ✗ 同上 | 仅主窗口 |
| 16 | `host_update_install` | 下载并安装更新（**先停掉所有会话**，安装器随后硬退出并重启） | 同上 | ✗ 同上 | 仅主窗口 |
| 17 | `host_diag` | **诊断**：主线程还在泵消息吗、各窗口渲染器还活着吗（读窗口标题，**不经过 IPC**）、网关里有几个调用在途、最老的那个是什么（含发起窗口 `svc/act@label`）、会话表能不能拿到锁 | `boot.js` 看门狗、宿主恢复阶梯 | ✗ 不走网关（网关可能正是坏的那层） | — |
| 18 | `host_note` | 往 `debug.log` 写一行，**不经过网关**：网关坏掉时，唯一还写得进去的证据通道 | `boot.js` 的 `report()` | ✗ 只碰文件 | 仅主窗口 |
| 19 | `host_window_create` | 插件窗口创建入口，继承主窗口的 `additionalBrowserArgs`；模型设置使用独立的宿主窗口路径 | `ctx.windows.create` | ✗ 宿主内部操作 | 仅主窗口 |
| 20 | `plugin_binary_control` | 预留容量或关闭内存会话 | `binary.open` / `close` | 窗口与插件归属 | `rpc:binary` |
| 21 | `plugin_binary_write` | 原始请求体按偏移写块 | `transfer.write` | 同上 | `rpc:binary` |
| 22 | `plugin_binary_read` | 读取有界字节块 | `transfer.read` | 同上 | `rpc:binary` |
| 23 | `plugin_fs_control` | 原生选择、文件状态、提交和关闭 | `fs.open` / `createWriter` / `stat` / `commit` / `close` | 窗口与插件归属 | `rpc:fs` |
| 24 | `plugin_fs_read` | 从文件读取指定区间 | `file.readAt` | 同上 | `rpc:fs` |
| 25 | `plugin_fs_write` | 原始请求体写入暂存文件 | `writer.write` | 同上 | `rpc:fs` |
| 26 | `host_window_present` | 在事件线程设置可聚焦状态或无激活显示窗口 | `ctx.windows.create` / `control` | 宿主窗口管理 | 仅主窗口 |
| 27 | `host_llm_open` | 打开固定宿主模型设置窗口 | Settings | 宿主管理 | 仅主窗口 |
| 28 | `host_llm_admin` | 模型配置、凭据写入和短测试 | 独立模型设置页 | 宿主管理 | 仅 `host-llm-settings` 窗口 |
| 29 | `host_locale_get` | 读取宿主语言快照与修订号 | 各 WebView 入口 | 宿主偏好 | 只读；不含插件业务数据 |
| 30 | `host_locale_set` | 原子保存语言偏好，更新托盘并广播新快照 | Settings 语言选择 | 宿主偏好 | 仅主窗口 |
| 31 | `host_shutdown_pending` | 读取尚未完成的退出准备请求，补上页面监听安装前的请求 | `host/shutdown.js` | 宿主生命周期 | 仅主窗口 |
| 32 | `host_shutdown_complete` | 确认指定退出准备请求结束，不表示所有数据均持久化成功 | 同上 | 宿主生命周期 | 仅主窗口；请求编号必须匹配 |

插件通过公共 SDK 使用数据入口，宿主通过管理入口加载插件、管理窗口和偏好。命令的异步与阻塞工作分工见 [原生执行边界](ARCHITECTURE.md#原生执行边界)。

## 2. 网关背后的服务：12 个服务 / 54 个动作

JSON 动作来自 Service::actions，字节动作来自 binary_actions，两者不相交。原生 Sidecar 列表示已实现 sidecar_handler，连接仍须具有相应权限。

Sidecar 列不表示 WebView 的字节动作也经控制管道开放；原生截图使用 capture_resource 与资源 raw lane。每个连接的实际动作以其 host/schema 为准。

| 服务 | JSON 动作 | 字节动作 | 原生 Sidecar 注册 | 用途 |
|---|---|---|---|---|
| `storage` | `get` `set` `remove` `keys` | — | — | 插件 JSON KV |
| `host` | `info` `paths` `write_debug_log` `sessions` `stop_session` `plugins` `schema` `unregister` | — | — | 元数据、发现和宿主管理 |
| `binary` | `open` `seal` `stat` `close` `close_all` `identity` `export` `import` `revoke` | — | 支持 | 内存资源及一次性交接 |
| `llm` | `profiles` `start` `next` `cancel` `cancel_all` | — | 支持 | 授权模型与拉取流 |
| `i18n` | `get` | — | 支持 | 只读宿主语言快照 |
| `proc` | `spawn` `send` `recv` `kill` `kill_all` `list` | — | — | Sidecar stdio 与后台进程 |
| `stream` | `close` `providers` `list` `session_open` `session_close` `open_in` `write_in` `close_in` | — | — | 推送流、会话登记及批量上行 |
| `bus` | `publish` | — | — | 跨窗口广播 |
| `hotkey` | `register` `unregister` `unregister_all` `list` | — | — | 宿主代注册的全局热键 |
| `notify` | `send` | — | — | 操作系统通知 |
| `clipboard` | `read` `write` `formats` | `readImage` | — | 文字、格式与 PNG 图片 |
| `screen` | `monitors` `windows` `pointer` `capture_resource` | `capture` | 支持 | 坐标、窗口与截图 |

Sidecar 的 host/schema 是管道内独立的能力发现入口，不表示整个 host 服务向原生进程开放。文件区间读写属于专用 fs 命令，不是一个 fs JSON 服务；Sidecar 自行读写本地文件。

## 3. 方案表：9 个方案

| 方案 id | 载体 · 编码 | 方向 | 能力 |
|---|---|---|---|
| `rpc` | invoke · json-envelope | ↑ | requestResponse, ordered |
| `rpc-raw` | invoke · raw-binary | ↑ | requestResponse, binary, ordered |
| `channel-in` | **invoke（批量）** · json-envelope | **↑** | **uplink**, ordered |
| `channel-json` | channel · json-envelope | ↓ | push, ordered, crossWindow |
| `channel-raw` | channel · raw-binary | ↓ | push, binary, ordered, crossWindow |
| `event-bus` | event · json-envelope | ↓ | push, crossWindow |
| `stdio-line` | stdio · line-json | ↕ | requestResponse, push, pull, ordered |
| `pty-stream` | pty · raw-binary | ↕ | push, binary, ordered, requestResponse |
| `in-process` | in-process · object | ↓ | push |

流提供者为 `ticker`（JSON/raw）、`blob`（raw）、`clipboard`（JSON）；clipboard 另需 rpc:clipboard。批量上行 sink 为 `proc`，每帧写为一行 JSON。参数和预算通过 schema 发现，并在 [插件 API](plugin-dev/api.md) 与 [协议](PROTOCOL.md) 定义。

binary、fs 的原始请求体及 Sidecar raw lane 是数据入口；原生管道复用服务契约，不增加 WebView scheme。详细分帧与释放规则见 [二进制资源](BINARY-IPC.md) 和 [Sidecar 协议](LLM.md#通用协议与流控)。

## 4. 权限与窗口边界

服务通常要求 `rpc:<svc>`，流同时校验提供者自己的权限。组合能力可要求多个权限，例如 screen.captureResource 需要 rpc:screen 和 rpc:binary；完整清单以 [manifest](plugin-dev/manifest.md#permissions--权限清单) 为准。

host/stop_session 与 host/unregister 只接受宿主身份。模型凭据与偏好管理分别由固定宿主窗口和主窗口独占；这些入口不属于插件 RPC 服务。主窗口窗口身份检查与插件权限检查有不同用途。

ctx.windows 只在主窗口 SDK 提供，要求 win:manage；当前 control 不按插件验证目标窗口归属。插件按可信代码运行，现有权限、窗口 label 和原生 Sidecar PID 检查的边界见 [信任边界](ARCHITECTURE.md#信任边界)。

## 5. 能力发现与字段契约

- WebView 的 schema() 需要 rpc:host，描述宿主支持的服务、动作、字节动作、流提供者、sink、错误码和能力预算；列出能力不表示当前插件获准调用。
- Sidecar 的 host/schema 只列此连接已注册且获准使用的服务与动作，不提供 fs 管理接口或凭据操作；保存的 schema 也不能代替每次原生授权检查。
- schema.contracts 复用 sdk/contracts.json；仅覆盖列出的动作与字段。平台、跨字段约束、资源状态、动态预算和用户模型授权继续由运行时检查。
- 主窗口 ctx 与插件窗口 bridge 的共享能力只实现一次；名称、异步返回与窗口差异以 [对等表](plugin-dev/bridge.md) 为准。参数默认值与错误语义以 [插件 API](plugin-dev/api.md) 为准。

## 6. 验证与维护

tests/hygiene.test.mjs 核对命令名，tests/plugin-docs.test.mjs 核对服务/动作/字节动作/原生注册和 SDK 对等表，tests/api-contracts.test.mjs 检查生成类型与正反例。新增接口时同时更新此清单、相关 API 页和字段定义，步骤见 [维护说明](plugin-dev/MAINTENANCE.md)。

确定性测试与真实原生回归的范围不同；操作系统、供应商 API 和安装环境的实测结果记录在 [开发记录](DEVELOPMENT-LOG.md)，不在当前接口清单中维护测试总数或旧环境排查过程。
