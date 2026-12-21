//! Toolbox host entry point.
//!
//! Plugin traffic uses the service gateways and scoped stream or binary sessions:
//!
//! ```text
//!   plugin_rpc            uplink req -> res | err        (services::table)
//!   plugin_rpc_raw        uplink req -> BYTES            (same table, raw answer)
//!   plugin_binary_*       bounded byte buffers          (window and plugin scoped)
//!   plugin_fs_*           picked files and bounded I/O  (window and plugin scoped)
//!   plugin_stream_open*   downlink data|end|exit|err     (services::stream providers)
//!   plugin_register       declares a plugin's permissions
//! ```
//!
//! The gateway itself contains no per-service branching and no per-transport
//! branching: it validates the envelope, checks the permission registry, and
//! looks the service up. Adding a capability means adding a table entry.

pub mod binary_ipc;
pub mod resource_pipe;
pub mod file_ipc;
pub mod forensics;
pub mod gateway_stats;
pub mod host;
pub mod llm;
pub mod locale;
pub mod protocol;
pub mod services;
pub mod sidecar_rpc;
pub mod ui_heartbeat;

use serde_json::{json, Value};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::Manager;

use protocol::envelope::Envelope;

/// Declare a plugin's manifest permissions. Called once per plugin at load
/// time; the registry is fail-closed, so an unregistered plugin can reach
/// nothing.
///
/// `async` for the same reason as `plugin_rpc`: **no command in this app is
/// allowed to run on the main thread.** The failure mode of getting that wrong
/// is invisible — a stalled message pump looks like "the UI is laggy", not like
/// "a command blocked" — so the rule is uniform rather than judged per command.
#[tauri::command]
async fn plugin_register(plugin_id: String, permissions: Vec<String>) -> Result<(), String> {
    services::storage::validate_plugin_id(&plugin_id).map_err(|e| e.msg)?;
    host::registry::register(&plugin_id, &permissions);
    Ok(())
}

/// Set when the HOST rebuilt the main webview itself (`ui_heartbeat`).
///
/// The fresh page boots from scratch, so its `boot()` asks the host to reap
/// "sessions left by a previous frontend" — but the host never went away and
/// those ptys and sidecars are still the user's. Consumed once, by the next
/// `plugin_reap_orphans` call.
pub static KEEP_SESSIONS: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

fn observe_rpc(window: &str, service: &str, action: &str) -> gateway_stats::Ticket {
    ui_heartbeat::touch();
    gateway_stats::enter(format!("{service}/{action}@{window}"))
}

async fn run_service<T: Send + 'static>(
    ticket: std::sync::Arc<gateway_stats::Ticket>,
    work: impl FnOnce() -> T + Send + 'static,
) -> tauri::Result<T> {
    ticket.mark("queued");
    let in_task = ticket.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        in_task.mark("running");
        let out = work();
        in_task.mark("returned");
        out
    })
    .await;
    drop(ticket);
    result
}

/// The JSON request/response gateway.
///
/// Returns `Ok(Envelope)` for every service-level outcome (a `res` or an
/// `err` envelope), so the caller always has one shape to switch on. The
/// `Err(String)` channel is reserved for protocol breakage — a malformed
/// envelope or an unknown service — which no well-behaved caller can hit.
///
/// ## Why this is `async` and then `spawn_blocking`
///
/// It used to be a plain `fn`. Tauri runs a command without the `async` keyword
/// **on the main thread** — the same thread that pumps window messages for every
/// webview in the process. So the gateway, which every plugin call goes
/// through, was doing blocking file I/O on the UI thread:
///
///   storage/get           `create_dir_all` + read whole file + parse
///   storage/set           `create_dir_all` + rewrite whole file
///   host/write_debug_log  metadata + open + write + close, once per line
///   bus/publish           `app.emit`, which posts to EVERY window
///
/// A window that cannot be pumped cannot be dragged, resized or repainted, and
/// it takes the OTHER windows down with it because the thread is shared. That is
/// why a plugin chattering over the gateway made the main window feel stuck.
///
/// `async` alone already lifts this off the main thread. The extra
/// `spawn_blocking` is because the work is genuinely blocking: a blocking call
/// inside an async task parks a runtime WORKER, and there are only as many of
/// those as there are CPU cores — a burst of storage calls would then stall
/// every other async task in the app, which is the same bug wearing a different
/// hat. The blocking pool is the right home for it, and it is unbounded-ish by
/// design so a burst queues instead of starving.
#[tauri::command]
async fn plugin_rpc(
    app: tauri::AppHandle,
    // Injected by Tauri, not sent by the caller — which is the point: the
    // window label is the one piece of attribution a plugin cannot fake, and
    // without it `oldest=proc/recv` says nothing about WHICH window is stuck.
    window: tauri::WebviewWindow,
    plugin_id: String,
    msg: Envelope,
) -> Result<Envelope, String> {
    services::storage::validate_plugin_id(&plugin_id).map_err(|e| e.msg)?;
    msg.validate()?;
    if !msg.kind.is_uplink() {
        return Err(format!(
            "plugin_rpc expects a `req` envelope, got `{}`",
            msg.kind.as_str()
        ));
    }
    let id = msg.id.unwrap_or(0);
    let svc = msg.svc.clone().unwrap_or_default();
    let act = msg.act.clone().unwrap_or_default();
    let params = msg.p;
    // `svc/act@window` — the label is the one piece of attribution a plugin
    // cannot fake, and without it "oldest=proc/recv" does not say WHICH window
    // stopped answering.
    let in_flight = std::sync::Arc::new(observe_rpc(window.label(), &svc, &act));

    // The authoritative permission gate. The JS `ctx` gate is a convenience
    // check; this one cannot be bypassed by reaching invoke() directly.
    if let Err(e) = host::registry::is_allowed(&plugin_id, &format!("rpc:{svc}")) {
        return Ok(Envelope::err(Some(id), "denied", e));
    }

    let caller = services::caller::Caller::window(&plugin_id, window.label());
    if let Some(future) = services::asynchronous(&app, caller, &svc, &act, &params) {
        in_flight.mark("async");
        return Ok(match future.await {
            Ok(value) => Envelope::res(id, value),
            Err(error) => Envelope::err(Some(id), error.code, error.msg),
        });
    }
    run_service(in_flight, move || match services::route(&app, &plugin_id, &svc, &act, params) {
        Ok(v) => Envelope::res(id, v),
        Err(e) => Envelope::err(Some(id), e.code, e.msg),
    })
    .await
    .map_err(|e| format!("rpc task failed: {e}"))
}

