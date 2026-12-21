# The toolbox message protocol

One envelope, 9 schemes, a table-driven gateway. This document is the contract;
`src/protocol/` (JS) and `src-tauri/src/protocol/` (Rust) are its two mirrors,
and both validate the same rules.

---

## 1. The envelope

```jsonc
{
  "v": 1,                 // protocol version — mismatches are rejected up front
  "kind": "req",          // see the kind table
  "id": 7,                // req/res/err correlation
  "ch": "calc-view",      // stream / session channel id
  "svc": "storage",       // service name (req)
  "act": "get",           // action name (req)
  "topic": "eyecare.state", // broadcast topic (evt)
  "code": "div_by_zero",  // machine-readable failure
  "msg": "…",             // human-readable failure
  "p": { }                // payload: any JSON value, or raw bytes on a binary wire
}
```

Fields are **omitted** rather than set to null, so the wire form is stable and a
round trip is lossless.

### Kinds and their requirements

| kind | direction | requires | meaning |
|---|---|---|---|
| `req` | plugin → host | `id`, `svc`, `act` | a service call |
| `res` | host → plugin | `id` | successful reply |
| `err` | both | `id` **or** `ch` | failure (reply, or mid-stream) |
| `evt` | host → plugin | `topic` | fire-and-forget broadcast |
| `data` | host → plugin | `ch` | one stream chunk |
| `end` | host → plugin | `ch` | stream finished successfully |
| `exit` | host → plugin | `ch` | the stream's process exited (code in `p`) |

`end`, `exit` and `err` are **terminal**: after one the stream is deregistered
host-side and the consumer's `onEnd` fires exactly once.

Validation lives in exactly one place per side — `Envelope::validate` and
`validate()` — so both reject the same malformed shapes. Neither the transports
nor the services re-implement these rules.

---

## 2. The two axes

```
transport (how bytes move)  ×  codec (how a message is framed)
```

| codec | wire | used by |
|---|---|---|
| `json-envelope` | one JSON object per message | `invoke`, `Channel<Envelope>` |
| `line-json` | one JSON object per `\n` line | sidecar stdio pipes |
| `raw-binary` | byte payload; channel-raw streams add a kind byte, one-shot answers do not | raw Channel, PTY bytes and rpc-raw |
| `object` | by reference, no serialization | the window-local bus |

Keeping these apart is what makes the schemes interchangeable: the same
producer serves `channel-json` and `channel-raw` unchanged, because only the
sink changes.

### Codec costs

Run `npm run bench` to measure codecs on the current environment. It measures serialization and framing, not Tauri IPC or WebView delivery, and is kept outside deterministic tests. Raw views can avoid an extra JavaScript decode copy; this does not imply zero-copy IPC. Line JSON requires line framing, while control envelopes carry structured fields. Choose by data semantics and measured workload rather than a historical timing ratio.

---

## 3. The scheme table

Declared in `src/protocol/registry.js`, one implementation per scheme in
`src/protocol/transports/`.

| id | transport · codec | dir | capabilities |
|---|---|---|---|
| `rpc` | invoke · json-envelope | up | `requestResponse`, `ordered` |
| `rpc-raw` | invoke · raw-binary | up | `requestResponse`, `binary`, `ordered` |
| `channel-in` | invoke (batched) · json-envelope | **up** | `uplink`, `ordered` |
| `channel-json` | channel · json-envelope | down | `push`, `ordered`, `crossWindow` |
| `channel-raw` | channel · raw-binary | down | `push`, `binary`, `ordered`, `crossWindow` |
| `event-bus` | event · json-envelope | down | `push`, `crossWindow` |
| `stdio-line` | stdio · line-json | both | `requestResponse`, `push`, `pull`, `ordered` |
| `pty-stream` | pty · raw-binary | both | `push`, `binary`, `ordered`, `requestResponse` |
| `in-process` | in-process · object | down | `push` |

Every scheme but one moves data **host → plugin**. `channel-in` is the exception.

