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
//! ended, which takes the same recovery path as a renderer crash. When that
//! does not bring it back, or the browser process behind the page is gone, the
//! window itself is replaced, for as many attempts as it takes. Agents are not
//! touched and reattach to the new page.
//!
//! A page can also be healthy behind a window that shows nothing. Its pixels
//! are checked for that, and it is made to paint again without waiting for a
//! click that would land on something the user cannot see.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager};

use crate::{main_window, window_picture};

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
/// Unanswered pings after the renderer was restarted. The user has already
/// been looking at a dead page for a while, and a page answers long before it
/// has finished loading.
const RESTARTED_PINGS: u32 = 6;
/// Answers in a row before a replaced window counts as a lasting success.
const STEADY_PINGS: u32 = 12;
/// Beats to wait before each attempt to replace the window. Attempts that
/// follow each other closely back off, because the usual reason is a machine
/// without memory to spare, but they never stop: giving up means a black window.
const REPLACE_PAUSES: [u32; 6] = [0, 2, 5, 15, 30, 60];
/// Beats a replacement or a silent UI thread may take before the browser it is
/// waiting on is ended. Counted in beats, not elapsed time, so that waking the
/// computer from sleep does not look like a stall.
const STUCK_BEATS: u32 = 45;
/// Beats a new window may take to show a browser process at all.
#[cfg_attr(not(windows), allow(dead_code))]
const START_BEATS: u32 = 15;
/// How long a frame may stay unpainted after the GPU process was lost.
const FRAME_LOST_MS: u64 = 30_000;
/// Beats after the GPU process was lost during which the picture is checked on
/// every beat instead of with every ping.
const WATCHFUL_BEATS: u32 = 60;
/// Blank pictures in a row, each followed by an attempt to paint again, before
/// the window is replaced.
const BLANK_PICTURES: u32 = 10;
/// Reading the picture takes milliseconds. The watch does not wait longer.
const PICTURE_TIMEOUT: Duration = Duration::from_millis(500);
/// At most one record per shortage of memory, which makes many calls wait.
const MEMORY_RECORD_EVERY: Duration = Duration::from_secs(60);

/// Self-contained, so it works in whatever document is current without
/// anything installed by the app. Runs as an ordinary task on the page's main
/// thread and answers through the same IPC every other call uses.
///
/// `frameMs` is how long the page has been waiting to paint. It is only
/// reported while the user is looking, since hidden pages do not paint.
///
/// `drawn` is whether the page has an interface that should be on screen, so
/// that a page still loading is not taken for a window that went black.
const PING: &str = "(function(){try{var w=window,t=w.__TAURI_INTERNALS__;if(!t||!t.invoke)return;var n=performance.now(),a=w.__duckweedFrameAsked||0,s=document.visibilityState==='visible'&&document.hasFocus();if(!a){w.__duckweedFrameAsked=n;requestAnimationFrame(function(){w.__duckweedFrameAsked=0})}t.invoke('renderer_pulse',{heapMb:Math.round(((performance.memory||{}).usedJSHeapSize||0)/1048576),frameMs:s?Math.round(a?n-a:0):null,drawn:document.visibilityState==='visible'&&!!document.querySelector('#root button')}).catch(function(){})}catch(e){}})()";

/// What to do about a page, decided from its answers alone.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Step {
    Wait,
    Redraw,
    RestartRenderer,
    ReplaceWindow,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Page {
    /// The first page of the app, which has not answered yet.
    Loading,
    Live,
    /// Its renderer was restarted and the new page has not answered yet.
    Restarted,
    /// The window was replaced and the new page has not answered yet.
    Replaced,
}

struct Watch {
    page: Page,
    /// Unanswered pings in a row.
    silent: u32,
    /// Answered pings in a row.
    steady: u32,
    /// Replacements since the page last stayed up.
    attempts: u32,
    /// Beats left before the next replacement, when one is due.
    due: Option<u32>,
    /// The GPU process was lost and no frame has been painted since.
    gpu_lost: bool,
    painted: u32,
    unpainted: u32,
    /// Beats left in which the picture is checked every time.
    watchful: u32,
    /// Blank pictures in a row.
    blank: u32,
    /// The window was already replaced for being blank and still is. Another
    /// new window would not help, but painting again still might.
    blank_replaced: bool,
}