/// The raw request/response gateway: one `req` envelope in, BYTES out.
///
/// Same table, same permission gate, same validation as [`plugin_rpc`] — the
/// only difference is the reply's codec. It exists because a base64 payload
/// inside a JSON envelope is a third larger on the wire, has to be parsed as
/// text on both sides, and is decoded back to bytes by the caller anyway: a
/// 1 MiB screenshot costs ~4 ms of JS before anyone can draw it. Raw bytes cost
/// a copy.
///
/// ## Failures are REJECTIONS, not `err` envelopes
///
/// The response channel carries bytes, so there is no room for an envelope. A
/// failure therefore rejects the invoke with `{ code, msg }`, and the JS
/// transport turns that into the same `ProtocolError` a JSON call would have
/// produced — same code vocabulary, different carrier. This is the one
/// asymmetry between the two gateways, and it is stated in `docs/PROTOCOL.md`
/// rather than left for a caller to discover.
#[tauri::command]
async fn plugin_rpc_raw(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    plugin_id: String,
    msg: Envelope,
) -> Result<tauri::ipc::Response, RpcRejection> {
    services::storage::validate_plugin_id(&plugin_id).map_err(RpcRejection::from)?;
    msg.validate().map_err(|m| RpcRejection {
        code: protocol::codes::code::PROTOCOL,
        msg: m,
    })?;
    if !msg.kind.is_uplink() {
        return Err(RpcRejection {
            code: protocol::codes::code::PROTOCOL,
            msg: format!(
                "plugin_rpc_raw expects a `req` envelope, got `{}`",
                msg.kind.as_str()
            ),
        });
    }
    let svc = msg.svc.clone().unwrap_or_default();
    let act = msg.act.clone().unwrap_or_default();
    let params = msg.p;
    let in_flight = std::sync::Arc::new(observe_rpc(window.label(), &svc, &act));

    // The authoritative gate, identical to `plugin_rpc`'s: reaching the raw
    // gateway must not be a way to call a service the plugin may not call.
    if let Err(e) = host::registry::is_allowed(&plugin_id, &format!("rpc:{svc}")) {
        return Err(RpcRejection {
            code: protocol::codes::code::DENIED,
            msg: e,
        });
    }

    run_service(in_flight, move || {
        services::route_bytes(&app, &plugin_id, &svc, &act, params)
    })
    .await
    .map_err(|e| RpcRejection {
        code: protocol::codes::code::INTERNAL,
        msg: format!("rpc task failed: {e}"),
    })?
    .map(tauri::ipc::Response::new)
    .map_err(RpcRejection::from)
}

/// A gateway failure that has no envelope to ride in.
///
/// Mirrors the fields of an `err` envelope (`code` from the closed set, plus a
/// message) so the JS side can build the same error type either way.
#[derive(Debug, serde::Serialize)]
pub(crate) struct RpcRejection {
    code: &'static str,
    msg: String,
}

impl From<services::ServiceError> for RpcRejection {
    fn from(e: services::ServiceError) -> Self {
        Self { code: e.code, msg: e.msg }
    }
}

/// Open a push stream framed as `json-envelope` (one `Channel<Envelope>`).
#[tauri::command]
async fn plugin_stream_open(
    plugin_id: String,
    provider: String,
    ch: String,
    params: Option<Value>,
    on_frame: Channel<Envelope>,
) -> Result<(), String> {
    host::registry::is_allowed(&plugin_id, "rpc:stream")?;
    // Stream traffic is UI traffic too. `touch()` used to be called only from
    // `plugin_rpc`, so a window whose only activity was opening a pty or a
    // sidecar stream looked exactly like a dead window — and the ladder would
    // reload (and then REBUILD) a perfectly healthy page. "No calls" has to
    // mean "nothing arrived", not "nothing arrived on one of the two paths".
    ui_heartbeat::touch();
    // `spawn_blocking`, like every other command: a provider's `open` spawns a
    // process (pty, sidecar) or does file I/O, and doing that on an async
    // WORKER parks that worker for as long as the spawn takes — antivirus
    // scanning a `.venv` executable is seconds. Parked workers are how a
    // runtime stops resuming futures, and 2026-10-30 has the signature of
    // exactly that: `proc/recv@main[returned]` — work finished, the future was
    // never polled again — with the freeze landing on the same second as a
    // `[pty] spawn`.
    tauri::async_runtime::spawn_blocking(move || {
        services::stream::open_json(&plugin_id, &provider, &ch, params.unwrap_or(Value::Null), on_frame)
    })
    .await
    .map_err(|e| format!("stream open task failed: {e}"))?
}

