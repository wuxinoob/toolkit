//! Native preparation deadline; no renderer or Tokio worker is needed to finish.
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};
use toolkit_lib::host::shutdown::{Action, Shutdown};
use toolkit_lib::services::session::{self, SessionKind};

fn main() {
    for action in [Action::Exit(0), Action::Restart] {
        let state = Shutdown::default();
        let trace = Arc::new(Mutex::new(Vec::new()));
        let finished = state.clone();
        let observed = trace.clone();
        let (send, receive) = mpsc::channel();
        let request = state
            .start(action, Duration::from_millis(500), move |action, saved| {
                assert!(saved);
                assert!(finished.finishing());
                assert_eq!(&*observed.lock().unwrap(), &["saved"]);
                observed.lock().unwrap().push("cleanup");
                send.send(action).unwrap();
            })
            .unwrap();
        assert!(!state.finishing());
        assert!(state.pending().is_some());
        assert!(
            !state.complete(request.id + 1),
            "stale replies cannot finish another request"
        );
        assert!(state
            .start(Action::Restart, Duration::ZERO, |_, _| panic!(
                "duplicate exit"
            ))
            .is_none());
        assert!(receive.recv_timeout(Duration::from_millis(20)).is_err());
        trace.lock().unwrap().push("saved");
        assert!(state.complete(request.id));
        assert!(
            !state.complete(request.id),
            "duplicate acknowledgements do not run cleanup twice"
        );
        let final_action = receive.recv_timeout(Duration::from_secs(1)).unwrap();
        assert_eq!(
            std::mem::discriminant(&action),
            std::mem::discriminant(&final_action)
        );
        assert_eq!(&*trace.lock().unwrap(), &["saved", "cleanup"]);
        assert!(state.pending().is_none());
    }
    println!("PASS exit/restart: save precedes cleanup, first request wins and stale/duplicate replies are ignored");
    for unavailable in [false, true] {
        let state = Shutdown::default();
        let (send, receive) = mpsc::channel();
        let start = Instant::now();
        let request = state
            .start(
                Action::Exit(0),
                Duration::from_millis(60),
                move |_, saved| {
                    assert!(!saved);
                    send.send(()).unwrap();
                },
            )
            .unwrap();
        if unavailable {
            assert!(state.unavailable(request.id));
        }
        receive.recv_timeout(Duration::from_secs(1)).unwrap();
        assert!(start.elapsed() < Duration::from_secs(1));
        assert!(state.finishing());
        assert!(!state.complete(request.id));
    }
    println!("PASS unresponsive/missing renderer: a native deadline releases cleanup without an acknowledgement");

    let stopped = Arc::new(AtomicBool::new(false));
    let observed = stopped.clone();
    session::open(
        "shutdown-check",
        "engine",
        SessionKind::Sidecar,
        None,
        Arc::new(move || {
            observed.store(true, Ordering::SeqCst);
        }),
    )
    .unwrap();
    session::process_owner("shutdown-check", "engine", "owned-engine", true);
    assert_eq!(
        session::reap_orphans(),
        0,
        "renderer reload preserves background work"
    );
    assert!(!stopped.load(Ordering::SeqCst));
    let state = Shutdown::default();
    let (send, receive) = mpsc::channel();
    let request = state
        .start(Action::Exit(0), Duration::from_secs(1), move |_, _| {
            session::kill_all();
            send.send(()).unwrap();
        })
        .unwrap();
    assert!(
        !stopped.load(Ordering::SeqCst),
        "preparation leaves the engine available for saving"
    );
    assert!(state.complete(request.id));
    receive.recv_timeout(Duration::from_secs(1)).unwrap();
    assert!(stopped.load(Ordering::SeqCst));
    assert!(session::list(None).is_empty());
    println!("PASS background sessions: renderer reload preserves them; final native exit reclaims them after preparation");
}
