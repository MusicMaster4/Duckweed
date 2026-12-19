//! Records when the native UI thread stops answering.
//!
//! Every pane's output, every reply to the WebView and the window itself go
//! through that one thread. While it is stalled, agents look disconnected even
//! though they keep working, and nothing else on disk says what happened. The
//! record names the synchronous command that was running, when there was one.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager};

const BEAT: Duration = Duration::from_secs(1);
/// Windows marks a window as not responding after the same delay.
const STALLED_AFTER: Duration = Duration::from_secs(5);

/// The command currently executing on the UI thread, and since when.
static COMMAND: Mutex<Option<(String, Instant)>> = Mutex::new(None);

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Record {
    timestamp: String,
    app_version: String,
    event: &'static str,
    stalled_ms: u64,
    /// Only synchronous commands stay here long enough to be seen.
    command: Option<String>,
    command_ms: Option<u64>,
    agents: Option<serde_json::Value>,
}

/// Run one command dispatch, remembering its name while it is on the UI thread.
pub fn during<T>(command: &str, run: impl FnOnce() -> T) -> T {
    *COMMAND.lock().unwrap_or_else(|error| error.into_inner()) =
        Some((command.to_owned(), Instant::now()));
    let result = run();
    *COMMAND.lock().unwrap_or_else(|error| error.into_inner()) = None;
    result
}

fn record(app: &AppHandle, log: &Option<PathBuf>, event: &'static str, stalled: Duration) {
    let Some(path) = log.as_deref() else { return };
    let running = COMMAND
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .clone();
    let record = Record {
        timestamp: chrono::Utc::now().to_rfc3339(),
        app_version: app.package_info().version.to_string(),
        event,
        stalled_ms: stalled.as_millis() as u64,
        command_ms: running.as_ref().map(|(_, since)| since.elapsed().as_millis() as u64),
        command: running.map(|(name, _)| name),
        agents: app.try_state::<crate::AgentProcManager>().map(|manager| manager.diagnostics(None)),
    };
    if let Err(error) = crate::append_crash_recovery_record(path, &record) {
        eprintln!("duckweed: could not record a UI thread stall: {error}");
    }
}

/// Post one beat at a time to the UI thread and note how long each takes to run.
pub fn start(app: AppHandle) -> Result<(), String> {
    let log = app
        .path()
        .app_log_dir()
        .ok()
        .map(|directory| directory.join("crash-recovery.log"));
    std::thread::Builder::new()
        .name("ui-thread-watch".into())
        .spawn(move || {
            let answered = Arc::new(AtomicBool::new(true));
            let mut asked = Instant::now();
            let mut reported = false;
            loop {
                std::thread::sleep(BEAT);
                if app.get_webview_window("main").is_none() {
                    break;
                }
                if !answered.load(Ordering::Acquire) {
                    if !reported && asked.elapsed() >= STALLED_AFTER {
                        reported = true;
                        record(&app, &log, "ui_thread_stalled", asked.elapsed());
                    }
                    continue;
                }
                if reported {
                    reported = false;
                    record(&app, &log, "ui_thread_resumed", asked.elapsed());
                }
                answered.store(false, Ordering::Release);
                asked = Instant::now();
                let beat = answered.clone();
                if app
                    .run_on_main_thread(move || beat.store(true, Ordering::Release))
                    .is_err()
                {
                    break;
                }
            }
        })
        .map(|_| ())
        .map_err(|error| error.to_string())
}
