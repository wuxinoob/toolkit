# 排查手册 — 症状 → 查什么

**先看日志，再猜代码。** 这个项目有完整的观测通道，绝大多数问题看一眼就知道。

---

## 0. 三个观测点，按顺序用

### ① `%APPDATA%\com.tan18.toolkit\debug.log`

**排查运行期问题，先看这个文件。** 它是唯一在 webview 之外留痕的通道。

```
--- boot 2026-09-22T03:07:43.010Z ---
message plane: rpc, channel-json, channel-in, channel-raw, event-bus, stdio-line, pty-stream, in-process
boot timing (ms): debug 10 | reap 12 | uikit 399 | schemes 402 | builtins 429 | external 640 | hotkey 646
  plugin load (ms): builtin.procman 24 | builtin.streamlab 3 | …
boot ok: 7 plugins, 9 views, active=builtin.procman/procman
  plugin builtin.procman: active
  plugin my.plugin: error — [plugin:my.plugin] view "main" not declared in manifest.contributes.views
--- toolbox selftest … : 15/15 passed ---
```

**读法**：
- 每个插件一行状态。`error — <原因>` 就是答案，**不用去猜**
- **插件表 = 2 个内置（`builtin.procman` / `builtin.streamlab`）+ 你装的那些** ——
  所以「10 plugins」这类数字不该照抄，你自己机器上是多少就是多少
