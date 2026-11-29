//! Run on an interactive Windows desktop to check real window activation.

#[cfg(windows)]
fn main() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use toolkit_lib::host::windows::present_inactive;
    use toolkit_lib::services::{screen::ScreenService, Service};
    use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        GetActiveWindow, GetFocus, SetActiveWindow, SetFocus,
    };
    use windows_sys::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, GetForegroundWindow, GetWindowLongPtrW, IsChild, SetForegroundWindow,
        GWL_EXSTYLE, WM_KILLFOCUS, WS_CHILD, WS_EX_NOACTIVATE, WS_VISIBLE,
    };

    static LOST_FOCUS: AtomicUsize = AtomicUsize::new(0);
    unsafe extern "system" fn observe_focus(
        window: HWND,
        message: u32,
        param: WPARAM,
        data: LPARAM,
        _id: usize,
        _context: usize,
    ) -> LRESULT {
        if message == WM_KILLFOCUS {
            LOST_FOCUS.fetch_add(1, Ordering::SeqCst);
        }
        unsafe { DefSubclassProc(window, message, param, data) }
    }

    let data = tempfile::tempdir().unwrap();
    let mut context = tauri::generate_context!();
    context.config_mut().identifier =
        format!("com.tan18.toolkit.window-checks-{}", std::process::id());
    let browser_args = context
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == "main")
        .and_then(|window| window.additional_browser_args.clone());
    context.config_mut().app.windows.clear();
    tauri::Builder::default().build(context).unwrap().run(move |app, event| {
        if !matches!(event, tauri::RunEvent::Ready) {
            return;
        }
        let before = unsafe { GetForegroundWindow() };
        let checked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let mut builder = tauri::WebviewWindowBuilder::new(app, "plugin-window-check",
                tauri::WebviewUrl::External("about:blank".parse().unwrap()))
                .title("Toolkit window checks").inner_size(240.0, 100.0)
                .visible(false).focused(false).data_directory(data.path().join("webview"));
            if let Some(args) = &browser_args {
                builder = builder.additional_browser_args(args);
            }
            let popup = builder.build().unwrap();
            let hwnd = popup.hwnd().unwrap().0;
            assert_eq!(unsafe { GetForegroundWindow() }, before);
            for _ in 0..3 {
                present_inactive(&popup.as_ref().window(), true, None).unwrap();
                assert!(popup.is_visible().unwrap());
                assert_eq!(unsafe { GetForegroundWindow() }, before);
                assert_eq!(unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) } & WS_EX_NOACTIVATE as isize, 0);
                present_inactive(&popup.as_ref().window(), false, Some(false)).unwrap();
                assert!(popup.is_visible().unwrap());
                assert_eq!(unsafe { GetForegroundWindow() }, before);
                assert_ne!(unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) } & WS_EX_NOACTIVATE as isize, 0);
                popup.hide().unwrap();
                assert!(!popup.is_visible().unwrap());
                present_inactive(&popup.as_ref().window(), false, Some(true)).unwrap();
                assert!(!popup.is_visible().unwrap());
                assert_eq!(unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) } & WS_EX_NOACTIVATE as isize, 0);
            }
            println!("PASS inactive presentation: repeated show, hide and focusability changes preserve foreground");

            // The old foreground-only check misses activation inside the host's
            // own UI thread. An EDIT child models a focused plugin text field;
            // even a brief loss would trigger the plugin's blur handler.
            let mut builder = tauri::WebviewWindowBuilder::new(app, "plugin-editor-check",
                tauri::WebviewUrl::External("about:blank".parse().unwrap()))
                .title("Toolkit focused input check").inner_size(320.0, 120.0)
                .visible(false).focused(false).data_directory(data.path().join("webview"));
            if let Some(args) = &browser_args {
                builder = builder.additional_browser_args(args);
            }
            let editor = builder.build().unwrap();
            editor.show().unwrap();
            editor.set_focus().unwrap();
            let editor_hwnd = editor.hwnd().unwrap().0;
            let input = unsafe {
                CreateWindowExW(0, windows_sys::w!("EDIT"), windows_sys::w!("keep input focus"),
                    WS_CHILD | WS_VISIBLE, 10, 10, 280, 30, editor_hwnd,
                    std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null())
            };
            assert!(!input.is_null());
            editor.show().unwrap();
            editor.set_focus().unwrap();
            unsafe { SetActiveWindow(editor_hwnd); SetFocus(input) };
            let input_foreground = unsafe { GetForegroundWindow() };
            assert_eq!(unsafe { GetActiveWindow() }, editor_hwnd);
            assert_eq!(unsafe { GetFocus() }, input);
            assert_ne!(unsafe { SetWindowSubclass(input, Some(observe_focus), 2, 0) }, 0);
            let assert_input = |foreground| {
                assert_eq!(LOST_FOCUS.load(Ordering::SeqCst), 0,
                    "inactive presentation must not send WM_KILLFOCUS to the current input");
                assert_eq!(unsafe { GetForegroundWindow() }, foreground);
                assert_eq!(unsafe { GetActiveWindow() }, editor_hwnd);
                assert_eq!(unsafe { GetFocus() }, input);
            };
            for focusable in [None, Some(false), Some(true)] {
                popup.hide().unwrap();
                for _ in 0..3 {
                    present_inactive(&popup.as_ref().window(), true, focusable).unwrap();
                    assert!(popup.is_visible().unwrap());
                    assert_input(input_foreground);
                    for value in [false, true, false] {
                        present_inactive(&popup.as_ref().window(), false, Some(value)).unwrap();
                        assert!(popup.is_visible().unwrap());
                        assert_input(input_foreground);
                    }
                    popup.hide().unwrap();
                    assert!(!popup.is_visible().unwrap());
                    assert_input(input_foreground);
                }
            }
            present_inactive(&editor.as_ref().window(), true, None).unwrap();
            assert_input(input_foreground);
            // Establish an actually maximized native window, then start a new
            // focus snapshot. Explicit maximize is allowed to activate it.
            popup.show().unwrap();
            popup.maximize().unwrap();
            let maximized_size = popup.outer_size().unwrap();
            popup.hide().unwrap();
            unsafe { SetActiveWindow(editor_hwnd); SetFocus(input) };
            let input_foreground = unsafe { GetForegroundWindow() };
            LOST_FOCUS.store(0, Ordering::SeqCst);
            assert_input(input_foreground);
            for focusable in [None, Some(true), Some(false), Some(true)] {
                present_inactive(&popup.as_ref().window(), true, focusable).unwrap();
                assert!(popup.is_visible().unwrap());
                assert!(popup.is_maximized().unwrap());
                assert_eq!(popup.outer_size().unwrap(), maximized_size);
                assert_input(input_foreground);
            }
            popup.hide().unwrap();
            assert_input(input_foreground);
            println!("PASS maximized popup: inactive presentation preserves input focus and window state");
            unsafe { RemoveWindowSubclass(input, Some(observe_focus), 2) };
            editor.destroy().unwrap();
            println!("PASS same-thread input: inactive show and focusability changes never blur the active editor");
            present_inactive(&popup.as_ref().window(), false, Some(true)).unwrap();
            popup.show().unwrap();
            popup.set_focus().unwrap();
            assert_eq!(unsafe { GetActiveWindow() }, hwnd,
                "active presentation must be able to focus the test window");
            assert!(unsafe { GetFocus() == hwnd || IsChild(hwnd, GetFocus()) != 0 },
                "explicit activation must focus the popup or its WebView child");
            println!("PASS active presentation: regular show and focus still activate");
            let monitors = ScreenService.dispatch(app, "checks", "monitors", serde_json::Value::Null).unwrap();
            let monitors = monitors.as_array().unwrap();
            assert!(!monitors.is_empty());
            for monitor in monitors {
                assert_eq!(monitor["unit"], "physical");
                assert!(monitor["position"]["x"].is_i64());
                assert!(monitor["position"]["y"].is_i64());
                assert!(monitor["workArea"]["width"].as_u64().unwrap() > 0);
                assert!(monitor["workArea"]["height"].as_u64().unwrap() > 0);
            }
            println!("PASS monitor geometry: {} displays matched to native work areas", monitors.len());
            popup.destroy().unwrap();
        }));
        if !before.is_null() {
            unsafe { SetForegroundWindow(before) };
        }
        app.exit(i32::from(checked.is_err()));
    });
}

#[cfg(not(windows))]
fn main() {
    println!("window-checks requires an interactive Windows desktop");
}