/// Open a push stream framed as `raw-binary` (1 kind byte + payload).
#[tauri::command]
async fn plugin_stream_open_raw(
    plugin_id: String,
    provider: String,
    ch: String,
    params: Option<Value>,
    on_frame: Channel<InvokeResponseBody>,
) -> Result<(), String> {
    host::registry::is_allowed(&plugin_id, "rpc:stream")?;
    ui_heartbeat::touch();
    // Same reason as `plugin_stream_open`: never spawn a process or touch the
    // disk on a runtime worker.
    tauri::async_runtime::spawn_blocking(move || {
        services::stream::open_raw(&plugin_id, &provider, &ch, params.unwrap_or(Value::Null), on_frame)
    })
    .await
    .map_err(|e| format!("stream open task failed: {e}"))?
}

/// Cancel an open stream (cooperative, through the unified session registry).
#[tauri::command]
async fn plugin_stream_close(plugin_id: String, ch: String) -> Result<Value, String> {
    host::registry::is_allowed(&plugin_id, "rpc:stream")?;
    Ok(json!({ "stopped": services::session::stop_one(&plugin_id, &ch) }))
}

/// Console control events, so the exit path is not skipped.
///
/// `RunEvent::Exit` only fires on a graceful shutdown (the window closing). A
/// `Ctrl+C` in the terminal kills the process outright — Tauri installs no
/// console handler — so the session drain would never run and any live sidecar
/// or pty would be left behind. In a dev loop that is the *common* way to quit,
/// so the orphans would accumulate exactly where nobody is watching.
#[cfg(windows)]
mod console_exit {
    use windows_sys::Win32::Foundation::BOOL;
    use windows_sys::Win32::System::Console::{
        SetConsoleCtrlHandler, CTRL_BREAK_EVENT, CTRL_CLOSE_EVENT, CTRL_C_EVENT,
    };

    unsafe extern "system" fn handler(ctrl_type: u32) -> BOOL {
        if matches!(ctrl_type, CTRL_C_EVENT | CTRL_BREAK_EVENT | CTRL_CLOSE_EVENT) {
            let n = crate::services::session::kill_all();
            if n > 0 {
                eprintln!("[host] stopped {n} live session(s) on console exit");
            }
            // Exit ourselves rather than returning FALSE: returning lets the
            // default handler kill us mid-drain, and the whole point is to
            // finish the drain first.
            std::process::exit(130); // 128 + SIGINT
        }
        // Anything else (logoff, shutdown) keeps the default behaviour.
        0
    }

    pub fn install() {
        let ok = unsafe { SetConsoleCtrlHandler(Some(handler), 1) };
        if ok == 0 {
            eprintln!("[host] could not install the console exit handler");
        }
    }
}

/// Drop sessions left behind by a previous frontend.
///
/// A page reload replaces the JS context while this process keeps running — in
/// dev that is every HMR update. The previous incarnation's sessions stay
/// registered, and they hold **real OS processes**, so this is a leak rather
/// than a stale entry: reload ten times and ten orphans accumulate, and the
/// in-app selftest starts reporting failures that are not failures.
///
/// `RunEvent::Exit` and the console handler both drain on the way out. A reload
/// passes through neither, so the new frontend has to say so itself.
///
/// Main window only. This is the host's own boot talking; a plugin window has no
/// business ending sessions it did not open, and app commands are not ACL-gated,
/// so the label check is the gate.
/// Where is the host stuck? — the diagnostic the UI's watchdog calls.
///
/// `host/info` timing out proves nothing by itself: the request may never have
/// reached Rust, it may be queued, or a service may be stuck. This command
/// separates those cases, and it is deliberately **outside** the gateway and
/// outside every lock the gateway takes:
///
/// | what it reports | meaning |
/// |---|---|
/// | `mainThread: "blocked"` | the UI thread is not pumping. Every IPC request is queued behind it; nothing host-side can fix that |
/// | `mainThread: "ok"`, `inFlight > 0` | a gateway call is stuck — `oldest.what` names it, `oldest.ms` says how long |
/// | `mainThread: "ok"`, `inFlight == 0` | the request never arrived (webview IPC), i.e. not a host bug |
/// | `sessions: null` | the session registry is held by someone — also a stuck call |
///
/// It runs on the blocking pool so it can still answer when the async runtime's
/// workers are busy, and it never takes the gateway's permission lock.
#[tauri::command]
async fn host_diag(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use serde_json::json;
        // A no-op posted to the UI thread: if it does not run within 300ms, the
        // thread is not pumping. `recv_timeout` is fine here — we are on the
        // blocking pool, not on a runtime worker.
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        let posted = app
            .run_on_main_thread(move || {
                let _ = tx.send(());
            })
            .is_ok();
        let main_ok = posted && rx.recv_timeout(std::time::Duration::from_millis(300)).is_ok();

        let (in_flight, oldest) = gateway_stats::snapshot();
        Ok(json!({
            "mainThread": if main_ok { "ok" } else { "blocked" },
            "inFlight": in_flight,
            "oldest": oldest.map(|(ms, what)| json!({ "ms": ms as u64, "what": what })),
            "sessions": crate::services::session::count_if_free(),
            "pty": tauri_plugin_pty::backend::diagnostics(),
        }))
    })
    .await
    .map_err(|e| format!("diag task failed: {e}"))?
}

/// Write one line to `debug.log` WITHOUT the gateway.
///
/// The UI watchdog's evidence used to travel as `host/write_debug_log` — over
/// the very IPC it is reporting on, so a wedged IPC meant no evidence at all.
/// This command touches nothing but the file: no service table, no permission
/// registry, no locks. It still needs IPC to arrive, which is why the host also
/// watches its own heartbeat (`ui_heartbeat`).
#[tauri::command]
async fn host_note(window: tauri::WebviewWindow, line: String) -> Result<(), String> {
    require_main(&window)?;
    if line.len() > 4_096 {
        return Err("note too long (max 4096 bytes)".into());
    }
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || crate::services::storage::append_debug_log(&app, &line))
        .await
        .map_err(|e| format!("note task failed: {e}"))?
}