impl Watch {
    fn new() -> Self {
        Self {
            page: Page::Loading,
            silent: 0,
            steady: 0,
            attempts: 0,
            due: None,
            gpu_lost: false,
            painted: 0,
            unpainted: 0,
            watchful: 0,
            blank: 0,
            blank_replaced: false,
        }
    }

    fn answered(&mut self, frame_ms: Option<u64>) -> Step {
        self.page = Page::Live;
        self.silent = 0;
        self.steady += 1;
        if self.steady >= STEADY_PINGS {
            self.attempts = 0;
        }
        let Some(frame_ms) = frame_ms.filter(|_| self.gpu_lost) else {
            return Step::Wait;
        };
        // Twice in a row either way: the first answer may still describe a
        // frame from before the loss, or a window that was only just focused.
        if frame_ms >= FRAME_LOST_MS {
            self.painted = 0;
            self.unpainted += 1;
        } else if frame_ms == 0 {
            self.unpainted = 0;
            self.painted += 1;
        }
        if self.painted >= 2 {
            self.gpu_lost = false;
        }
        if self.unpainted >= 2 { Step::ReplaceWindow } else { Step::Wait }
    }

    fn silence(&mut self) -> Step {
        self.steady = 0;
        self.silent += 1;
        let (patience, step) = match self.page {
            Page::Loading => (LOADING_PINGS, Step::ReplaceWindow),
            Page::Live => (SILENT_PINGS, Step::RestartRenderer),
            Page::Restarted => (RESTARTED_PINGS, Step::ReplaceWindow),
            // A machine that needs several attempts may just be slow.
            Page::Replaced => (
                (SILENT_PINGS << self.attempts.saturating_sub(1).min(3)).min(LOADING_PINGS),
                Step::ReplaceWindow,
            ),
        };
        if self.silent < patience { Step::Wait } else { step }
    }

    fn restarted(&mut self) {
        self.page = Page::Restarted;
        self.silent = 0;
        self.steady = 0;
    }

    fn gpu_exited(&mut self) {
        self.gpu_lost = true;
        self.painted = 0;
        self.unpainted = 0;
        self.watchful = WATCHFUL_BEATS;
    }

    /// One beat passed. Whether to look at the picture now. Only a page that
    /// answers is expected to have one, silence is dealt with on its own.
    fn picture_due(&mut self, with_ping: bool) -> bool {
        let watchful = self.watchful > 0 || self.blank > 0;
        self.watchful = self.watchful.saturating_sub(1);
        self.page == Page::Live && self.silent == 0 && (watchful || with_ping)
    }

    fn pictured(&mut self, blank: bool) -> Step {
        if !blank {
            self.blank = 0;
            self.blank_replaced = false;
            return Step::Wait;
        }
        self.blank += 1;
        if self.blank > BLANK_PICTURES && !self.blank_replaced {
            self.blank_replaced = true;
            Step::ReplaceWindow
        } else if self.blank <= BLANK_PICTURES || self.blank % WATCHFUL_BEATS == 0 {
            Step::Redraw
        } else {
            Step::Wait
        }
    }

    /// Ask for a replacement once the pause after earlier attempts is over.
    fn schedule_replacement(&mut self) {
        if self.due.is_none() {
            let pause = (self.attempts as usize).min(REPLACE_PAUSES.len() - 1);
            self.due = Some(REPLACE_PAUSES[pause]);
        }
    }

    /// One beat passed. Whether to replace the window now.
    fn replacement_due(&mut self) -> bool {
        match self.due {
            Some(0) => {
                self.due = None;
                self.attempts += 1;
                true
            }
            Some(beats) => {
                self.due = Some(beats - 1);
                false
            }
            None => false,
        }
    }

    fn replaced(&mut self) {
        self.page = Page::Replaced;
        self.silent = 0;
        self.steady = 0;
        self.gpu_lost = false;
        self.blank = 0;
    }
}

