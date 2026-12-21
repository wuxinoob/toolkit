//! A bounded plugin preparation phase before the existing native exit cleanup.
use serde::Serialize;
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager};

pub const EVENT: &str = "host:prepare-exit";
pub const SAVE_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Clone, Copy, Debug)]
pub enum Action {
    Exit(i32),
    Restart,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub id: u64,
    pub reason: &'static str,
    pub deadline_ms: u64,
}

struct Pending {
    request: Request,
    complete: Option<mpsc::Sender<bool>>,
}

#[derive(Default)]
struct State {
    started: bool,
    finishing: bool,
    pending: Option<Pending>,
}

#[derive(Default, Clone)]
pub struct Shutdown(Arc<Mutex<State>>);

impl Shutdown {
    pub fn start(
        &self,
        action: Action,
        timeout: Duration,
        finish: impl FnOnce(Action, bool) + Send + 'static,
    ) -> Option<Request> {
        let deadline = Instant::now() + timeout;
        let (request, receive) = self.begin(action, timeout)?;
        let state = self.clone();
        std::thread::spawn(move || {
            let saved = receive
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .unwrap_or(false);
            state.finish();
            finish(action, saved);
        });
        Some(request)
    }

    fn begin(&self, action: Action, timeout: Duration) -> Option<(Request, mpsc::Receiver<bool>)> {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if state.started {
            return None;
        }
        state.started = true;
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
        let request = Request {
            id: NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed),
            reason: match action {
                Action::Exit(_) => "exit",
                Action::Restart => "restart",
            },
            deadline_ms: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64
                + timeout.as_millis() as u64,
        };
        let (send, receive) = mpsc::channel();
        state.pending = Some(Pending {
            request: request.clone(),
            complete: Some(send),
        });
        Some((request, receive))
    }

    pub fn pending(&self) -> Option<Request> {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .pending
            .as_ref()
            .map(|p| p.request.clone())
    }

    pub fn complete(&self, id: u64) -> bool {
        self.release(id, true)
    }

    pub fn unavailable(&self, id: u64) -> bool {
        self.release(id, false)
    }

    fn release(&self, id: u64, acknowledged: bool) -> bool {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let Some(pending) = state.pending.as_mut().filter(|p| p.request.id == id) else {
            return false;
        };
        pending
            .complete
            .take()
            .is_some_and(|send| send.send(acknowledged).is_ok())
    }

    pub fn finish(&self) {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        state.finishing = true;
        state.pending = None;
    }

    pub fn started(&self) -> bool {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).started
    }

    pub fn finishing(&self) -> bool {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).finishing
    }
}

pub fn request(app: &tauri::AppHandle, action: Action) {
    let worker = app.clone();
    // A dedicated native timer also works when the renderer or async workers
    // cannot answer. Never block the UI thread waiting for JavaScript.
    let request = app
        .state::<Shutdown>()
        .start(action, SAVE_TIMEOUT, move |action, saved| {
            eprintln!("[host] exit preparation finished (acknowledged={saved})");
            match action {
                Action::Exit(code) => worker.exit(code),
                // Tauri's restart code cannot be prevented, so request it only now.
                Action::Restart => worker.request_restart(),
            }
        });
    let Some(request) = request else { return };
    if let Err(error) = app.emit_to("main", EVENT, request.clone()) {
        eprintln!("[host] cannot request plugin save: {error}");
        app.state::<Shutdown>().unavailable(request.id);
    }
}