### Uplink streams

A plugin that produces data for the host used to have one option: call `rpc` per
frame — feeding a backend meant `proc/send` once per line, so a 1000-frame burst
cost 1000 round trips.

`ctx.uplink(ch, { sink })` opens a stream in the other direction:

```js
const up = await ctx.uplink('feed', { sink: 'proc', params: { key: 'backend' } });
await up.sendBatch(frames);      // ONE round trip for the whole batch
await up.close();
```

The handle has the same shape as every other stream (`send` / `close`), so a
caller does not learn a second model — `send` is simply a batch of one, and
`sendBatch` is the point. Frames are validated like any other and handed to a
**sink**: a host-side consumer looked up by name, advertised in `host/schema`
(`sinks`). The first sink is `proc`, which writes each frame as one `line-json`
line to a sidecar's stdin — the case that motivated this.

**Why the carrier is batched `invoke`, not a `Channel`.** Tauri's `Channel` is
one-directional: the JS side has only a receive callback and no `send` at all, so
the framework offers no push carrier from plugin to host. Rather than pretend
otherwise, the uplink is carried by batched invoke and says so. The API shape is
still a stream; what is missing is a true push carrier, and that is a framework
constraint rather than a design choice.

A batch is capped at 256 frames, because a batch is a single IPC payload —
without a cap, batching would just relocate the memory problem.

### Capability negotiation

Capabilities are **declared**, and checked at setup:

```js
assertSupports('event-bus', Capability.CROSS_WINDOW);   // ok
assertSupports('in-process', Capability.CROSS_WINDOW);  // throws, immediately
```

A scheme that cannot do the job fails when the stream is opened, with a precise
message — not later, on the wire.

### Choosing a scheme

Ask what the traffic *is*, not which API is convenient:

| need | scheme |
|---|---|
| a call that returns a value | `rpc` |
| a call whose answer is bytes (one screenshot, one file) | `rpc-raw` |
| the host keeps sending after the call returns | `channel-json` |
| the same, but the payload keeps coming (terminal output, frames) | `channel-raw` |
| other windows subscribe to this topic | `event-bus` |
| a plugin-shipped native helper | `stdio-line` |
| a command-line program in a pseudo-terminal | `pty-stream` |
| a same-window subscriber that must pay nothing | `in-process` |

### When a frame is lost

`channel-*` frames are numbered and both sides rely on it: the host increments a
counter per frame, the frontend delivers in order and holds back frames that
arrive early. That is necessary — a frame above the direct-`eval` threshold goes
through a `fetch`, and fetches do not resolve in order.

What the framework does **not** do is notice a frame that never arrives. One lost
frame — a failed `fetch`, a webview that was momentarily gone, a full window
message queue — leaves the expected index one short, and every later frame is
parked in a sparse array: the stream stays "open", delivers nothing, never ends,
and its buffer grows for the life of the window.

`src/protocol/channel.js` is this app's receiver, and its policy is the opposite:

| situation | what happens |
|---|---|
| a frame arrives early | held until its turn — at most 256 frames / 2 MiB / 2 s |
| the hole fills | delivered in order, silently: a real reorder is not an error |
| the hole does not fill | the stream ends with a `transport` error naming the missing index, the callback is released, and the host is told to stop producing |
| the backlog exceeds those bounds | the same, immediately |

A stream that ended is recoverable — the caller can open it again. A stream that
is silently buffering is not. The id is still serialised as `__CHANNEL__:<id>`,
which is the only part of this the host ever sees.

### One action, one codec

An action answers JSON **or** bytes, never both. The two lists are separate and
disjoint — `Service::actions()` for the JSON gateway, `Service::binary_actions()`
for the raw one — so "which encoding is this?" has exactly one answer and does
not depend on how the caller asked. `screen/capture` is byte-only for that
reason: it used to return base64 inside a JSON envelope, which is a third larger
and gets decoded back to bytes by the caller anyway. That encoding is gone;
`ctx.rpc('screen','capture')` now fails with an `unsupported` error that names
`ctx.bytes`, and `ctx.screen.capture()` is a thin wrapper over it.