/// Copy the browser arguments a window must run with.
///
/// ## Why this exists at all
///
/// WebView2 keys **one browser process per user data folder**, and that
/// process's command line is fixed by whoever started it. Two environments that
/// share the folder but ask for different `additionalBrowserArguments` cannot
/// coexist: the second `CreateCoreWebView2Environment` fails with
/// `ERROR_INVALID_STATE` (0x8007139F), which Tauri reports as
/// `failed to create webview: WebView2 error: WindowsError(Error { code:
/// HRESULT(0x8007139F), … })`. Tauri's own config docs say the same thing —
/// "Webview instances with different browser arguments must also have
/// different data directories" — and wry builds a **fresh environment for every
/// webview**, so this is not a corner case: it is the default for any window
/// created at runtime.
///
/// `None` (no main window, or no args configured) is a no-op: inheriting
/// nothing is the same as leaving wry's defaults everywhere, which is uniform
/// and therefore safe.
pub fn inherit_browser_args(
    target: &mut tauri::utils::config::WindowConfig,
    from: Option<&str>,
) {
    if let Some(args) = from {
        target.additional_browser_args = Some(args.to_string());
    }
}

/// Create a window at runtime — the ONLY way one gets created.
///
/// ## Why this is a host command instead of `new WebviewWindow(label, opts)`
///
/// The JS constructor sends a `WindowConfig` with no `additionalBrowserArgs`, so
/// the new webview asks WebView2 for wry's DEFAULT command line while the main
/// window has already started the browser process with the configured one. Same
/// user data folder, different arguments ⇒ `0x8007139F` ⇒ **every plugin window
/// fails to open**, with an error naming neither the cause nor the fix.
///
/// So the arguments are inherited from the main window's config here, once, for
/// every window this app makes. The `core:webview:allow-create-webview-window`
/// permission is revoked in `capabilities/default.json` at the same time: a
/// second creator is a second way to reproduce the bug.
///
/// `build()` waits for the event loop (that is where a window is really made),
/// so it blocks — hence `spawn_blocking`, like every other blocking call here.
#[tauri::command]
async fn host_window_create(
    window: tauri::WebviewWindow,
    label: String,
    options: serde_json::Value,
) -> Result<(), String> {
    require_main(&window)?;
    if label == "host-llm-settings" {
        return Err("this window label is reserved for host model settings".into());
    }
    let app = window.app_handle().clone();

    let mut config: tauri::utils::config::WindowConfig = serde_json::from_value(options)
        .map_err(|e| format!("window options for \"{label}\" are invalid: {e}"))?;
    config.label = label.clone();

    let args = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .and_then(|w| w.additional_browser_args.clone());
    inherit_browser_args(&mut config, args.as_deref());

    tauri::async_runtime::spawn_blocking(move || {
        tauri::WebviewWindowBuilder::from_config(&app, &config)
            .and_then(|builder| builder.build().map(|_| ()))
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("window task failed: {e}"))?
}

#[tauri::command]
async fn host_window_present(
    window: tauri::WebviewWindow,
    label: String,
    show: bool,
    focusable: Option<bool>,
) -> Result<(), String> {
    require_main(&window)?;
    let app = window.app_handle().clone();
    let (send, mut receive) = tauri::async_runtime::channel(1);
    app.clone()
        .run_on_main_thread(move || {
            let result = app
                .get_webview_window(&label)
                .ok_or_else(|| format!("window \"{label}\" not found"))
                .and_then(|target| {
                    host::windows::present_inactive(&target.as_ref().window(), show, focusable)
                });
            let _ = send.try_send(result);
        })
        .map_err(|e| e.to_string())?;
    receive
        .recv()
        .await
        .ok_or_else(|| "window presentation was interrupted".to_string())?
}

#[tauri::command]
async fn plugin_reap_orphans(window: tauri::WebviewWindow, keep: Option<bool>) -> Result<usize, String> {
    require_main(&window)?;
    // A rebuilt renderer cannot resume the previous page's byte handles.
    window
        .state::<binary_ipc::Transfers>()
        .close_window(window.label());
    // `keep` is the UI-reload path: the frontend was rebuilt, not replaced, so
    // the sessions it was watching are still ITS sessions. Reaping them would
    // turn "reload the window" into "kill my terminals", which is exactly what
    // the tray's 重启应用 is for and why this is a separate flag.
    if keep == Some(true) || KEEP_SESSIONS.swap(false, std::sync::atomic::Ordering::SeqCst) {
        return Ok(0);
    }
    // Killing a process tree waits on children, so it is blocking work — and it
    // runs on the path that reveals the window at boot.
    tauri::async_runtime::spawn_blocking(crate::services::session::reap_orphans)
        .await
        .map_err(|e| format!("reap task failed: {e}"))
}

/// Native file picker / save dialog / message box, on a plugin's behalf.
///
/// The picker runs on behalf of the plugin after checking `rpc:dialog`.
/// SHA-256 opens the selected file on the blocking pool and returns metadata
/// and the digest. The file contents remain on the native side.
#[tauri::command]
async fn plugin_dialog(
    app: tauri::AppHandle,
    plugin_id: String,
    action: String,
    params: Option<Value>,
) -> Result<Value, String> {
    use tauri_plugin_dialog::DialogExt;

    // Same fail-closed gate as every other plugin entry point.
    host::registry::is_allowed(&plugin_id, "rpc:dialog")?;

    let params = params.unwrap_or(Value::Null);
    let str_param = |key: &str| -> Option<String> {
        params.get(key).and_then(|v| v.as_str()).map(|s| s.to_string())
    };

    match action.as_str() {
        "open" | "sha256" => {
            let multiple = params.get("multiple").and_then(|v| v.as_bool()).unwrap_or(false);
            let folder = params.get("folder").and_then(|v| v.as_bool()).unwrap_or(false);

            let mut builder = app.dialog().file();
            if let Some(t) = str_param("title") {
                builder = builder.set_title(t);
            }
            if let Some(d) = str_param("directory") {
                builder = builder.set_directory(d);
            }
            if let Some(filters) = params.get("filters").and_then(|v| v.as_array()) {
                for f in filters {
                    let name = f.get("name").and_then(|v| v.as_str()).unwrap_or("files");
                    let exts: Vec<&str> = f
                        .get("extensions")
                        .and_then(|v| v.as_array())
                        .map(|a| a.iter().filter_map(|e| e.as_str()).collect())
                        .unwrap_or_default();
                    builder = builder.add_filter(name, &exts);
                }
            }

            if action == "sha256" {
                return tauri::async_runtime::spawn_blocking(move || {
                    let Some(picked) = builder.blocking_pick_file() else {
                        return Ok(Value::Null);
                    };
                    let path = picked.into_path().map_err(|e| e.to_string())?;
                    let checksum = services::checksum::sha256(&path).map_err(|e| e.to_string())?;
                    Ok(json!({ "path": path.to_string_lossy(), "size": checksum.size, "sha256": checksum.sha256 }))
                })
                .await
                .map_err(|e| format!("file checksum task failed: {e}"))?;
            }

            // `blocking_*` is safe HERE and only here: this is an async command,
            // so it is running on the runtime's pool, not the main thread.
            let picked: Vec<String> = if folder {
                let v = if multiple {
                    builder.blocking_pick_folders()
                } else {
                    builder.blocking_pick_folder().map(|p| vec![p])
                };
                v.unwrap_or_default()
                    .into_iter()
                    .map(|p| p.to_string())
                    .collect()
            } else {
                let v = if multiple {
                    builder.blocking_pick_files()
                } else {
                    builder.blocking_pick_file().map(|p| vec![p])
                };
                v.unwrap_or_default()
                    .into_iter()
                    .map(|p| p.to_string())
                    .collect()
            };

            // An empty list means "cancelled" — not an error. The caller decides
            // whether that is worth mentioning.
            Ok(json!({ "paths": picked, "cancelled": picked.is_empty() }))
        }

        "save" => {
            let mut builder = app.dialog().file();
            if let Some(t) = str_param("title") {
                builder = builder.set_title(t);
            }
            if let Some(name) = str_param("defaultPath") {
                builder = builder.set_file_name(name);
            }
            let path = builder.blocking_save_file().map(|p| p.to_string());
            Ok(json!({ "path": path, "cancelled": path.is_none() }))
        }

        "message" => {
            let message = str_param("message")
                .ok_or_else(|| "dialog/message needs a `message`".to_string())?;
            let mut builder = app.dialog().message(message);
            if let Some(t) = str_param("title") {
                builder = builder.title(t);
            }
            builder.blocking_show();
            Ok(json!({ "shown": true }))
        }

        other => Err(format!("unknown dialog action `{other}`")),
    }
}

/// Read the OS autostart state.
///
/// Not stored in our own settings: the registry is the source of truth, and a
/// user can turn the entry off from Task Manager without telling us. Asking the
/// OS every time is the only answer that cannot go stale.
///
/// Main window only — see `plugin_reap_orphans` for why app commands need a
/// label check.
#[tauri::command]
async fn host_autostart_get(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
) -> Result<bool, String> {
    require_main(&window)?;
    // The autostart plugin reads the registry, and a registry read on the
    // message thread is the same class of mistake as a file read there.
    tauri::async_runtime::spawn_blocking(move || {
        use tauri_plugin_autostart::ManagerExt;
        app.autolaunch()
            .is_enabled()
            .map_err(|e| format!("autostart query: {e}"))
    })
    .await
    .map_err(|e| format!("autostart task failed: {e}"))?
}

/// Turn autostart on or off, and report the state the OS ended up in.
///
/// Returns the re-read state rather than the requested one: enabling can fail
/// silently on some Windows policies, and the UI should show what actually
/// happened, not what was asked for.
#[tauri::command]
async fn host_autostart_set(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    enabled: bool,
) -> Result<bool, String> {
    require_main(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        use tauri_plugin_autostart::ManagerExt;
        let mgr = app.autolaunch();
        if enabled {
            mgr.enable().map_err(|e| format!("autostart enable: {e}"))?;
        } else {
            mgr.disable().map_err(|e| format!("autostart disable: {e}"))?;
        }
        mgr.is_enabled()
            .map_err(|e| format!("autostart query after set: {e}"))
    })
    .await
    .map_err(|e| format!("autostart task failed: {e}"))?
}

