# Toolkit's Tao patch

This directory contains the crates.io `tao` 0.37.1 source, including its Apache-2.0
license. The root application's `[patch.crates-io]` selects it; the global Cargo
registry and other applications are untouched.

Original crates.io archive SHA-256:
`f37f381f4e048e6cdf038b5705f8cf14ad108279d46eb968140a7b291aba9400`.

The only runtime source changes are in
`src/platform_impl/windows/window_state.rs`, in `WindowFlags::apply_diff`:

- The final `ShowWindow` call uses `SW_SHOWNA` when the effective Win32 extended
  style contains `WS_EX_NOACTIVATE`.
- Under that same style, an unchanged `MAXIMIZED` flag does not trigger a redundant
  `SW_MAXIMIZE` before the final show. That would activate the window even though
  the operation only changes visibility or focusability. Native styles and
  `SW_SHOWNA` retain the existing maximized state.

Initial presentation, explicit maximize/restore operations, and ordinary
focusable windows keep their upstream behavior.

Why check the effective style rather than just Tao's `FOCUSABLE` flag? Toolkit's
`present_inactive` temporarily preserves `WS_EX_NOACTIVATE` while Tauri updates
visibility or focusability. The requested final focusability can remain true;
showing the window must still leave the active window and its focused input
alone. `SW_SHOW` ignores that intention even with the style set. Handling this
inside Tao keeps its visibility cache consistent, so normal hide/show and focus
continue to work. Re-focusing the old window afterwards would already have sent
the unwanted blur notification.

Upstream context: [Tao PR #1358](https://github.com/tauri-apps/tao/pull/1358)
addresses non-focusable windows, but does not cover Toolkit's scoped guard with
final `focusable: true`. Do not remove this patch on version number alone.

Before upgrading or removing it, run `window-checks` on an interactive Windows
desktop. It checks external foreground preservation and, separately, same-thread
active-window/input preservation with a `WM_KILLFOCUS` counter, repeated show/hide,
focusability changes, maximized popup state, and explicit activation. Run ordinary host/build checks too.
Keep upstream source changes confined to this documented patch.
