//! Notices when the interface stops answering, and brings it back.
//!
//! Two things have to keep moving for a pane to show anything. The native UI
//! thread carries every pane's output and every reply to the WebView. The
//! page's own main thread turns them into what is on screen. When either one
//! stops, agents keep working behind a window that no longer changes, and
//! nothing else on disk says what happened.
//!
//! A stalled UI thread is recorded with the synchronous command that was
//! running. A page that stays silent is recorded and restarted: its process is
//! ended, which takes the same recovery path as a renderer crash. Agents are
//! not touched and reattach to the new page.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager};

const BEAT: Duration = Duration::from_secs(1);
/// Windows marks a window as not responding after the same delay.
const STALLED_AFTER: Duration = Duration::from_secs(5);
/// Beats between two pings of the page.
const PING_EVERY: u32 = 5;
/// Unanswered pings in a row before the page counts as stuck: one minute in
/// which its main thread never ran a single queued task. Garbage collection
/// and long renders pause it for seconds, not for this long.
const SILENT_PINGS: u32 = 12;
/// A page that has not answered yet is still loading. Starting its process
/// and reading a large workspace can take a while on a machine short of memory.
const LOADING_PINGS: u32 = 60;

/// Self-contained, so it works in whatever document is current without
/// anything installed by the app. Runs as an ordinary task on the page's main
/// thread and answers through the same IPC every other call uses.
const PING: &str = "(function(){try{var t=window.__TAURI_INTERNALS__;if(t&&t.invoke){t.invoke('renderer_pulse',{heapMb:Math.round(((performance.memory||{}).usedJSHeapSize||0)/1048576)}).catch(function(){})}}catch(e){}})()";

/// The command currently executing on the UI thread, and since when.
static COMMAND: Mutex<Option<(String, Instant)>> = Mutex::new(None);
/// Answers received from the page since the app started.
static PULSES: AtomicU64 = AtomicU64::new(0);
static HEAP_MB: AtomicU64 = AtomicU64::new(0);
/// Set when the renderer process is known to have ended, so the next page
/// gets the time a fresh one needs before its silence means anything.
static RESTARTED: AtomicBool = AtomicBool::new(false);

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
    /// JavaScript heap the page last reported, for a page that went silent.
    #[serde(skip_serializing_if = "Option::is_none")]
    renderer_heap_mb: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    system_memory: Option<crate::memory::SystemMemory>,
    #[serde(skip_serializing_if = "Option::is_none")]
    recovery_action: Option<&'static str>,
}

/// Run one command dispatch, remembering its name while it is on the UI thread.
pub fn during<T>(command: &str, run: impl FnOnce() -> T) -> T {
    *COMMAND.lock().unwrap_or_else(|error| error.into_inner()) =
        Some((command.to_owned(), Instant::now()));
    let result = run();
    *COMMAND.lock().unwrap_or_else(|error| error.into_inner()) = None;
    result
}

/// The page answered a ping.
pub fn pulse(heap_mb: Option<u64>) {
    HEAP_MB.store(heap_mb.unwrap_or(0), Ordering::Relaxed);
    PULSES.fetch_add(1, Ordering::Release);
}

/// The renderer process ended and a new page is on its way.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn renderer_restarted() {
    RESTARTED.store(true, Ordering::Release);
}

fn record(
    app: &AppHandle,
    log: &Option<PathBuf>,
    event: &'static str,
    stalled: Duration,
    recovery_action: Option<&'static str>,
) {
    let Some(path) = log.as_deref() else { return };
    let running = COMMAND
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .clone();
    let renderer = recovery_action.is_some();
    let record = Record {
        timestamp: chrono::Utc::now().to_rfc3339(),
        app_version: app.package_info().version.to_string(),
        event,
        stalled_ms: stalled.as_millis() as u64,
        command_ms: running.as_ref().map(|(_, since)| since.elapsed().as_millis() as u64),
        command: running.map(|(name, _)| name),
        agents: app.try_state::<crate::AgentProcManager>().map(|manager| manager.diagnostics(None)),
        renderer_heap_mb: renderer.then(|| HEAP_MB.load(Ordering::Relaxed)),
        system_memory: if renderer { crate::memory::status() } else { None },
        recovery_action,
    };
    if let Err(error) = crate::append_crash_recovery_record(path, &record) {
        eprintln!("duckweed: could not record an interface stall: {error}");
    }
}

/// Whether a silent page is restarted or only recorded. A debugger paused on
/// a breakpoint looks exactly like a stuck page, so development builds only
/// record unless asked to recover.
fn recovers() -> bool {
    match std::env::var("DUCKWEED_RENDERER_RECOVERY").as_deref() {
        Ok("0") => false,
        Ok("1") => true,
        _ => !cfg!(debug_assertions),
    }
}