Which actions have a byte answer is published in `host/schema` as
`binaryActions`, so a plugin asks instead of discovering it by failing.

The one asymmetry between the gateways: `rpc-raw` reports failures as **invoke
rejections** carrying `{ code, msg }`, not as `err` envelopes — the response
channel is bytes, so there is nowhere to put an envelope. The JS transport turns
that rejection into the same `ProtocolError`, so a caller still branches on
`code` and never learns which gateway answered.

---

## 4. The plugin-facing API

Plugins use the shared SDK instead of importing Tauri. Method signatures, parameters and examples are maintained in [the plugin API](plugin-dev/api.md); the ctx/bridge matrix is maintained only in [bridge.md](plugin-dev/bridge.md). Field definitions and the partial TypeScript surface live in [sdk](../sdk/types/README.md).

### Subscription completion and callback payloads

`subscribe` / `once` / `publish` return promises on every event scheme, including in-process. Await subscription before publishing when the first message matters; await the returned unsubscribe function when releasing it.

`ctx.events` callbacks receive the raw payload. `ctx.bus` and the default top-level event-bus callbacks receive an `evt` envelope with the payload in `env.p`. Changing schemes can require changing callback payload handling. Publishing does not await asynchronous listeners or acknowledge business consumption.

For `event-bus`, each subscription registers **one** Tauri event name. Exact strings use `ump://evt/<lowercase hex of UTF-8 topic bytes>`. Tauri filters by event name before evaluating a script in a WebView. A `RegExp` listens to all messages and filters locally. A null or undefined topic accepts all messages. Both use the legacy `protocol.broadcastEvent` (`ump://evt`). No window subscribes to that route by default.

The host sends ordinary publications and hotkeys on both routes, encoding the envelope once and copying the encoded string for the second `emit_str`. A WebView with both kinds of listener may receive two scripts. Each matching subscription fires once per publication. Hidden windows keep their subscriptions. Topics provide routing only, with no confidentiality or replay.

`i18n.onChange` is a local state observer outside these event-scheme methods: it synchronously returns an unsubscribe function and delivers a raw locale snapshot without initial replay. `onDrop` returns a promise of an unsubscribe function on both window surfaces. See the API page for each method's return type.

The frozen `protocolContract()` supplies envelope constructors and constants to single-file external plugins that cannot import the host module.

### Two version numbers

| version | what it covers | source |
|---|---|---|
| `protocol.version` | envelope shape on the wire | protocol/envelope.rs and envelope.js |
| `protocol.api` | JavaScript surface exposed to plugins | protocol/contract.js |

They move independently. An external manifest declares its host API, for example `"api": 14`. A mismatch produces a diagnostic warning rather than rejecting the plugin; compatibility still depends on the methods used. Breaking changes and additions are recorded once in [the contract history](../src/protocol/contract.js). Window-specific capabilities are listed in [bridge.md](plugin-dev/bridge.md).

### Timeouts

`ctx.rpc(..., { timeoutMs })` bounds how long the **caller** waits; the default
is 45 s and `0` waits indefinitely. This wait timeout does not cancel native work;
the eventual outcome may be unknown. Services can separately enforce native
deadlines: LLM stops its producer, and a blocked Sidecar stdin write stops that
process. Both use code `timeout`, so callers must use the operation's documented
semantics and must not automatically replay side effects.

### Hotkeys

A plugin declares global shortcuts in its manifest and the **host registers them
on its behalf** — a plugin may not import the shortcut API:

```jsonc
"contributes": { "hotkeys": [{ "key": "ctrl+alt+shift+p", "action": "probe" }] }
```

```js
await ctx.onHotkey('probe', (env) => { /* env.p.key */ });
```

