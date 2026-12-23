//! The window Duckweed lives in, and how to replace it while agents run.
//!
//! On Windows the page is drawn by a separate browser process. When that
//! process dies or stops working, nothing inside the window can bring it back:
//! the WebView has to be created again. Agents belong to this process, not to
//! the browser, so a new window can pick them up where the old one left off.
//!
//! The replacement is a second window with its own label. The old one is only
//! destroyed once the new page is ready to be shown, so a failed attempt
//! leaves everything as it was and the next one starts clean. (Tauri keeps the
//! label of a window whose WebView failed to start, so no label is reused.)

use std::sync::atomic::{AtomicU32, Ordering};
#[cfg(windows)]
use std::sync::Mutex;

use tauri::{AppHandle, Manager, WebviewWindow};

/// The label in `tauri.conf.json`. Replacements are `main-1`, `main-2`, ...
/// and `capabilities/default.json` grants them the same permissions.
const BASE: &str = "main";

static CURRENT: AtomicU32 = AtomicU32::new(0);
#[cfg(windows)]
static LAST: AtomicU32 = AtomicU32::new(0);

fn label_of(generation: u32) -> String {
    if generation == 0 { BASE.into() } else { format!("{BASE}-{generation}") }
}

/// Which replacement is in use, 0 for the window the app started with.
pub fn generation() -> u32 {
    CURRENT.load(Ordering::Acquire)
}

pub fn get(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window(&label_of(generation()))
}

pub fn is_current(label: &str) -> bool {
    label == label_of(generation())
}

/// Every replacement shares the saved position and size of the first window.
pub fn state_label(label: &str) -> &str {
    if label.starts_with(BASE) { BASE } else { label }
}

fn retired(app: &AppHandle) -> Vec<WebviewWindow> {
    app.webview_windows()
        .into_iter()
        .filter(|(label, _)| !is_current(label))
        .map(|(_, window)| window)
        .collect()
}

/// Close every window that has been replaced.
pub fn destroy_retired(app: &AppHandle) {
    for window in retired(app) {
        let _ = window.destroy();
    }
}

/// Show the current window. A replacement takes over the state of the window
/// it replaces, so recovering in the background does not interrupt the user.
pub fn reveal(app: &AppHandle) -> tauri::Result<()> {
    let Some(window) = get(app) else { return Ok(()) };
    let old: Vec<_> = retired(app)
        .into_iter()
        .filter(|window| window.is_visible().unwrap_or(false))
        .collect();
    let minimized = old.iter().any(|window| window.is_minimized().unwrap_or(false));
    let focused = old.iter().any(|window| window.is_focused().unwrap_or(false));
    window.show()?;
    if minimized {
        window.minimize()?;
    } else if old.is_empty() || focused {
        window.set_focus()?;
    }
    destroy_retired(app);
    Ok(())
}

/// The UI thread, while it is inside the creation of a window.
#[cfg(windows)]
static CREATING: Mutex<Option<u32>> = Mutex::new(None);

/// Create a new window and make it the current one. Blocks until its WebView
/// is up, so it must run on a thread of its own: when the browser dies or
/// hangs meanwhile, only `cancel_creation` gets this call to return.
#[cfg(windows)]
pub fn replace(app: &AppHandle) -> Result<(), String> {
    use tauri_plugin_window_state::AppHandleExt;

    // The new window restores its place from this. It has to run on the UI
    // thread, where the plugin's own event handlers take the same lock. After
    // a failed attempt the place is already saved, and the plugin could read it
    // from the window that never got to be shown.
    if retired(app).is_empty() {
        let saver = app.clone();
        let _ = app.run_on_main_thread(move || {
            let _ = saver.save_window_state(crate::window_state_flags());
        });
    }

    let generation = LAST.fetch_add(1, Ordering::AcqRel) + 1;
    let mut config = app
        .config()
        .app
        .windows
        .first()
        .cloned()
        .ok_or("no window is configured")?;
    config.label = label_of(generation);
    // These run in order on the UI thread, around the creation itself.
    app.run_on_main_thread(|| {
        *creating() = Some(unsafe { windows_sys::Win32::System::Threading::GetCurrentThreadId() });
    })
    .map_err(|error| error.to_string())?;
    let (up, wait) = std::sync::mpsc::channel();
    let built = tauri::WebviewWindowBuilder::from_config(app, &config)
        .and_then(|builder| builder.build())
        .and_then(|window| {
            // `build` only queues the work. This closure runs once the WebView
            // exists and is dropped unused when it could not be created.
            window.with_webview(move |_| {
                let _ = up.send(());
            })?;
            Ok(window)
        });
    let _ = app.run_on_main_thread(finish_creation);
    let window = built.map_err(|error| error.to_string())?;
    if wait.recv().is_err() {
        let _ = window.destroy();
        return Err("the WebView could not be created".into());
    }

    if let Some(icon) = app.default_window_icon().cloned() {
        let _ = window.set_icon(icon);
    }
    // First, so that a failure reported right away counts as the current one.
    CURRENT.store(generation, Ordering::Release);
    crate::prepare_webview(&window);
    Ok(())
}