/// 有没有新版本。
///
/// **主窗口专用**，与其它宿主自管理命令同一道闸门（应用自定义命令不受 ACL 保护，
/// 更新的后果又是全局的，所以用窗口标签兜底）。
///
/// 只回答，不改任何状态：装不装由用户决定。
#[tauri::command]
async fn host_update_check(window: tauri::WebviewWindow) -> Result<Value, String> {
    use tauri_plugin_updater::UpdaterExt;
    require_main(&window)?;
    let app = window.app_handle().clone();
    let current = app.package_info().version.to_string();
    match app
        .updater()
        .map_err(|e| format!("updater unavailable: {e}"))?
        .check()
        .await
    {
        Ok(Some(update)) => Ok(serde_json::json!({
            "available": true,
            "current": current,
            "version": update.version,
            "notes": update.body,
        })),
        Ok(None) => Ok(serde_json::json!({ "available": false, "current": current })),
        Err(e) => Err(format!("update check failed: {e}")),
    }
}

#[tauri::command]
async fn host_shutdown_pending(
    window: tauri::WebviewWindow,
) -> Result<Option<host::shutdown::Request>, String> {
    require_main(&window)?;
    Ok(window.state::<host::shutdown::Shutdown>().pending())
}

#[tauri::command]
async fn host_shutdown_complete(window: tauri::WebviewWindow, id: u64) -> Result<bool, String> {
    require_main(&window)?;
    Ok(window.state::<host::shutdown::Shutdown>().complete(id))
}