The manifest entry IS the declaration, so no extra permission is needed. The
press arrives as an ordinary `evt` envelope on `hotkey:<action>` — the same
downlink as everything else — carrying the owner in `svc` so a plugin can ignore
another plugin's hotkey that happens to share an action name. Registration is
released on deactivate, and a taken shortcut is reported rather than fatal.

The host passes an explicit `owner` to the `hotkey` service; only the host
identity may do that, so a plugin cannot register shortcuts for another plugin.

### Negotiation

`ctx.schema()` returns what this host supports — protocol version, every service
with its actions, the stream providers, and the scheme table. A plugin asks
instead of discovering the surface by failing.

```jsonc
{ "protocol": 1,
  "services": { "storage": ["get","set","remove","keys"], "hotkey": ["register", …], … },
  "providers": ["ticker", "blob", "clipboard"],
  "providerPermissions": { "clipboard": "rpc:clipboard" },
  "sinks": ["proc"],
  "codes": ["denied", "unknown_service", …],
  "schemes": [ … ], "transports": [ … ] }
```

The service/action half is authoritative: it is generated from the same
`Service::actions()` lists the gateway validates against, so it cannot drift
from what actually works.

`providerPermissions` is the additive half of the same idea: a stream provider
whose DATA is more sensitive than `rpc:stream` declares its own permission here
(`clipboard` does), so a plugin can *ask* what a provider needs instead of
discovering it by being denied.

---

## 5. Entry points (native)

The JSON gateway `plugin_rpc` validates the request and permission, selects the service and validates its action. Service failures, including unknown actions or services after dispatch is reached, return an `err` envelope. Invalid requests or worker failures can reject the invocation; the JS transport normalizes them as transport errors.

`plugin_rpc_raw` uses the same service and permission declarations, returns bare bytes on success, and rejects with `{code,msg}` on failure. It never prepends a stream kind byte to a screenshot or other one-shot answer.

Push streams pass a Tauri Channel through dedicated open/close commands. Memory and file byte transfers use dedicated commands with caller ownership checks. Sidecar host calls use registered native handlers and an optional independent raw lane. Their full names and the authoritative service/action table are maintained in [INTERFACES.md](INTERFACES.md).

Synchronous service work runs in the blocking pool; asynchronous services use their async dispatch. Window, preference, credential and plugin discovery operations remain host management. Execution and trust boundaries are defined in [ARCHITECTURE.md](ARCHITECTURE.md).

## 6. Permissions

Two gates, both must pass:

1. **JS** (`ctx`) — fails fast, before any IPC.
2. **Native** (`host/registry.rs`) — authoritative and fail-closed.