/// The command currently executing on the UI thread, and since when.
static COMMAND: Mutex<Option<(String, Instant)>> = Mutex::new(None);
/// Answers received from the page since the app started.
static PULSES: AtomicU64 = AtomicU64::new(0);
static HEAP_MB: AtomicU64 = AtomicU64::new(0);
/// How long the page has been waiting to paint, `NOT_LOOKING` when unknown.
static FRAME_MS: AtomicU64 = AtomicU64::new(NOT_LOOKING);
const NOT_LOOKING: u64 = u64::MAX;
/// The page last reported an interface that should be on screen.
static DRAWN: AtomicBool = AtomicBool::new(false);
/// A picture is being read. One that never returns must not be joined by more.
static READING: AtomicBool = AtomicBool::new(false);
/// Set when the renderer process is known to have ended, so the next page
/// gets the time a fresh one needs before its silence means anything.
static RESTARTED: AtomicBool = AtomicBool::new(false);
static GPU_EXITED: AtomicBool = AtomicBool::new(false);
/// One more than the window generation whose browser process ended, so that a
/// late report about a window already replaced is recognized and ignored.
static BROWSER_EXITED: AtomicU32 = AtomicU32::new(0);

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
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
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
pub fn pulse(heap_mb: Option<u64>, frame_ms: Option<u64>, drawn: bool) {
    HEAP_MB.store(heap_mb.unwrap_or(0), Ordering::Relaxed);
    FRAME_MS.store(frame_ms.unwrap_or(NOT_LOOKING), Ordering::Relaxed);
    DRAWN.store(drawn, Ordering::Relaxed);
    PULSES.fetch_add(1, Ordering::Release);
}

/// The renderer process ended and a new page is on its way.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn renderer_restarted() {
    DRAWN.store(false, Ordering::Relaxed);
    RESTARTED.store(true, Ordering::Release);
}

/// The browser process behind the current window ended. Its WebView is beyond
/// repair and the window has to be replaced.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn browser_exited() {
    BROWSER_EXITED.store(main_window::generation() + 1, Ordering::Release);
}

/// The GPU process ended. WebView2 starts another one by itself, but the page
/// does not always paint again.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn gpu_exited() {
    GPU_EXITED.store(true, Ordering::Release);
}