#[cfg(windows)]
fn creating() -> std::sync::MutexGuard<'static, Option<u32>> {
    CREATING.lock().unwrap_or_else(|error| error.into_inner())
}

/// Abandon the window being created. The UI thread is pumping messages until
/// the browser answers, and WebView2 never answers for a browser that ended in
/// the meantime. That inner loop gives up with an error on `WM_QUIT`.
#[cfg(windows)]
pub fn cancel_creation() {
    use windows_sys::Win32::UI::WindowsAndMessaging::{PostThreadMessageW, WM_QUIT};
    // Held while posting, so `finish_creation` cannot miss the message.
    let creating = creating();
    if let Some(thread) = *creating {
        unsafe { PostThreadMessageW(thread, WM_QUIT, 0, 0) };
    }
}

/// Runs right after the creation, before the app's own event loop looks at its
/// messages again: a leftover `WM_QUIT` would make that loop end the app.
#[cfg(windows)]
fn finish_creation() {
    use windows_sys::Win32::UI::WindowsAndMessaging::{PeekMessageW, MSG, PM_REMOVE, WM_QUIT};
    let mut creating = creating();
    *creating = None;
    unsafe {
        let mut message: MSG = std::mem::zeroed();
        while PeekMessageW(&mut message, std::ptr::null_mut(), WM_QUIT, WM_QUIT, PM_REMOVE) != 0 {}
    }
}

#[cfg(windows)]
pub fn is_creating() -> bool {
    creating().is_some()
}

#[cfg(windows)]
static BROWSER_PID: AtomicU32 = AtomicU32::new(0);

/// Remember the browser process behind a window.
#[cfg(windows)]
pub fn note_browser(pid: u32) {
    BROWSER_PID.store(pid, Ordering::Release);
}

/// The browser processes this app is using.
///
/// The noted process covers a browser shared with another Duckweed window. The
/// direct children cover one that is still starting. Names are checked because
/// Windows reuses the ids of processes that ended.
#[cfg(windows)]
fn browsers() -> Vec<u32> {
    let noted = BROWSER_PID.load(Ordering::Acquire);
    let own = std::process::id();
    let mut born_after = crate::process_tree::parent_check();
    crate::process_tree::process_snapshot()
        .into_iter()
        .filter(|process| {
            process.name.eq_ignore_ascii_case("msedgewebview2.exe")
                && (process.pid == noted || (process.ppid == own && born_after(own, process.pid)))
        })
        .map(|process| process.pid)
        .collect()
}

#[cfg(windows)]
pub fn has_browser() -> bool {
    !browsers().is_empty()
}

/// End the browser process and wait for it to go, so a new one can take over
/// its profile.
#[cfg(windows)]
pub fn end_browser() {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        OpenProcess, TerminateProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
    };

    for pid in browsers() {
        unsafe {
            let handle = OpenProcess(PROCESS_TERMINATE | PROCESS_SYNCHRONIZE, 0, pid);
            if handle.is_null() {
                continue;
            }
            if TerminateProcess(handle, 1) != 0 {
                WaitForSingleObject(handle, 5_000);
            }
            CloseHandle(handle);
        }
    }
    BROWSER_PID.store(0, Ordering::Release);
}

/// Windows ends browser processes itself while signing out or shutting down.
#[cfg(windows)]
pub fn system_is_shutting_down() -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_SHUTTINGDOWN};
    unsafe { GetSystemMetrics(SM_SHUTTINGDOWN) != 0 }
}

/// Other systems stop the process with a signal, which skips the exit event.
#[cfg(not(windows))]
pub fn system_is_shutting_down() -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replacements_keep_the_saved_place_and_the_permissions_of_the_first_window() {
        assert_eq!(label_of(0), "main");
        assert_eq!(label_of(3), "main-3");
        assert_eq!(state_label("main"), "main");
        assert_eq!(state_label("main-3"), "main");

        let config: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert!(config["app"]["windows"][0].get("label").is_none(), "Tauri names the window \"main\" by default");
        let capabilities: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
        assert_eq!(capabilities["windows"], serde_json::json!(["main", "main-*"]));
    }
}