The native registry is populated by `plugin_register`. An unregistered plugin id
is **denied**, so bypassing `ctx` and calling `invoke` directly still gets a
`denied` envelope. The host identity `__host__` is implicitly allowed, which is
how host-originated calls (Settings reading a plugin's storage, the selftest)
reach the gateway.

> **Trust boundary:** WebView plugin identity is still caller-supplied, and plugins share the main-window execution context. The native permission gate does not isolate malicious plugins in that context. Tokens alone do not provide isolation. Current constraints are maintained in [the architecture](ARCHITECTURE.md#信任边界); the original evidence is archived in [the communication audit](archive/COMMS-AUDIT-2026-09-23.md).

### Permissions compose by operation

Each operation checks its service permission and any additional data/resource permissions. Compound capabilities can require multiple declarations: clipboard watching needs stream and clipboard permissions; captureResource needs screen and binary permissions.

| scheme | permission | why |
|---|---|---|
| `rpc` (service `X`) | `rpc:X` | one permission per service |
| `channel-json`, `channel-raw` | `rpc:stream` | the push data plane |
| `pty-stream` | `rpc:stream` | same data plane (a terminal stream) |
| `stdio-line` | `rpc:proc` | running a binary the plugin shipped is its own, stronger capability |
| `event-bus` **publish** | `rpc:bus` | delivers to subscribed windows |
| `event-bus` **subscribe** | — | passive listener, prefer an exact topic to limit traffic |
| `in-process` | — | no IPC, nothing to gate |
| window control (`ctx.windows`) | `win:manage` | |
| `ctx.sessions()` / `ctx.schema()` | `rpc:host` | host-wide queries |
| `ctx.closeStream(ch)` | — | see below |
| declared hotkeys | — | the manifest entry is the declaration |

Two rules make the set easy to reason about:

- Event-bus subscriptions and declared hotkey delivery are ungated. Reading operating-system data remains permission-gated, including clipboard watching. The complete permission set is maintained in [manifest.md](plugin-dev/manifest.md#permissions--权限清单).
- **`ctx.closeStream` is ungated** because opening a stream already required the
  capability and it can only touch streams the plugin itself registered (the hub
  keys them by plugin id). Closing is strictly weaker than opening.

Session *lifecycle* (`stream/session_open`, `stream/session_close`) lives on the
`stream` service rather than `host`, so `rpc:stream` alone covers opening a
stream end to end — including a PTY, whose process the host does not own.

### Action validation

Each service declares its actions (`Service::actions`), and the gateway rejects
anything not listed **before** dispatching:

```json
{"v":1,"kind":"err","id":3,"code":"unknown_action",
 "msg":"unknown action `storage/nope` (json: get, set, remove, keys; bytes: none)"}
```

The declaration is authoritative rather than documentation: the same list backs
`host/schema`, so what a plugin is told exists is exactly what the gateway
accepts.

### Error codes

Every `err` envelope the host produces carries one of a **closed set of 14
codes**, declared in `protocol/codes.rs` and mirrored in `protocol/codes.js`:

| code | means |
|---|---|
| `denied` | the caller lacks a permission its manifest declares |
| `unknown_service` / `unknown_action` | no such service / no such action on it |
| `bad_params` | a required parameter is missing or malformed |
| `not_found` | the addressed key, window, session or process does not exist |
| `conflict` | contradicts current state (duplicate id, already open) |
| `unsupported` | the scheme, provider or codec cannot do what was asked |
| `io` | a filesystem or OS operation failed |
| `spawn_failed` | a child process could not be started |
| `timeout` | a time limit expired; an RPC wait timeout leaves native outcome unknown, while an LLM native deadline stops its producer |
| `transport` / `protocol` / `codec` | the plumbing: IPC failure, contract violation, undecodable frame |
| `internal` | an unexpected host-side failure |

Three properties make it usable:

- **The code describes the KIND of failure.** Where it happened is already in the
  envelope (`svc`/`act`), so it is not repeated in the code. Service failures used
  to report `{svc}/{act}` (e.g. `storage/get`), which told a caller nothing it
  could branch on.
- **It is advertised.** `host/schema` returns `codes`, so a caller is told the
  vocabulary instead of guessing at strings. `ctx.protocol.Code` exposes the same
  names to plugin code.
- **It cannot drift.** A Rust unit test keeps `ALL` and the declarations in step;
  `tests/codes.test.mjs` parses *both* files and fails if the two languages
  disagree. A duplicated declaration is acceptable only when something checks it.

Two boundaries worth knowing:

- A plugin's **own backend** may define its own codes on top (the calc example
  answers `div_by_zero`). This set is the host's vocabulary, not a cap on a
  plugin's.
- The **stream commands** (`plugin_stream_open*`) report failures as invoke
  rejections rather than `err` envelopes, so their messages stay plain strings.
  Only what flows through `plugin_rpc` is coded.

A denial is a normal protocol outcome, not a transport failure:

```json
{"v":1,"kind":"err","id":3,"code":"denied",
 "msg":"plugin `x.y` lacks permission `rpc:proc`"}
```

### Manifests

An external plugin describes itself twice: `plugin.json` (the file the native
scanner must read to find it) and the `manifest` object its entry module
exports. **`plugin.json` is authoritative** — it is the artifact a user inspects
and edits — and the in-code manifest supplies whatever the file omits
(`mergeManifest` in `host/lifecycle.js`). `tests/plugins.test.mjs` asserts the
two agree, so drift fails a test instead of surfacing as a mysterious
"lacks permission" at runtime.

---

## 7. Sessions

One registry (`services/session.rs`) owns every live endpoint, whatever created
it — sidecar, stream, or PTY. Each entry carries a `stop` closure, so shutdown
is a single `kill_all()`:

```rust
if let tauri::RunEvent::Exit = event {
    services::session::kill_all();
}
```

This closed a real gap: previously only sidecars were tracked, so PTY children
were orphaned when the host exited. Endpoints whose process belongs to a
third-party plugin register a **pid** instead (`host/session_open`), and the
registry kills the tree by pid.

The same registry backs `ctx.sessions()` and the Settings page, so there is one
list regardless of transport:

```json
[{"id":"calc.demo/calc-view","plugin":"calc.demo","ch":"calc-view",
  "kind":"sidecar","pid":12345,"openedAt":1757851234567,"bytesOut":0}]
```

---

## 8. Adding a scheme

1. Add a descriptor to `DESCRIPTORS` in `registry.js` (id, transport, codec,
   direction, capabilities, note).
2. Add a transport module exporting `{ descriptor, request?, open?, publish?,
   subscribe? }` and register it in `transports/index.js`.
3. Run the tests — `transports/index.js` asserts that every declared scheme has
   an implementation, and `tests/protocol.test.mjs` asserts the shared contract
   (envelope shapes, terminal-frame handling, error typing).

Nothing in `host/`, `ctx.js` or the plugins changes.

If the scheme needs a native producer, add a `StreamProvider` to
`services/stream.rs` (override only the codecs it supports — the defaults are
the capability declaration) or a `Service` to `services/mod.rs`. A `Service`
must declare `name()` and `actions()`; the gateway validates the action against
that list and `host/schema` advertises it, so there is nothing else to register
or document separately.

---

## 9. Worked example: one request, two codecs

The `ticker` provider sends a counter. Nothing in it knows which wire is in use.

```js
// channel-json: frames arrive as objects
await ctx.stream('ticker', 'a', { params: { intervalMs: 300, count: 2 },
  onFrame: (f) => console.log(f.kind, f.p) });
// data  { n: 0, t: 1757851234567 }
// data  { n: 1, t: 1757851234791 }
// end

// channel-raw: the same producer, 1 kind byte + 8 LE bytes
await ctx.streamRaw('ticker', 'b', { params: { intervalMs: 300, count: 2 },
  onFrame: (f) => console.log(f.kind, decodeCode(f.p)) });
// data  0
// data  1
// end
```

And a sidecar answers in the same vocabulary:

```
→  {"v":1,"kind":"req","id":1,"svc":"calc","act":"eval","p":{"op":"mul","a":6,"b":7}}
←  {"v":1,"kind":"res","id":1,"p":{"result":42}}
←  {"v":1,"kind":"err","id":2,"code":"div_by_zero","msg":"div_by_zero"}
```

## 原生 Sidecar 调用宿主

WebView 与原生进程复用调用上下文、服务动作及字段契约。每个 Sidecar 实例通过独立 Windows 命名管道绑定身份，控制帧为 u32le 长度前缀 JSON 信封；字节资源另走独立 raw lane。保留原 stdin/stdout 业务协议，不将宿主调用经前端转发。

`host/schema` 仅公布此连接可用的服务与动作；原生注册清单集中在 [INTERFACES](INTERFACES.md)。语言服务为只读快照，资源交接受接收方与生命周期约束，模型调用还需用户授权；字段发现不代替这些运行时检查。

分帧、流控与调用示例见 [LLM 与 Sidecar](LLM.md)，字节格式和预算见 [BINARY-IPC](BINARY-IPC.md)。该原生通道不增加 WebView scheme 或改变信封版本。