/// End the page's renderer process. WebView2 reports that as a renderer exit,
/// and the existing handler frees the agents' channels and reloads. A reload
/// alone cannot help: it needs the very thread that stopped answering.
fn restart_renderer(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else { return };
    #[cfg(windows)]
    {
        let _ = window.with_webview(|webview| unsafe {
            use webview2_com::Microsoft::Web::WebView2::Win32::{
                ICoreWebView2Environment8, COREWEBVIEW2_PROCESS_KIND,
                COREWEBVIEW2_PROCESS_KIND_RENDERER,
            };
            use windows_core::Interface;
            use windows_sys::Win32::Foundation::CloseHandle;
            use windows_sys::Win32::System::Threading::{OpenProcess, TerminateProcess, PROCESS_TERMINATE};

            let mut ended = 0;
            if let Ok(infos) = webview
                .environment()
                .cast::<ICoreWebView2Environment8>()
                .and_then(|environment| environment.GetProcessInfos())
            {
                let mut count = 0;
                let _ = infos.Count(&mut count);
                for index in 0..count {
                    let Ok(info) = infos.GetValueAtIndex(index) else { continue };
                    let mut kind = COREWEBVIEW2_PROCESS_KIND(0);
                    let mut pid = 0;
                    if info.Kind(&mut kind).is_err()
                        || kind != COREWEBVIEW2_PROCESS_KIND_RENDERER
                        || info.ProcessId(&mut pid).is_err()
                    {
                        continue;
                    }
                    let process = OpenProcess(PROCESS_TERMINATE, 0, pid as u32);
                    if process.is_null() {
                        continue;
                    }
                    if TerminateProcess(process, 1) != 0 {
                        ended += 1;
                    }
                    CloseHandle(process);
                }
            }
            // No renderer to end: the page never got one, so ask for one.
            if ended == 0 {
                if let Ok(core) = webview.controller().CoreWebView2() {
                    let _ = core.Reload();
                }
            }
        });
    }
    #[cfg(not(windows))]
    {
        let _ = window.reload();
    }
}

/// Post one beat at a time to the UI thread and note how long each takes to
/// run. Every few beats, ping the page as well.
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
            let mut rejected = 0u32;
            let mut beats = 0u32;
            let mut pulses = PULSES.load(Ordering::Acquire);
            let mut silent = 0u32;
            // Nothing has answered yet: the first page is still loading.
            let mut loaded = false;
            loop {
                std::thread::sleep(BEAT);
                let Some(window) = app.get_webview_window("main") else { break };
                if !answered.load(Ordering::Acquire) {
                    if !reported && asked.elapsed() >= STALLED_AFTER {
                        reported = true;
                        record(&app, &log, "ui_thread_stalled", asked.elapsed(), None);
                    }
                    // Pings travel through the stalled thread. The page's
                    // silence says nothing about the page meanwhile.
                    continue;
                }
                if reported {
                    reported = false;
                    record(&app, &log, "ui_thread_resumed", asked.elapsed(), None);
                }

                beats += 1;
                if beats % PING_EVERY == 0 {
                    if RESTARTED.swap(false, Ordering::AcqRel) {
                        loaded = false;
                        silent = 0;
                    }
                    let now = PULSES.load(Ordering::Acquire);
                    if now != pulses {
                        pulses = now;
                        silent = 0;
                        loaded = true;
                    } else {
                        silent += 1;
                    }
                    if silent >= if loaded { SILENT_PINGS } else { LOADING_PINGS } {
                        let recover = recovers();
                        record(
                            &app,
                            &log,
                            "renderer_stalled",
                            BEAT * PING_EVERY * silent,
                            Some(if recover { "restart_renderer" } else { "record_only" }),
                        );
                        if recover {
                            restart_renderer(&app);
                        }
                        silent = 0;
                        loaded = false;
                    }
                    let _ = window.eval(PING);
                }

                answered.store(false, Ordering::Release);
                asked = Instant::now();
                let beat = answered.clone();
                if app
                    .run_on_main_thread(move || beat.store(true, Ordering::Release))
                    .is_err()
                {
                    // The thread's queue refused the beat, which happens when
                    // it is full. That is a symptom to record, not a reason to
                    // stop watching: try again with the next beat.
                    answered.store(true, Ordering::Release);
                    rejected += 1;
                    if rejected == 5 {
                        record(&app, &log, "ui_queue_rejected", BEAT * rejected, None);
                    }
                } else {
                    rejected = 0;
                }
            }
        })
        .map(|_| ())
        .map_err(|error| error.to_string())
}