- `boot timing` 看哪一阶段慢；`plugin load` 看**哪个插件**慢
- 插件没出现 → 没被发现（看 [「插件没出现」](#插件没出现)）

### ② 应用内自检（dev 启动自动跑，也可手动）

```
await window.__toolbox.selftest()
```

15 项，覆盖信封契约、编解码、权限闸、存储、流、pty、会话表、视图注册、sidecar。
**改动底层后先跑它** —— 它比你的功能测试更早知道哪里断了。

### ③ `window.__toolbox`（调试句柄）

```js
window.__toolbox.store       // 插件表、视图表、booted…
window.__toolbox.events      // 事件总线
window.__toolbox.logger      // 日志
window.__toolbox.logs        // 最近日志
window.__toolbox.schemes     // 可用方案
window.__toolbox.transports
window.__toolbox.sessions    // 活会话
window.__toolbox.openStreams
window.__toolbox.selftest()
```

在**插件视图里**用 DevTools 控制台直接读 —— 这是看「宿主到底知不知道我的插件」
最快的方式。

---

## 插件没出现

按这个顺序查，每步排除一整类原因：

| 查什么 | 怎么看 |
|---|---|
| 1. 目录对吗 | `%APPDATA%\com.tan18.toolkit\plugins\<你的目录>\` |
| 2. `plugin.json` 在吗 | 宿主靠它发现你 |
| 3. 被禁用了吗 | 显式禁用是**持久**的，会在日志里说明 |
| 4. 加载抛错了吗 | 日志里 `plugin <id>: error — <原因>` |
| 5. `manifest.id` 和 JSON 一致吗 | 不一致时**以 JSON 为准**，有审计测试盯着 |
| 6. 视图声明了吗 | `ctx.registerView(id)` 要求 `contributes.views` 里有这个 id |

**点侧栏的 Rescan** 可以重新扫描，不用重启。

---

## 视图是空白 / 渲染报错

宿主会**捕获你 `render` 里的异常**，把错误写进容器：

> `View render error: <message>`

所以**先看内容区那行红字**，再看控制台。常见原因：

| 症状 | 原因 |
|---|---|
| 什么都没有，也没报错 | `ctx.registerView` 的 id 和 `contributes.views[].id` 不一致 |
| `render is not a function` | `ctx.ui` 解构错了 —— 是 `ctx.ui.render`，不是 `ctx.render` |
| 组件名不认 | 组件工厂的 tag 名 = `.tb-*` 类去前缀。`el('card')` ✓，`el('Card')` ✗ |
| 样式全丢 | 用了 Tailwind 工具类。**外部插件用不了**（见 [ui.md](ui.md)） |

---

## 启动慢

先看 `startup timing (ms since navigation)`：它记录从导航开始的 HTML、入口、外壳导入、DOM 挂载、窗口显示和宿主导入时刻。差值可以定位首屏之前的等待；`shown` 表示前端显示命令成功返回，缺失时应检查显示错误。

如果 `html` 很早而 `entry` 很晚，先看 `startup CSS requests (ms)`。2026-11-05 已复现 Tailwind 默认全仓库扫描时包含 3.38 GB 文件，造成十余秒 CSS 生成；当前样式入口已把源限定到 `src`。构建缓存不应成为样式源，细节见 [启动分析](../STARTUP-ANALYSIS.md)。

再看 `boot timing` 和 `plugin load`，它们只覆盖进入 `boot()` 后的阶段：

```
boot timing (ms): debug 10 | reap 12 | uikit 399 | schemes 402 | builtins 429 | external 640 | hotkey 646
  plugin load (ms): builtin.procman 24 | builtin.streamlab 1600 | …
```

**内置插件的加载是串行 await 的**（`reconcilePlugins` 的 built-in pass）—— 一个插件的 `activate()` 慢，
**后面所有插件**的视图都要等它。所以「我的插件让别人的插件也出不来」是真会发生的。

`boot timing` 是累计值，阶段耗时需减去前一项。完整组件词汇表由 boot 统一初始化并标记为 `uikit`；`plugin load` 反映单个插件的加载和激活，不包含首屏之前的全部模块请求成本。

主窗口在外壳 DOM 就绪后显示，再导入宿主和插件；显示不依赖隐藏页面的动画帧。启动结构与本机修复前证据见 [启动分析](../STARTUP-ANALYSIS.md)。

**改法**：
- 慢活（网络、子进程、大文件）不要在 `activate()` 里 await
- 先 `ctx.registerView()` 把视图注册出来，再异步补内容
- 宿主侧另有一个**兜底**：窗口 5 秒内没被前端显示就强制显示，
  所以插件卡死不会让应用完全打不开

### `loadUiKit()` 的并行化：改了，但**收益未验证**

它原本是 `for (…) await load()` —— 几百个组件模块**逐个**加载。已改成
`Promise.allSettled` 并行。

**实测（并行版）**：177 个模块，`sumMs 217535` 而 `windowMs 3223` ——
**67 倍重叠**，说明确实在并行。

**但「省了多少」我没测出来**：两次测量之间 Vite 的转换缓存会互相污染，
而我的应用启动不稳定，所以拿不到干净的串行对照。

**而且有个更可能的解释**：瓶颈也许在 **Vite 的转换队列**（单线程）——
那样并行化请求帮助有限。**要下结论得先拿到串行基线。**

---

## 权限被拒

错误信息是**可读的**，直接告诉你缺什么：

> `[plugin:my.plugin] permission denied: rpc:proc`

**两道闸口都要过**：

1. **JS 侧 `ctx`** —— 快速失败，给你这句话
2. **Rust 侧 `host/registry.rs`** —— 权威、fail-closed

所以**光改 `plugin.json` 不够** —— 插件首次加载时要向宿主注册，注册用的就是那份清单。
改完权限**要重新加载插件**（Rescan 或重启）。

**别加不必要的权限**：订阅、读自己的热键、关自己开的流都**不要**权限
（见 [manifest.md](manifest.md#permissions--权限清单)）。

### 全都缺权限？先看**编译出来的** ACL，不是源文件

如果报的不是某一个权限，而是**每个窗口 API 都缺** ——
`core:event:allow-listen`、`core:window:allow-get-all-windows`、`pty:allow-spawn` ——
那问题不在插件的清单里，而是**整个 capability 集合没进二进制**。

Tauri 运行时**不读** `capabilities/*.json`：`tauri-build` 把它们编译成
`OUT_DIR/capabilities.json`，`generate_context!` 再嵌进可执行文件，
而 **Cargo 会缓存这个结果**。所以「源文件正确」和「跑起来的应用有权限」是两件事 ——
源文件对不上产物的时候，**每个测试都通过、而运行时什么都干不了**，
症状看起来就是「插件全坏了」。

**判据**：

```bash
for f in src-tauri/target/debug/build/toolbox-*/out/capabilities.json; do
  echo "$(wc -c < "$f")  $f"
done
```

最新那个应该是**上千字节**的 JSON。**`2` 就是 `{}`** —— 空 ACL：
那次构建读到的 `capabilities/` 是空的（文件被误删、checkout 到一半、
或构建正好撞上写入）。产物里还带着时间戳，能对上是哪一次构建干的。

**修**：

```bash
cargo clean -p toolbox
cd src-tauri && cargo build
```

`tests/capabilities.test.mjs` 现在盯着这件事：它把**编译出来的** ACL 和磁盘上的
`capabilities/*.json` 逐条对比，所以「源文件看着对、产物是空的」会直接测失败，
并告诉你上面这条修复命令。**它替代不了重启应用** —— 清完记得重新构建。

---

## 窗口开不出来

| 错误 | 原因 |
|---|---|
| `window url must be the plugin-window page` | `url` 不是 `pluginwin.html?plugin=…`。`index.html` 是外壳那一页，不是这个 |
| `window option(s) not allowed: xxx` | 用了白名单外的选项，**报错会告诉你是哪个** |
| `window "x" create failed` | 看 payload —— 通常是 label 冲突或窗口参数非法 |
| 窗口开了但空白 | 插件窗口加载的是 `pluginwin.html?plugin=<id>&label=<label>`，**三个参数都不能少** |

自绘标题栏时别忘了 `decorations: false`，否则你会画两条标题栏。

---

## 弹层颜色不对 / 弹窗没跟随插件主题

**症状**：按钮是紫的，弹出的对话框是蓝的。

**原因**：`contributes.theme` 作用在 `[data-plugin="<id>"]` 子树上，
而 Dialog / Dropdown / Tooltip **默认 teleport 到 `document.body`** —— 出了那个子树。

**改法**：给这些组件传 `portalTo`，指向你自己的容器。
用**组件工厂**搭的界面宿主已经代办了；**手写**这些组件时要自己传。

---

## 边框是纯黑色 / 颜色不跟随主题

**症状**：某个控件的边框是近黑色，其他控件正常。

**原因**：Tailwind v4 的 preflight 把 `border-color` 默认成 **`currentColor`** ——
写了裸 `border`、没写颜色的元素，边框 = **文字色**。

**改法**：写颜色。用令牌（`var(--color-line)` / `var(--color-line-strong)`），
不要写死颜色 —— 写死就不跟随主题了。

**判据**：`getComputedStyle(el)` 里 border 和 color **是同一个值** → 就是它。

---

## 滚动条出现在奇怪的地方 / 侧栏跟着滚

**症状**：多出一条滚动条，拖它的时候侧栏也跟着动。

**原因**：一个 `overflow: auto` 的盒子里有 `position: absolute` 元素，
**而这个盒子 `position` 是 `static`**。CSS 规范：**滚动容器只裁剪
「以它为包含块」的绝对定位后代** —— 成为包含块需要 `position` 非 static。
所以那些绝对定位元素**逃出了裁剪**，把**文档**撑高了。

**改法**：给滚动容器加 `position: relative`。

**判据**：`document.documentElement.scrollHeight > clientHeight` 但你没想让它能滚。

---

## 滚动条几乎看不见 / 用错了令牌

**症状**：侧栏的滚动条几乎不可见，但页面其他地方的滚动条很清楚。

**原因**：`ScrollArea` 的滑块由 reka-ui 画，**不是浏览器画的** ——
所以 app.css 里的 `::-webkit-scrollbar-thumb` 规则**到不了它**。
上游给它的类是 `bg-border`，即**分隔线令牌**。而本项目的 `--border`
被刻意调到「刚好还能看出是边界」那么轻 —— 于是滑块就消失了。

**判据**：同一个界面上，原生滚动条清楚、`ScrollArea` 的滑块看不见 → 就是这个。

**教训（可推广）**：`--border` 是**区域分隔线**，`--input` / `--line-strong`
是**控件**。**滚动条滑块、拖拽把手这类「要能找得到」的东西，不能用分隔线令牌。**
本项目已把滑块改成 `--line-strong`，和原生滚动条一致。

## 拖拽文件没反应 / `ondrop` 从来不触发

**症状**：按 Web 习惯写了 `ondragover` / `ondrop`，**什么都没发生，也不报错**。

**原因**：Tauri 的窗口配置里 `dragDropEnabled` **默认是 `true`** ——
它会**接管整个 webview 的原生拖放**，于是 HTML5 的拖放事件被**静默压制**。
要读拖进来的文件，得用 Tauri 自己的事件：

```js
const unlisten = await getCurrentWebview().onDragDropEvent((e) => {
  if (e.payload.type === 'drop') console.log(e.payload.paths);   // 路径数组
});
```

`onDragDropEvent` 是**核心 API**（`@tauri-apps/api/webview`），**不需要插件**。
payload 是判别联合：`{type:'over', position}` / `{type:'drop', paths}` / `{type:'leave'}`。

**反过来**：要**用 HTML5 拖放**，就得把 `dragDropEnabled` 设成 `false` ——
两者只能选一个。

注意拖放只给路径，不给内容。前端可重新通过 `ctx.fs.open()` 选择文件取得引用；Sidecar 可以直接读取路径，见 [文件读写](api.md#文件读写-ctxfs--bridgefs)。

## 想知道「我的调用到底发出去了吗」——打开通信 trace

**默认关闭**，两种打开方式：

```js
window.__toolbox.hub.setTrace(true)                       // 本会话
localStorage.setItem('toolbox.traceRpc', '1')             // 持久（下次重载生效）
```

然后 `debug.log` 里会出现**每一种消息**，不只是 RPC：

```
rpc   -> my.plugin storage/get 3ms ok
pub   -> my.plugin event-bus "my.topic" {"n":1}
sub   <- my.plugin event-bus "my.topic"
evt   <- my.plugin in-process "my.topic" {"at":1727…}
open  -> my.plugin pty-stream ch=term provider=pty
frame <- my.plugin pty-stream ch=term 48B
end   <- my.plugin pty-stream ch=term
```

**`->` 是插件在发，`<-` 是插件在收。**

**这是 `debug.log` 里唯一能看到「你没写的那些消息」的地方** ——
插件的 `ctx.log` **不在这个文件里**（它只到 webview console），它反映的是作者**想**说什么；
而 trace 反映**实际发生**了什么，包括权限拒绝和**到达的每一帧**。

**读法**：

| 种类 | 是什么 | 什么时候看它 |
|---|---|---|
| `rpc` | 一次请求/响应 | 「我的调用到了吗、宿主回什么」 |
| `pub` / `sub` | 发/订阅事件 | 「广播发出去了吗、我订上了吗」 |
| `evt` | **到达的事件** | 「我订阅了但没反应」→ 看有没有这一行 |
| `open` / `frame` / `end` | 流：开、**每一帧**、结束 | 「终端没输出」「sidecar 没回话」 |
| `frame` 后面的 `48B` | 帧大小 | 有帧但是 0B → 对端发了空 |

**`evt` 和 `sub` 的区别是关键**：`sub` 只说明你订阅成功了，
**`evt` 才说明消息真的到了**。「订上了但收不到」和「根本没订上」是两类完全不同的 bug，
没有 trace 时它们看起来一模一样。

**rpc 的 outcome**：

| 看到 | 意思 |
|---|---|
| `ok` | 网关放行，服务正常返回 |
| `err: … lacks permission …` | **权限闸拒绝了** —— 你的 `plugin.json` 少了这条 |
| `err: … is not registered …` | 插件没注册成功，宿主 fail-closed 拦下了 |

**第一列是「调用方自称的身份」，不是宿主核实的身份。** 一个 `__host__` 出现在插件的
调用里就是伪造的形状 —— 见 [COMMS-AUDIT](../archive/COMMS-AUDIT-2026-09-23.md)。

**payload 会被截断到 80 字符** —— 够你认出「是不是我以为的那条消息」，
又不会把日志刷爆（也不至于让一个 token 落进文件）。

**观测者不会变成参与者**：trace 自身抛错（sink 坏了）会被吞掉，
不会连累它正在观测的那次调用。

**第一列是「调用方自称的身份」**，不是宿主核实的身份。这个区别很重要，
所以 trace 刻意把它印在最前面。

**`host/write_debug_log` 不记** —— trace 自己就是靠它写日志的，记它会无限递归。

## 现场验证插件：`tests/fixtures/plugins/fileprobe/`

自检跑在 webview 里、没有用户，所以**原生对话框**和**系统拖放**它覆盖不到。
`fileprobe` 就是那另一半：装上去点几个按钮、拖一个文件，
结果同时写视图和 `debug.log`。

**它的模式值得抄**：接口存在性检查放在 `activate()` 里，
**任何一项失败 → 插件行是 `error` 而不是 `active`** ——
启动日志直接告诉你，不用点任何东西。

## 改快捷键时，已注册的全局热键仍会被触发

**现象**：在 Settings 里改一个热键，刚按到某个组合，**别的功能先被触发了**。

**原因**：全局热键是**操作系统级**的。当一个键已经是注册中的全局热键，
按下它时**事件在 OS 层就被截走了，webview 根本收不到** ——
所以设置页的输入框没有任何办法阻止它。

**这不是 bug，是全局热键的定义。** 绕开办法：

1. **先关掉那个热键**（Settings 里关掉开关），再改另一个
2. 或者用一个不含该键的组合

**设置页的捕获行为**：点击输入框进入捕获；**Escape 退出且不改动**；
**Backspace/Delete 清空绑定**；按到**第一个非修饰键**就提交组合
（修饰键单独按不会提交 —— 否则按下 ctrl 的那一刻就被当成组合了）。

## 浏览器里测不出来

**headless 浏览器打 dev server 只能看到「页面」，看不到「app」** ——
插件激活、原生权限闸、窗口布局都不存在。

**所以浏览器复现不了的问题，别继续在浏览器里找。** 用 WebView2 的远程调试进真实 app：

```bash
WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=9222" npm run tauri dev
node scripts/app-eval.mjs "return { views: window.__toolbox.store.views.length }"
```

`scripts/app-eval.mjs` 零依赖，表达式按 **async 函数体**求值（`await` 和 `return` 都能用）。

**判断「是代码还是环境」的顺序**：

1. 同一份代码在**浏览器**里能渲染吗？能 → 前端没问题
2. `npm run test` 过吗？`cargo check` 过吗？
3. 都过 → 去查环境（WebView2 profile、代理、运行时版本）

---

## 改完代码不生效

| 情况 | 处理 |
|---|---|
| 改了 `src/plugins/*.js`（内置） | Vite HMR 自动重载 |
| 改了**外部插件** | 点 **Rescan**（宿主会按 digest 判断是否需要重载） |
| 改了 `plugin.json` 的**权限** | 重新加载插件（注册要重来） |
| 改了 Rust | 重编译（`tauri dev` 会自己做） |
| 改了 `app.css` | HMR，但 Tailwind 要重新扫描，稍慢 |

**HMR 整页重载会留下宿主的会话孤儿**（旧 JS 上下文没了但宿主进程还活着）。
宿主已经在 `boot()` 里自动回收，日志里会有一行 `reaped N session(s)` ——
**看到它是正常的，不是错误**。

## 子进程「响了一声」——查到哪一步了

**症状**：跑着进程时在插件页之间来回切，偶尔听到一声「滴」（约 120 ms）。

### 一、这个应用自己不会响 —— 可验证，不是承诺

```bash
# 依赖树里没有任何一处打开音频（0 命中即证明）
rg -c "new AudioContext|createOscillator|new Audio\(" node_modules --glob "*.js"
# xterm 只把 BEL 变成一个事件：`onBell` 会 fire，但没有订阅者，也没有 Beep
rg -o -F "onRequestBell" node_modules/@xterm/xterm/lib/xterm.js
```

所以 `\x07` 在这条链路上是**沉默的**：从 pty 读出来、交给 xterm、让 `onBell`
空放一枪。传输层顺手把它吃掉并记数（`consumeBell`，理由写在
`src/protocol/transports/pty.js`），值公布为 `handle.bells()`，procman 把它显示在
**Config ▾** 抽屉里（`bell` 一行，只在非零时出现）。

**读这个数**：一直涨 = 字节到过我们这里；**一直是 0 却还能听见** = 声音没经过这条流，
只可能来自子进程自己（Win32 `Beep()`）或控制台宿主（conhost）。

### 二、已经修掉的一个真 bug：切页面时往运行中的子进程里灌「幽灵输入」

**实测**（一次一量，不是推理）：每次切回 procman 视图，新造出来的 xterm 都会把
回放里的内容当成**实时会话**——于是往仍然在跑的 shell 的 stdin 里写进两段过期转义序列：

| 写进去的 | 它是怎么来的 |
|---|---|
| `ESC[1;1R` | 回放里有开机时那条 DSR（`ESC[6n`）查询，新终端**又回答了一次** |
| `ESC[O` | 回放里有 `ESC[?1004h`（焦点上报开关），新终端因此把模糊当成事件上报 |

5 次切换 = 10 段；修好后 3 次切换 = **0 段**。修法在
`src/plugins/procman.js`：回放时**静音终端的应答通道**（`session.replaying`），
并从回放里剥掉「会让终端回话」的序列（`REPLAY_STRIP`）。

**为什么这无论如何都得修**：回放是「画面」，不是「对话」。回答历史里的提问，
等于往一个还在运行的进程 stdin 里塞垃圾——任何把回放当实时的终端都有这个问题。

### 三、怎么量「到底有没有响」

耳朵不能复现，探针能。`scripts/audio-peak.ps1` 轮询默认播放设备的峰值表
（WASAPI），把每一次响声变成一条带时间戳的记录：

```powershell
powershell -File scripts/audio-peak.ps1 -Seconds 4 -SelfTest   # 先自检，再相信它
powershell -File scripts/audio-peak.ps1 -Seconds 30            # 然后一边复现一边监听
```

**自检必须过**：第一版探针只放 `Console.Beep()`，结果**一声都没看到**——
也就是说这台机器上「听得到的」是系统方案的 WAV 事件，不是合成音。
一把没有刻度的尺子会「证明」任何结论，所以自检放在用法里。

驱动界面用 `scripts/app-eval.mjs`，**注意要指定窗口**：插件窗口也是 CDP 里的一个
page，不指定就会评估到它身上（那里没有 `window.__toolbox`，每个探针都报 undefined）：

```bash
node scripts/app-eval.mjs --target Toolbox "return [...window.__toolbox.procman.state.sessions.values()]"
```

### 四、还没证明的部分（写清楚，别当结论）

- 现象侧：修之前两个监听窗口各测到 **2–3 声**，修完之后四个窗口（每次 6–9 回切换）
  全部**静默**。
- 但把同样的字节按同样的时机重新注入（18 段），以及把终端压到当时的 26 行，
  **都没能复现那一声**。

所以目前的结论是：**幽灵输入是真 bug、也确实按你描述的时机发生，而且它消失了；
但它是不是那一声「滴」，还没有被证明。** 要收口只需要一次带数据的复现：
用上面的探针监听 30 秒、同时复现一次，把输出（时间戳 + 次数）发回来。


## 排查常驻浮窗和跨窗消息的负载

2026-12-21 的护眼插件对照中，重复传图和循环动画各自增加了资源开销。下面的方法也适用于时钟、下载进度和常驻工具栏。

1. 先保持窗口数量和配置一致，依次测静止、固定指针平移外部窗口和拖动标题栏。记录窗口位置更新、调用时间 P95、宿主进程树及 WebView 子进程 CPU。每次只改一个因素，交换顺序再测。窗口位置通知不能当作显示帧率。
2. 在**离线测试**里用 `new TextEncoder().encode(JSON.stringify(sample)).byteLength` 计算代表性事件的字节数。分别放入小配置和约 1 MB 的合成图片。不要在实际发送路径额外序列化，也不应把图片、剪贴板或消息正文写入日志。
3. 将倒计时、进度等高频状态做成小而完整的快照。把图片和长文本从嵌套配置、缓存键和去重键一并移走。用短版本号关联资源，接收方先订阅、再请求，在重开和丢包后补发，忽略迟到的旧版本。总线发布成功只代表宿主派发完成。主题用于分流，不提供资源访问控制。
4. 将间歇性命令、逐帧指针事件和资源应答分开，按[事件接口](api.md)订阅确切主题。旧宿主可能仍会在每个窗口解析后再筛选。用失效标记合并尺寸读取，字体加载、DPI 或实际尺寸变化时重新测量。抬起指针后丢弃迟到的拖动回调。
5. 保留计时和必要的唤醒消息。隐藏展示页可以跳过相同状态的样式写入。检查透明窗口上持续变化的阴影、模糊和无限动画，试测常亮图标和只在状态变化时触发的短动画。确认休息页或菜单重新显示时能立即绘制最新状态。

回归至少覆盖首次消息丢失、关闭后重开、快速切换图片、同图重复保存、主题切换、缩放、锁定和休息页显隐。不要为了修复单个插件的绘制问题，一次性取消整个宿主的后台策略。

涉及后台浮窗、全局鼠标监听或跨窗口消息时，参照 [常驻插件的性能设计和回归](performance.md) 分离输入、渲染和系统负载。