/// 下载并安装更新，然后由安装器把新版本拉起来。
///
/// 三个平台事实决定了这个函数长什么样（都在更新器 crate 的 Windows 实现里）：
///
/// 1. **它装完会用 `std::process::exit(0)` 结束自己**，也就是**不走 Tauri 的退出事件** ——
///    本应用"退出时统一收会话"那条路在这里是断的。所以下面先手动跑一遍同一个函数，
///    否则更新这一下会把用户正在跑的子进程变成孤儿。
/// 2. 安装器默认被要求**装完自动启动新版本**，所以这里不需要自己重启。
/// 3. 它接受安装器本身或它的 zip 形态；我们发布的是 NSIS 的 setup.exe。
///
/// 重新 `check()` 一次而不是复用前端那份结果：用户可能隔了一会儿才点确认，
/// 这中间上游可能已经发了别的版本。确认的是"要不要装"，不是"装哪一个"。
#[tauri::command]
async fn host_update_install(window: tauri::WebviewWindow) -> Result<Value, String> {
    use tauri_plugin_updater::UpdaterExt;
    require_main(&window)?;
    let app = window.app_handle().clone();

    // 清场：更新会硬退出，退出钩子不跑。阻塞式工作交给线程池。
    tauri::async_runtime::spawn_blocking(crate::services::session::kill_all)
        .await
        .map_err(|e| format!("reap before update failed: {e}"))?;

    let updater = app
        .updater()
        .map_err(|e| format!("updater unavailable: {e}"))?;
    let Some(update) = updater
        .check()
        .await
        .map_err(|e| format!("update check failed: {e}"))?
    else {
        return Ok(serde_json::json!({ "installed": false, "reason": "up to date" }));
    };

    let version = update.version.clone();
    update
        .download_and_install(|_chunk, _total| {}, || {})
        .await
        .map_err(|e| format!("update install failed: {e}"))?;

    // Windows 上通常到不了这里：安装器已经被拉起，进程随即退出。
    Ok(serde_json::json!({ "installed": true, "version": version }))
}

/// App commands are not ACL-gated, so the window label is the gate.
fn require_main(window: &tauri::WebviewWindow) -> Result<(), String> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err(format!(
            "this command is main-window only (called from \"{}\")",
            window.label()
        ))
    }
}