fn record(
    app: &AppHandle,
    log: &Option<PathBuf>,
    event: &'static str,
    stalled: Duration,
    recovery_action: Option<&'static str>,
    error: Option<String>,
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
        error,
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

/// Whether the window is blank on screen, or nothing when that is unknown. Read
/// on a thread of its own, because it needs the UI thread, which may stall.
fn blank_picture(app: &AppHandle) -> Option<bool> {
    if !DRAWN.load(Ordering::Relaxed) || READING.swap(true, Ordering::AcqRel) {
        return None;
    }
    let app = app.clone();
    let (answer, wait) = std::sync::mpsc::channel();
    let reader = std::thread::Builder::new().name("window-picture".into()).spawn(move || {
        let blank = main_window::get(&app).and_then(|window| window_picture::is_blank(&window));
        READING.store(false, Ordering::Release);
        let _ = answer.send(blank);
    });
    if reader.is_err() {
        READING.store(false, Ordering::Release);
        return None;
    }
    wait.recv_timeout(PICTURE_TIMEOUT).ok().flatten()
}

/// End the page's renderer process. WebView2 reports that as a renderer exit,
/// and the existing handler frees the agents' channels and reloads. A reload
/// alone cannot help: it needs the very thread that stopped answering.
fn restart_renderer(app: &AppHandle) {
    let Some(window) = main_window::get(app) else { return };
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

/// Replace the window on a thread of its own. It waits on the UI thread and on
/// a browser that may never answer, and the watch has to stay free to end it.
fn replace_window(app: &AppHandle) -> std::io::Result<JoinHandle<Result<(), String>>> {
    let app = app.clone();
    std::thread::Builder::new().name("window-replacement".into()).spawn(move || {
        #[cfg(windows)]
        {
            // Output sent to a page that is gone is kept in memory forever.
            if let Some(manager) = app.try_state::<crate::AgentProcManager>() {
                manager.recover_renderer();
            }
            main_window::end_browser();
            main_window::replace(&app)
        }
        #[cfg(not(windows))]
        {
            main_window::get(&app)
                .ok_or("main window missing")?
                .reload()
                .map_err(|error| error.to_string())
        }
    })
}

/// End a browser process that something is waiting on forever.
fn end_browser() {
    #[cfg(windows)]
    main_window::end_browser();
}

/// A replacement in progress.
#[cfg_attr(not(windows), allow(dead_code))]
struct Replacement {
    job: JoinHandle<Result<(), String>>,
    since: Instant,
    beats: u32,
    /// The new browser process has been seen, and for how many beats it has
    /// been gone since.
    started: bool,
    gone: u32,
}

#[cfg_attr(not(windows), allow(dead_code))]
impl Replacement {
    fn new(job: JoinHandle<Result<(), String>>) -> Self {
        Self { job, since: Instant::now(), beats: 0, started: false, gone: 0 }
    }

    /// One beat passed. `browser` is whether the window being created has a
    /// browser process, or nothing before its creation began. Returns whether
    /// the attempt has to be abandoned.
    fn is_lost(&mut self, browser: Option<bool>) -> bool {
        self.beats += 1;
        match browser {
            Some(true) => {
                self.started = true;
                self.gone = 0;
            }
            Some(false) => self.gone += 1,
            None => {}
        }
        // Not on the first miss, since the list of processes is only a sample.
        // One never seen may still be starting, or ended between two samples.
        let patience = if self.started { 2 } else { START_BEATS };
        self.gone >= patience || self.beats >= STUCK_BEATS
    }

    fn check(&mut self) -> bool {
        #[cfg(windows)]
        if self.is_lost(main_window::is_creating().then(main_window::has_browser)) {
            // Also frees a UI thread that is still waiting on the old browser.
            main_window::end_browser();
            main_window::cancel_creation();
            return true;
        }
        false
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
            let mut unanswered = 0u32;
            let mut rejected = 0u32;
            let mut beats = 0u32;
            let mut pulses = PULSES.load(Ordering::Acquire);
            let mut watch = Watch::new();
            let mut replacing: Option<Replacement> = None;
            let mut blank_since: Option<Instant> = None;
            let mut memory_recorded: Option<Instant> = None;
            loop {
                std::thread::sleep(BEAT);
                if memory_recorded.is_none_or(|at| at.elapsed() >= MEMORY_RECORD_EVERY) {
                    if let Some(waited) = crate::memory::take_wait() {
                        memory_recorded = Some(Instant::now());
                        record(&app, &log, "memory_refused", waited, Some("waited"), None);
                    }
                }
                if let Some(replacement) = replacing.as_mut().filter(|it| !it.job.is_finished()) {
                    if replacement.check() {
                        record(&app, &log, "window_replacement_stuck", replacement.since.elapsed(), Some("cancel"), None);
                    }
                    continue;
                }
                if let Some(Replacement { job, since, .. }) = replacing.take() {
                    let result = job.join().unwrap_or_else(|_| Err("the replacement panicked".into()));
                    match result {
                        Ok(()) => {
                            record(&app, &log, "window_replaced", since.elapsed(), Some("replace_window"), None);
                            pulses = PULSES.load(Ordering::Acquire);
                            watch.replaced();
                        }
                        Err(error) => {
                            record(&app, &log, "window_replacement_failed", since.elapsed(), Some("retry"), Some(error));
                            watch.schedule_replacement();
                        }
                    }
                }

                let Some(window) = main_window::get(&app) else { break };
                if !answered.load(Ordering::Acquire) {
                    unanswered += 1;
                    if !reported && asked.elapsed() >= STALLED_AFTER {
                        reported = true;
                        record(&app, &log, "ui_thread_stalled", asked.elapsed(), None, None);
                    }
                    // With no command of ours running, the thread is most
                    // likely inside a call to a browser that stopped working.
                    if unanswered % STUCK_BEATS == 0
                        && recovers()
                        && COMMAND.lock().unwrap_or_else(|error| error.into_inner()).is_none()
                    {
                        record(&app, &log, "ui_thread_stuck", asked.elapsed(), Some("end_browser"), None);
                        end_browser();
                    }
                    // Pings travel through the stalled thread. The page's
                    // silence says nothing about the page meanwhile.
                    continue;
                }
                unanswered = 0;
                if reported {
                    reported = false;
                    record(&app, &log, "ui_thread_resumed", asked.elapsed(), None, None);
                }

                if BROWSER_EXITED.swap(0, Ordering::AcqRel) == main_window::generation() + 1 {
                    watch.schedule_replacement();
                }
                if watch.replacement_due() {
                    match replace_window(&app) {
                        Ok(job) => replacing = Some(Replacement::new(job)),
                        Err(error) => {
                            record(&app, &log, "window_replacement_failed", Duration::ZERO, Some("retry"), Some(error.to_string()));
                            watch.schedule_replacement();
                        }
                    }
                }
                if replacing.is_some() || watch.due.is_some() {
                    continue;
                }

                beats += 1;
                if GPU_EXITED.swap(false, Ordering::AcqRel) {
                    watch.gpu_exited();
                }
                if watch.picture_due(beats % PING_EVERY == 0) {
                    if let Some(blank) = blank_picture(&app) {
                        let recover = recovers();
                        let step = watch.pictured(blank);
                        if !blank {
                            if let Some(since) = blank_since.take() {
                                record(&app, &log, "window_painted", since.elapsed(), None, None);
                            }
                        } else if blank_since.is_none() {
                            blank_since = Some(Instant::now());
                            let action = if recover { "redraw" } else { "record_only" };
                            record(&app, &log, "window_blank", Duration::ZERO, Some(action), None);
                        }
                        match step {
                            _ if !recover => {}
                            Step::Redraw => window_picture::redraw(&window),
                            Step::ReplaceWindow => {
                                let since = blank_since.map_or(Duration::ZERO, |since| since.elapsed());
                                record(&app, &log, "window_blank", since, Some("replace_window"), None);
                                watch.schedule_replacement();
                                continue;
                            }
                            _ => {}
                        }
                    }
                }
                if beats % PING_EVERY == 0 {
                    if RESTARTED.swap(false, Ordering::AcqRel) {
                        watch.restarted();
                    }
                    let now = PULSES.load(Ordering::Acquire);
                    let (event, step) = if now != pulses {
                        pulses = now;
                        let frame = FRAME_MS.load(Ordering::Relaxed);
                        ("frames_stalled", watch.answered((frame != NOT_LOOKING).then_some(frame)))
                    } else {
                        ("renderer_stalled", watch.silence())
                    };
                    if step != Step::Wait {
                        let recover = recovers();
                        let action = match step {
                            _ if !recover => "record_only",
                            Step::RestartRenderer => "restart_renderer",
                            _ => "replace_window",
                        };
                        record(&app, &log, event, BEAT * PING_EVERY * watch.silent, Some(action), None);
                        match step {
                            _ if !recover => watch.restarted(),
                            Step::RestartRenderer => {
                                watch.restarted();
                                restart_renderer(&app);
                            }
                            _ => {
                                watch.schedule_replacement();
                                continue;
                            }
                        }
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
                        record(&app, &log, "ui_queue_rejected", BEAT * rejected, None, None);
                    }
                } else {
                    rejected = 0;
                }
            }
        })
        .map(|_| ())
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn silent(watch: &mut Watch, pings: u32) -> Step {
        (0..pings).map(|_| watch.silence()).last().unwrap()
    }

    /// 2026-12-21: the browser kept running after a graphics driver error but
    /// never loaded the page into the renderers it was given, for seven hours.
    #[test]
    fn a_page_that_a_new_renderer_does_not_bring_back_gets_a_new_window() {
        let mut watch = Watch::new();
        assert_eq!(watch.answered(None), Step::Wait);
        assert_eq!(silent(&mut watch, SILENT_PINGS - 1), Step::Wait);
        assert_eq!(watch.silence(), Step::RestartRenderer);
        watch.restarted();
        assert_eq!(silent(&mut watch, RESTARTED_PINGS - 1), Step::Wait);
        assert_eq!(watch.silence(), Step::ReplaceWindow);
    }

    #[test]
    fn a_new_window_that_stays_silent_is_replaced_again_with_more_patience() {
        let mut watch = Watch::new();
        let mut patience = Vec::new();
        for _ in 0..5 {
            watch.schedule_replacement();
            while !watch.replacement_due() {}
            watch.replaced();
            let mut pings = 1;
            while watch.silence() == Step::Wait { pings += 1; }
            patience.push(pings);
        }
        assert_eq!(patience, [12, 24, 48, 60, 60]);
    }

    #[test]
    fn replacements_back_off_but_never_stop_until_the_page_stays_up() {
        let mut watch = Watch::new();
        let pause = |watch: &mut Watch| {
            watch.schedule_replacement();
            // A second report about the same failure must not restart the wait.
            watch.schedule_replacement();
            (0..).find(|_| watch.replacement_due()).unwrap()
        };
        let pauses: Vec<_> = (0..8).map(|_| pause(&mut watch)).collect();
        assert_eq!(pauses, [0, 2, 5, 15, 30, 60, 60, 60]);
        assert!(!watch.replacement_due());
        watch.replaced();
        for _ in 0..STEADY_PINGS - 1 { watch.answered(None); }
        assert_eq!(pause(&mut watch), 60);
        for _ in 0..STEADY_PINGS { watch.answered(None); }
        assert_eq!(pause(&mut watch), 0);
    }

    #[test]
    fn a_window_whose_browser_dies_while_it_is_created_is_abandoned_quickly() {
        let new = || Replacement::new(std::thread::spawn(|| Ok(())));
        let mut dies = new();
        // Waiting for the UI thread says nothing about the browser.
        for _ in 0..20 { assert!(!dies.is_lost(None)); }
        for _ in 0..5 { assert!(!dies.is_lost(Some(false))); }
        assert!(!dies.is_lost(Some(true)));
        assert!(!dies.is_lost(Some(false)));
        assert!(dies.is_lost(Some(false)));

        let mut never_seen = new();
        for _ in 0..START_BEATS - 1 { assert!(!never_seen.is_lost(Some(false))); }
        assert!(never_seen.is_lost(Some(false)));

        let mut hangs = new();
        for _ in 0..STUCK_BEATS - 1 { assert!(!hangs.is_lost(Some(true))); }
        assert!(hangs.is_lost(Some(true)));
    }

    /// 2026-12-23: after a graphics driver reset the page went on behind a black
    /// window that only a click painted again.
    #[test]
    fn a_blank_window_is_painted_again_and_replaced_once_if_that_fails() {
        let mut watch = Watch::new();
        assert!(!watch.picture_due(true), "a page that is still loading has no picture");
        watch.answered(None);
        assert!(watch.picture_due(true));
        assert!(!watch.picture_due(false));
        watch.gpu_exited();
        for _ in 0..WATCHFUL_BEATS { assert!(watch.picture_due(false)); }
        assert!(!watch.picture_due(false));

        for _ in 0..BLANK_PICTURES { assert_eq!(watch.pictured(true), Step::Redraw); }
        assert!(watch.picture_due(false), "a blank window is checked on every beat");
        assert_eq!(watch.pictured(true), Step::ReplaceWindow);
        watch.replaced();
        assert!(!watch.picture_due(true));
        watch.answered(None);
        let steps: Vec<_> = (0..300).map(|_| watch.pictured(true)).collect();
        assert!(!steps.contains(&Step::ReplaceWindow));
        assert_eq!(steps[BLANK_PICTURES as usize..].iter().filter(|step| **step == Step::Redraw).count(), 5);

        // Once it has shown something, the next time counts from the start.
        assert_eq!(watch.pictured(false), Step::Wait);
        for _ in 0..BLANK_PICTURES { assert_eq!(watch.pictured(true), Step::Redraw); }
        assert_eq!(watch.pictured(true), Step::ReplaceWindow);
    }

    #[test]
    fn a_page_that_stops_answering_is_not_judged_by_its_picture() {
        let mut watch = Watch::new();
        watch.answered(None);
        watch.gpu_exited();
        watch.silence();
        assert!(!watch.picture_due(true));
    }

    #[test]
    fn missing_frames_only_matter_after_the_gpu_process_was_lost() {
        let mut watch = Watch::new();
        for _ in 0..5 { assert_eq!(watch.answered(Some(FRAME_LOST_MS * 2)), Step::Wait); }

        watch.gpu_exited();
        assert_eq!(watch.answered(Some(5_000)), Step::Wait);
        // Nobody is looking, so the page is not expected to paint.
        assert_eq!(watch.answered(None), Step::Wait);
        assert_eq!(watch.answered(Some(FRAME_LOST_MS)), Step::Wait);
        assert_eq!(watch.answered(Some(FRAME_LOST_MS + 5_000)), Step::ReplaceWindow);

        watch.gpu_exited();
        watch.answered(Some(0));
        watch.answered(Some(0));
        for _ in 0..5 { assert_eq!(watch.answered(Some(FRAME_LOST_MS)), Step::Wait); }
    }
}