/// Bring the main window back — the same three steps, in the same order, that
/// `ctx.windows.control(label, 'raise')` uses for a plugin window.
///
/// `unminimize` first, then `show`, then `set_focus`. The order is not
/// decoration: on Windows `set_focus` on a MINIMISED window does not restore it,
/// so the tray would look broken while every call returned Ok.
fn show_main_window(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        // The window was hidden on purpose; silence accumulated while it was
        // away is not an outage. Without this the first visible tick reloads
        // the page the user just asked for.
        ui_heartbeat::reset_silence();
        return;
    }
    // No window to show — which is exactly the case this menu item exists for.
    //
    // It used to be `if let Some(w) = ...` and nothing else, so a closed main
    // window turned 显示主窗口 into a no-op: the user clicked, nothing happened,
    // and the only thing that ever brought it back was the recovery ladder's
    // 180 s "rebuild the webview" rung — which is why it "took over a minute".
    //
    // The window can be genuinely gone, not just hidden: close-to-tray is
    // installed by the FRONTEND, so a ✕ before the page finishes booting (dev
    // mode takes ~10 s) destroys it, and the process survives because the
    // plugin windows are still open.
    //
    // Off the main thread: `build()` waits for the event loop.
    let app = app.clone();
    let _ = std::thread::Builder::new()
        .name("main-window".into())
        .spawn(move || {
            let config = app
                .config()
                .app
                .windows
                .iter()
                .find(|w| w.label == "main")
                .cloned();
            let Some(config) = config else {
                let _ = crate::services::storage::append_debug_log(
                    &app,
                    "host: cannot rebuild the main window — no `main` entry in tauri.conf.json",
                );
                return;
            };
            match ui_heartbeat::build_main_window(&app, &config) {
                Ok(()) => {
                    if let Some(w) = app.get_webview_window("main") {
                        let _ = w.show();
                        let _ = w.set_focus();
                    }
                    // The rebuilt page starts with a fresh, silent clock — and
                    // the window is created `visible: false` by config, so the
                    // silence that accumulated while it was gone would make the
                    // very next tick "repair" it with a reload. That reload is
                    // the extra "starting up" screen the user sees on reopen.
                    ui_heartbeat::reset_silence();
                    let _ = crate::services::storage::append_debug_log(
                        &app,
                        "host: the main window was rebuilt on demand (it did not exist)",
                    );
                }
                Err(e) => {
                    let _ = crate::services::storage::append_debug_log(
                        &app,
                        &format!("host: could not rebuild the main window: {e}"),
                    );
                }
            }
        });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Before the window exists: Ctrl+C must drain sessions too.
    #[cfg(windows)]
    console_exit::install();

    tauri::Builder::default()
        .manage(host::shutdown::Shutdown::default())
        .manage(binary_ipc::Transfers::default())
        .manage(file_ipc::FileHandles::default())
        .on_page_load(|webview, payload| {
            if payload.event() == tauri::webview::PageLoadEvent::Started {
                webview.state::<file_ipc::FileHandles>().close_window(webview.label());
                webview.state::<binary_ipc::Transfers>().close_window(webview.label());
                if let Some(host) = webview.try_state::<llm::Host>() {
                    if let Some(runtime) = host.initialized() {
                        runtime.cancel_owner(&format!("window:{}", webview.label()));
                    }
                }
            }
        })
        .plugin(tauri_plugin_opener::init())
        // Registered for its RUST API only. The plugin's own JS commands are
        // deliberately left un-permissioned in the capability files: a plugin
        // cannot import `@tauri-apps/plugin-dialog`, so the only way to a dialog
        // is through `plugin_dialog`, which gates on `rpc:dialog`.
        .plugin(tauri_plugin_dialog::init())
        // Rust API only, like the dialog plugin: a plugin cannot import the JS
        // package, so `notify` is reachable solely through the gateway service,
        // which gates on `rpc:notify`. Its own JS commands stay un-permissioned
        // in the capability files, so the direct path is ACL-denied.
        .plugin(tauri_plugin_notification::init())
        // LaunchAgent is the macOS mechanism; on Windows the plugin writes the
        // HKCU Run entry. No extra args: we want the app started plainly, and
        // the main window is what the user asked to see.
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_pty::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        // Rust API only, like the dialog and notification plugins: the frontend
        // never imports the updater's JS package, so its own commands stay
        // un-permissioned and the only way in is the two host commands below
        // (both main-window gated).
        //
        // Why the plugin at all instead of a hand-rolled HTTP check: it owns the
        // signature verification. That is exactly the part not to reimplement.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            plugin_rpc,
            plugin_rpc_raw,
            binary_ipc::plugin_binary_control,
            binary_ipc::plugin_binary_write,
            binary_ipc::plugin_binary_read,
            file_ipc::plugin_fs_control,
            file_ipc::plugin_fs_read,
            file_ipc::plugin_fs_write,
            plugin_register,
            llm::settings::host_llm_open,
            llm::settings::host_llm_admin,
            locale::host_locale_get,
            locale::host_locale_set,
            plugin_stream_open,
            plugin_stream_open_raw,
            plugin_stream_close,
            plugin_reap_orphans,
            host_diag,
            host_note,
            host_window_create,
            host_window_present,
            host_autostart_get,
            host_autostart_set,
            host_update_check,
            host_update_install,
            host_shutdown_pending,
            host_shutdown_complete,
            plugin_dialog,
            services::external::plugin_scan,
            services::external::plugin_info,
            services::external::plugin_read_entry,
            services::external::plugin_open_dir
        ])
        .setup(|app| {
            app.manage(locale::Host::default());
            app.manage(llm::Host::default());
            // The main window starts hidden; the frontend reveals it after
            // mounting its shell DOM (see
            // `src/main.js`). If the frontend never gets that far — a JS error,
            // a dev server that is down, a blank page — the window would stay
            // hidden forever and the app would look like it failed to launch.
            // This is the backstop for that, and the reason the hidden start is
            // safe to ship.
            // Watch the UI's heartbeat from here on: if it stops talking, the
            // HOST writes the evidence (the UI cannot — its channel is the one
            // that is broken). See `ui_heartbeat`.
            ui_heartbeat::spawn(app.handle().clone());
            // And keep a continuous record of the minutes BEFORE that happens:
            // the ladder above only knows what the world looks like at the
            // moment it fires, which is too late to say what changed.
            forensics::spawn(app.handle().clone());
            // And a 1 Hz probe ON the async runtime: if futures stop being
            // resumed, this counter freezes while the plain-thread ticker keeps
            // writing. That difference is the only way to tell "a service is
            // slow" from "the runtime is not running".
            forensics::spawn_async_beat();

            let handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_secs(5));
                if let Some(w) = handle.get_webview_window("main") {
                    if !w.is_visible().unwrap_or(true) {
                        let _ = w.show();
                        eprintln!(
                            "[host] frontend did not reveal the window within 5s — showing it anyway"
                        );
                    }
                }
            });
            // ---- system tray ----
            //
            // Closing the main window HIDES it (see `src/host/boot.js`), so the
            // tray is both the way back and the only way to quit. That makes it
            // load-bearing rather than a nicety, which is why a failure here is
            // FATAL instead of a warning: an app that hides on close and has no
            // tray cannot be quit from its own UI at all, and starting broken is
            // worse than not starting.
            let language = locale::cached_locale(app.handle());
            let show = tauri::menu::MenuItem::with_id(app, "show", locale::text(&language, "tray.show"), true, None::<&str>)?;
            // Recovery for a wedged window, without losing what it is watching:
            // a reload rebuilds every view in about a second, and the sessions
            // survive because `plugin_reap_orphans` is told to keep them.
            let reload =
                tauri::menu::MenuItem::with_id(app, "reload", locale::text(&language, "tray.reload"), true, None::<&str>)?;
            let restart =
                tauri::menu::MenuItem::with_id(app, "restart", locale::text(&language, "tray.restart"), true, None::<&str>)?;
            let quit = tauri::menu::MenuItem::with_id(app, "quit", locale::text(&language, "tray.quit"), true, None::<&str>)?;
            let separator = tauri::menu::PredefinedMenuItem::separator(app)?;
            let menu =
                tauri::menu::Menu::with_items(app, &[&show, &reload, &restart, &separator, &quit])?;

            let mut tray = tauri::tray::TrayIconBuilder::new()
                .tooltip("Toolbox")
                .menu(&menu)
                // Left click brings the window back; the menu is on the RIGHT
                // button, which is what a Windows user expects. Without this the
                // menu would also open on left click and the window would never
                // come forward.
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => show_main_window(app),
                    // `location.reload()` re-runs `boot()`; the flag in
                    // sessionStorage is what tells the next boot that these
                    // sessions belong to it (see `plugin_reap_orphans`).
                    "reload" => {
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.eval(ui_heartbeat::UI_RELOAD_JS);
                        }
                        show_main_window(app);
                    }
                    // Prepare plugins before request_restart. Main-thread restart
                    // skips Exit and would orphan PTY/Sidecar sessions; requesting
                    // restart preserves the native drain, but cannot be delayed
                    // through prevent_exit once its exit code is posted.
                    "restart" => host::shutdown::request(app, host::shutdown::Action::Restart),
                    // ExitRequested gives ordinary quit the same preparation.
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let tauri::tray::TrayIconEvent::Click {
                        button: tauri::tray::MouseButton::Left,
                        button_state: tauri::tray::MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_main_window(tray.app_handle());
                    }
                });

            // The icon comes from the bundle (`bundle.icon` in tauri.conf.json),
            // so there is no second copy to keep in sync with it.
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.build(app)?;
            app.manage(locale::TrayLabels { show, reload, restart, quit });
            locale::warm(app.handle().clone());

            Ok(())
        })
        // Close-to-tray belongs HERE, not in the frontend.
        //
        // The frontend installs `onCloseRequested` during `boot()`, which in dev
        // takes ~10 s — and a ✕ before that (or after the page died) DESTROYS
        // the window instead of hiding it. The process then survives because
        // the plugin windows are still open, so the app is left with no main
        // window: the tray's 显示主窗口 was a no-op (`if let Some`), and the only
        // thing that ever rebuilt it was the ladder's 180 s rung. That is the
        // "takes over a minute to show" report, and the invalid-HWND
        // `PostMessage failed 0x80070578` is the same event seen from the other
        // side: something posted to a window that no longer existed.
        //
        // The host can decide this without the frontend: ✕ = hide, and quitting
        // goes through the tray (or `app.exit`), which is the documented UX.
        .on_window_event(|window, event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                if let Some(runtime) = window.state::<llm::Host>().initialized() {
                    runtime.cancel_owner(&format!("window:{}", window.label()));
                }
                window.state::<file_ipc::FileHandles>().close_window(window.label());
                window
                    .state::<binary_ipc::Transfers>()
                    .close_window(window.label());
            }
            if window.label() != "main" {
                return;
            }
            match event {
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    let _ = window.hide();
                    let _ = crate::services::storage::append_debug_log(
                        window.app_handle(),
                        "host: main CloseRequested — prevented and hidden",
                    );
                }
                tauri::WindowEvent::Destroyed => {
                    let app = window.app_handle().clone();
                    let _ = crate::services::storage::append_debug_log(
                        &app,
                        "host: the main window was DESTROYED (CloseRequested did not prevent it)",
                    );
                    // Never leave the app without a main window: the tray item
                    // is then the only way back, and the user has to know to
                    // click it. `RECREATING` means WE destroyed it on purpose
                    // (the rebuild rung), which builds its own replacement.
                    if !ui_heartbeat::RECREATING.load(std::sync::atomic::Ordering::SeqCst)
                        && !app.state::<host::shutdown::Shutdown>().started()
                    {
                        // Debounced: a failing build must not spin.
                        static LAST: std::sync::atomic::AtomicU64 =
                            std::sync::atomic::AtomicU64::new(0);
                        let now = std::time::SystemTime::now()
                            .duration_since(std::time::UNIX_EPOCH)
                            .map(|d| d.as_millis() as u64)
                            .unwrap_or(0);
                        let prev = LAST.swap(now, std::sync::atomic::Ordering::SeqCst);
                        if now.saturating_sub(prev) > 5_000 {
                            show_main_window(&app);
                        }
                    }
                }
                _ => {}
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| match event {
            tauri::RunEvent::ExitRequested {
                api, code: Some(code), ..
            } if code != tauri::RESTART_EXIT_CODE
                && !app.state::<host::shutdown::Shutdown>().finishing() =>
            {
                api.prevent_exit();
                host::shutdown::request(app, host::shutdown::Action::Exit(code));
            }
            // The watchdog rebuilds the main webview by destroying it, and
            // destroying the LAST window asks the app to exit — which would
            // drain every session and quit, the opposite of "rebuild the UI".
            // Only the implicit request (`code: None`) is refused, so an
            // explicit quit from the tray still goes through even in that
            // window.
            tauri::RunEvent::ExitRequested { api, code: None, .. }
                if ui_heartbeat::RECREATING.load(std::sync::atomic::Ordering::SeqCst) =>
            {
                api.prevent_exit();
            }
            // ONE shutdown path for every live endpoint — sidecars, streams and
            // PTY sessions alike. Previously only sidecars were stopped, so PTY
            // children were orphaned.
            tauri::RunEvent::Exit => {
                if let Some(runtime) = app.state::<llm::Host>().initialized() {
                    runtime.cancel_all();
                }
                app.state::<file_ipc::FileHandles>().close_all();
                app.state::<binary_ipc::Transfers>().close_all();
                let n = services::session::kill_all();
                if n > 0 {
                    eprintln!("[host] stopped {n} live session(s) on exit");
                }
            }
            _ => {}
        });
}
