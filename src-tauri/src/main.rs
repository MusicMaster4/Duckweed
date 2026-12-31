// Hide the console window on Windows release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod agent_activity;
mod agent_documents;
mod agent_proc;
mod agent_sessions;
mod antigravity_subagents;
mod automatic_approval;
mod claude_subagents;
mod codex_audio;
mod codex_catalog;
mod codex_desktop;
mod codex_transport;
mod discord_presence;
mod fs;
mod git;
mod launch;
mod main_window;
mod memory;
mod mobile_push;
mod openrouter;
mod ports;
mod power;
mod process_tree;
mod project;
mod project_catalog;
mod project_describe;
mod project_embeddings;
mod pty;
mod recovery_store;
mod shell_integration;
mod shells;
mod sound;
mod terminal_shell_integration;
mod ui_watch;
mod watch;
mod window_picture;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

#[cfg(not(debug_assertions))]
use tauri::Emitter;
use tauri::{ipc::Channel, AppHandle, Manager, State};

use agent_activity::AgentActivityManager;
use agent_proc::{
    AgentAvailability, AgentFrame, AgentProcManager, AgentSpawnOptions, AgentStarted,
};
use agent_sessions::{AgentSessionSummary, AgentTranscriptItem};
use discord_presence::DiscordPresence;
use fs::{DirEntry, FileContent, SearchGeneration, SearchProject, SearchResponse, WorkspacePath};
use git::{Branches, Diff, DiffStats, FileDiff};
use launch::{LaunchIntent, PendingLaunch};
use ports::{ForwardInfo, PortManager, PortSnapshot, ProcessSnapshot};
use project::ProjectInfo;
use pty::{PtyManager, SpawnResult};
use shells::ShellInfo;
use sound::SoundPlayer;
use watch::ProjectWatchManager;

#[global_allocator]
static ALLOCATOR: memory::PatientAllocator = memory::PatientAllocator;

#[derive(Default)]
struct DurableSettings(Mutex<()>);

/// The workspace this process owns, and the lock that keeps it owned.
#[derive(Default)]
struct WorkspaceSlot(std::sync::OnceLock<ClaimedSlot>);

#[derive(Default)]
struct ClaimedSlot {
    slot: u32,
    lock: Option<std::fs::File>,
    /// The last process on this workspace ended without saying goodbye: a
    /// crash, a power cut, or the system ending it.
    ended_unexpectedly: bool,
}

/// Whether F11 was pressed from a maximized window. Exclusive fullscreen
/// on a frameless HWND has to drop maximize first or the webview undersizes,
/// so we put maximize back ourselves on the way out.
#[derive(Default)]
struct FullscreenRestore(Mutex<bool>);

const COMMAND_HISTORY_KEY: &str = "duckweed:command-history:v1";
const CRASH_RECOVERY_LOG_MAX_BYTES: u64 = 512 * 1024;

#[cfg(any(windows, test))]
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct CrashRecoveryRecord {
    timestamp: String,
    app_version: String,
    process_failed_kind: String,
    process_failed_kind_code: i32,
    reason: Option<String>,
    reason_code: Option<i32>,
    exit_code: Option<i32>,
    exit_code_hex: Option<String>,
    process_description: Option<String>,
    active_agent_sessions: usize,
    protocol_frames_forwarded: u64,
    protocol_bytes_forwarded: u64,
    /// Operating-system headroom when the failure happened. A nearly empty
    /// commit budget means the whole machine ran out of memory, not Duckweed.
    system_memory: Option<memory::SystemMemory>,
    recovery_action: String,
}

/// One JSON line per WebView failure, UI stall or agent transport incident.
fn append_crash_recovery_record(
    path: &Path,
    record: &impl serde::Serialize,
) -> Result<(), String> {
    use std::io::Write;

    static LOG_LOCK: Mutex<()> = Mutex::new(());
    let _guard = LOG_LOCK.lock().unwrap_or_else(|error| error.into_inner());
    let parent = path.parent().ok_or("crash log path has no parent")?;
    std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    let line = serde_json::to_string(record).map_err(|error| error.to_string())?;

    if std::fs::metadata(path)
        .is_ok_and(|metadata| metadata.len() + line.len() as u64 + 1 > CRASH_RECOVERY_LOG_MAX_BYTES)
    {
        let previous = path.with_file_name("crash-recovery.previous.log");
        if previous.exists() {
            let _ = std::fs::remove_file(&previous);
        }
        if std::fs::rename(path, &previous).is_err() {
            // Logging must never prevent recovery. If rotation is blocked by
            // an external reader, truncate this one file and continue.
            let _ = std::fs::OpenOptions::new()
                .write(true)
                .truncate(true)
                .open(path);
        }
    }

    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|error| error.to_string())?;
    writeln!(file, "{line}").map_err(|error| error.to_string())?;
    file.flush().map_err(|error| error.to_string())
}

#[cfg(windows)]
fn webview_failed_kind_name(code: i32) -> &'static str {
    match code {
        0 => "browser_process_exited",
        1 => "render_process_exited",
        2 => "render_process_unresponsive",
        3 => "frame_render_process_exited",
        4 => "utility_process_exited",
        5 => "sandbox_helper_process_exited",
        6 => "gpu_process_exited",
        7 => "ppapi_plugin_process_exited",
        8 => "ppapi_broker_process_exited",
        9 => "unknown_process_exited",
        _ => "unknown",
    }
}

#[cfg(windows)]
fn webview_failed_reason_name(code: i32) -> &'static str {
    match code {
        0 => "unexpected",
        1 => "unresponsive",
        2 => "terminated",
        3 => "crashed",
        4 => "launch_failed",
        5 => "out_of_memory",
        6 => "profile_deleted",
        _ => "unknown",
    }
}

const DURABLE_SETTING_KEYS: [&str; 15] = [
    "duckweed:state:v1",
    "duckweed:workspace-recovery:v1",
    "duckweed:inbox:v1",
    "duckweed:statistics:v1",
    // Ghost-text unlearning table — must match frontend DURABLE_KEYS or restore
    // aborts when seeding WebView feedback into app-data and never reaches history.
    "duckweed:suggest-feedback:v1",
    "duckweed:checklist:v1",
    "duckweed:agent-preferences:v1",
    "duckweed:prompt-templates:v1",
    "duckweed:wellbeing:v1",
    // 70% pool cooldown history (greetings, ASCII, preparing, pulse patterns).
    "duckweed:cooldown-pools:v1",
    "duckweed:project-settings:v1",
    "duckweed:project-providers:v1",
    "duckweed:thread-titles:v1",
    "duckweed:onboarding:v1",
    COMMAND_HISTORY_KEY,
];

/// Keep the stored list bounded; oldest entries drop first.
const MAX_HISTORY_ENTRIES: usize = 500;

#[derive(serde::Serialize, serde::Deserialize, Clone)]
struct HistoryEntry {
    command: String,
    #[serde(default)]
    cwd: Option<String>,
    at: i64,
}

fn parse_history(raw: &str) -> Vec<HistoryEntry> {
    serde_json::from_str(raw).unwrap_or_default()
}

/// Union of the stored history and an incoming snapshot, oldest first.
///
/// Ghost-text history has several writers — a second window, or an installed
/// build and a dev build, which use different WebView origins and therefore
/// different localStorage. Replacing the file with whichever snapshot saved
/// last would drop the other writer's commands, so entries are merged instead;
/// the same command in the same directory collapses to its newest timestamp,
/// which keeps re-saving an unchanged list idempotent.
fn merge_history(stored: &str, incoming: &str) -> String {
    let mut merged: Vec<HistoryEntry> = Vec::new();
    let mut index: HashMap<(String, String), usize> = HashMap::new();

    for entry in parse_history(stored)
        .into_iter()
        .chain(parse_history(incoming))
    {
        if entry.command.trim().is_empty() {
            continue;
        }
        let key = (entry.command.clone(), entry.cwd.clone().unwrap_or_default());
        match index.get(&key) {
            Some(&at) if merged[at].at > entry.at => {}
            Some(&at) => merged[at] = entry,
            None => {
                index.insert(key, merged.len());
                merged.push(entry);
            }
        }
    }

    merged.sort_by_key(|entry| entry.at);
    if merged.len() > MAX_HISTORY_ENTRIES {
        merged.drain(..merged.len() - MAX_HISTORY_ENTRIES);
    }
    serde_json::to_string(&merged).unwrap_or_else(|_| incoming.to_string())
}

fn settings_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join("durable-settings.json"))
        .map_err(|error| error.to_string())
}

fn read_settings(path: &Path) -> HashMap<String, String> {
    let parse = |candidate: &Path| {
        std::fs::read_to_string(candidate)
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
    };
    parse(path)
        .or_else(|| parse(&path.with_extension("json.bak")))
        .unwrap_or_default()
}

const RECOVERY_KEY: &str = "duckweed:workspace-recovery:v1";
const STATE_KEY: &str = "duckweed:state:v1";

/// Keys that describe one window's threads rather than the user's preferences.
/// Each running process keeps its own copy, because every save writes the
/// whole snapshot: a second window (or a dev build next to the installed app)
/// sharing them would replace the other's threads and scheduled messages with
/// its own stale copy.
const WORKSPACE_KEYS: [&str; 5] = [
    STATE_KEY,
    RECOVERY_KEY,
    "duckweed:inbox:v1",
    "duckweed:statistics:v1",
    // Checklists are filed under tab ids and pruned to the open tabs.
    "duckweed:checklist:v1",
];

/// The first process takes slot 0, the workspace stored where it always was.
/// Others take the next free slot. The OS drops a lock when its process ends,
/// including after a crash, so a slot never stays claimed by a dead process.
///
/// The file also records the run. It holds text while its owner is running and
/// is emptied on a normal exit, so text found here was left by a process that
/// never got to exit.
fn claim_workspace_slot(dir: &Path) -> ClaimedSlot {
    if std::fs::create_dir_all(dir).is_err() {
        return ClaimedSlot::default();
    }
    for slot in 0..64u32 {
        let name = if slot == 0 { "workspace.lock".to_string() } else { format!("workspace-{slot}.lock") };
        let Ok(file) = std::fs::OpenOptions::new().create(true).truncate(false).write(true).open(dir.join(name)) else {
            break;
        };
        match file.try_lock() {
            Ok(()) => {
                let ended_unexpectedly = file.metadata().is_ok_and(|metadata| metadata.len() > 0);
                record_run(&file, true);
                return ClaimedSlot { slot, lock: Some(file), ended_unexpectedly };
            }
            Err(std::fs::TryLockError::WouldBlock) => continue,
            // Without working locks, keep the single shared workspace.
            Err(_) => break,
        }
    }
    ClaimedSlot::default()
}

/// Synced right away, because a power cut is one of the exits to notice.
fn record_run(mut file: &std::fs::File, running: bool) {
    use std::io::{Seek, Write};
    let written = file.set_len(0).and_then(|()| file.rewind()).and_then(|()| {
        if running { file.write_all(b"running") } else { Ok(()) }
    });
    if let Err(error) = written.and_then(|()| file.sync_all()) {
        eprintln!("duckweed: could not record the state of this run: {error}");
    }
}

/// Tell the next start that this process is ending on purpose.
fn expect_exit(app: &AppHandle, expected: bool) {
    let claimed = app.state::<WorkspaceSlot>();
    if let Some(file) = claimed.0.get().and_then(|claimed| claimed.lock.as_ref()) {
        record_run(file, !expected);
    }
}

fn workspace_slot(app: &AppHandle) -> u32 {
    app.state::<WorkspaceSlot>()
        .0
        .get_or_init(|| match app.path().app_data_dir() {
            Ok(dir) => claim_workspace_slot(&dir),
            Err(_) => ClaimedSlot::default(),
        })
        .slot
}

/// Where a secondary workspace keeps its own copy of the workspace keys.
fn slot_settings_path(settings: &Path, slot: u32) -> PathBuf {
    settings
        .with_file_name("workspaces")
        .join(slot.to_string())
        .join("durable-settings.json")
}

fn settings_path_for(settings: &Path, slot: u32, key: &str) -> PathBuf {
    if slot > 0 && WORKSPACE_KEYS.contains(&key) {
        slot_settings_path(settings, slot)
    } else {
        settings.to_path_buf()
    }
}

/// A new window starts with the user's preferences but none of the threads
/// that another window owns.
fn preferences_only(state: &str) -> Option<String> {
    let mut value: serde_json::Value = serde_json::from_str(state).ok()?;
    let object = value.as_object_mut()?;
    object.insert("tabs".into(), serde_json::Value::Array(Vec::new()));
    object.insert("activeTabIndex".into(), 0.into());
    serde_json::to_string(&value).ok()
}

/// Shared preferences plus the workspace keys owned by `slot`.
fn load_settings_for(settings: &Path, slot: u32) -> HashMap<String, String> {
    let mut loaded = load_settings_at(settings);
    if slot == 0 {
        return loaded;
    }
    let shared_state = loaded.get(STATE_KEY).cloned();
    loaded.retain(|key, _| !WORKSPACE_KEYS.contains(&key.as_str()));
    let own = load_settings_at(&slot_settings_path(settings, slot));
    for key in WORKSPACE_KEYS {
        if let Some(value) = own.get(key) {
            loaded.insert(key.into(), value.clone());
        }
    }
    if !loaded.contains_key(STATE_KEY) {
        if let Some(seed) = shared_state.as_deref().and_then(preferences_only) {
            loaded.insert(STATE_KEY.into(), seed);
        }
    }
    loaded
}

fn write_settings_map(path: &Path, settings: &HashMap<String, String>) -> Result<(), String> {
    let raw = serde_json::to_vec_pretty(settings).map_err(|error| error.to_string())?;
    write_settings_file(path, &raw)
}

/// Every durable setting, with the recovery snapshot read from its own store.
/// It holds whole transcripts and is checkpointed while agents stream. Kept
/// inside the shared settings file, every save of any small setting had to
/// parse, re-escape, back up and rewrite that snapshot too.
fn load_settings_at(path: &Path) -> HashMap<String, String> {
    let mut settings = read_settings(path);
    if let Some(recovery) = recovery_store::load(path) {
        settings.insert(RECOVERY_KEY.into(), recovery);
    }
    settings
}

/// Store one validated setting. Callers hold the settings lock.
fn save_setting_at(path: &Path, key: String, value: String, replace: bool) -> Result<(), String> {
    if key == RECOVERY_KEY {
        recovery_store::save_snapshot(path, &value)?;
        // One-time move out of the shared file written by earlier versions.
        let mut settings = read_settings(path);
        if settings.remove(RECOVERY_KEY).is_some() {
            write_settings_map(path, &settings)?;
        }
        return Ok(());
    }

    let mut settings = read_settings(path);
    if let Some(legacy) = settings.remove(RECOVERY_KEY) {
        if recovery_store::load(path).is_none() {
            recovery_store::save_snapshot(path, &legacy)?;
        }
    }
    // History accumulates across windows, builds and updates; everything else
    // is a single-writer snapshot that simply replaces the stored copy.
    let value = if key == COMMAND_HISTORY_KEY && !replace {
        merge_history(
            settings.get(&key).map(String::as_str).unwrap_or("[]"),
            &value,
        )
    } else {
        value
    };
    settings.insert(key, value);
    write_settings_map(path, &settings)
}

#[tauri::command]
async fn settings_load(app: AppHandle) -> Result<HashMap<String, String>, String> {
    blocking(move || {
        let state = app.state::<DurableSettings>();
        let _guard = state.0.lock().map_err(|error| error.to_string())?;
        Ok(load_settings_for(&settings_path(&app)?, workspace_slot(&app)))
    })
    .await
}

/// 0 for the main workspace. The WebView namespaces its own copies by this.
#[tauri::command]
async fn workspace_slot_get(app: AppHandle) -> Result<u32, String> {
    blocking(move || Ok(workspace_slot(&app))).await
}

/// Whether the previous run of this workspace was cut short. Answers yes once:
/// a page that reloads later belongs to this run, not to the one that died.
#[tauri::command]
async fn unexpected_exit_take(app: AppHandle) -> Result<bool, String> {
    static TAKEN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    blocking(move || {
        workspace_slot(&app);
        let unexpected = app.state::<WorkspaceSlot>().0.get().is_some_and(|claimed| claimed.ended_unexpectedly);
        Ok(unexpected && !TAKEN.swap(true, std::sync::atomic::Ordering::AcqRel))
    })
    .await
}

/// The updater ends the process without an exit event, so the page announces
/// it first, and takes it back when the update did not go through.
#[tauri::command]
async fn exit_expected(app: AppHandle, expected: bool) -> Result<(), String> {
    blocking(move || {
        expect_exit(&app, expected);
        Ok(())
    })
    .await
}

#[tauri::command]
async fn settings_save(
    app: AppHandle,
    key: String,
    value: String,
    replace: Option<bool>,
) -> Result<(), String> {
    // Recovery snapshots can contain many transcripts and images. Parsing,
    // locking, and atomic disk writes must not block the native UI thread.
    blocking(move || {
        if !DURABLE_SETTING_KEYS.contains(&key.as_str()) {
            return Err("unsupported settings key".into());
        }
        // Reject corrupt payloads before they can replace the last good copy.
        let cursors = if key == RECOVERY_KEY {
            recovery_cursors(&value)?
        } else {
            serde_json::from_str::<serde::de::IgnoredAny>(&value).map_err(|error| error.to_string())?;
            Vec::new()
        };

        let state = app.state::<DurableSettings>();
        let _guard = state.0.lock().map_err(|error| error.to_string())?;
        let path = settings_path_for(&settings_path(&app)?, workspace_slot(&app), &key);
        save_setting_at(&path, key, value, replace.unwrap_or(false))?;
        if let Some(manager) = app.try_state::<AgentProcManager>() {
            for (id, instance_id, sequence) in cursors { manager.checkpoint_saved(&id, &instance_id, sequence); }
        }
        Ok(())
    })
    .await
}

/// Store the panes of the recovery snapshot that changed since the last save.
///
/// `panes` lists every pane id in order. `changed` carries the JSON of the
/// ones that differ, so a checkpoint costs what changed rather than the size
/// of every transcript in the workspace.
#[tauri::command]
async fn recovery_save(
    app: AppHandle,
    saved_at: u64,
    panes: Vec<String>,
    changed: HashMap<String, String>,
) -> Result<(), String> {
    blocking(move || {
        let state = app.state::<DurableSettings>();
        let _guard = state.0.lock().map_err(|error| error.to_string())?;
        let path = settings_path_for(&settings_path(&app)?, workspace_slot(&app), RECOVERY_KEY);
        let cursors = recovery_store::save(&path, saved_at, &panes, &changed)?;
        if let Some(manager) = app.try_state::<AgentProcManager>() {
            for (id, instance_id, sequence) in cursors { manager.checkpoint_saved(&id, &instance_id, sequence); }
        }
        Ok(())
    })
    .await
}

/// Validate a recovery snapshot and read each live agent's frame cursor.
///
/// Snapshots hold whole transcripts and are saved continuously. Building a
/// generic JSON tree for one costs several times its size on every save, so
/// only the cursors are materialized and the rest is skipped while parsing.
fn recovery_cursors(raw: &str) -> Result<Vec<(String, String, u64)>, String> {
    use serde::de::IgnoredAny;
    use serde_json::Value;

    #[derive(serde::Deserialize)]
    struct Snapshot {
        #[serde(default)]
        panes: HashMap<String, Pane>,
    }
    // Unknown fields, which is where the transcripts are, are skipped unbuffered.
    #[derive(serde::Deserialize)]
    struct Pane {
        #[serde(default)]
        agent: Option<Agent>,
    }
    #[derive(serde::Deserialize)]
    struct Agent {
        #[serde(default)]
        runtime: Option<Runtime>,
    }
    #[derive(serde::Deserialize)]
    struct Runtime {
        // Scalars. A malformed cursor is ignored rather than failing the save.
        #[serde(default, rename = "instanceId")]
        instance_id: Value,
        #[serde(default)]
        sequence: Value,
    }

    let snapshot: Snapshot = match serde_json::from_str(raw) {
        Ok(snapshot) => snapshot,
        // Any other valid JSON is still saved, exactly as before.
        Err(_) => {
            serde_json::from_str::<IgnoredAny>(raw).map_err(|error| error.to_string())?;
            return Ok(Vec::new());
        }
    };
    Ok(snapshot.panes.into_iter().filter_map(|(id, pane)| {
        let runtime = pane.agent?.runtime?;
        Some((id, runtime.instance_id.as_str()?.to_owned(), runtime.sequence.as_u64()?))
    }).collect())
}

fn write_settings_file(path: &Path, raw: &[u8]) -> Result<(), String> {
    let parent = path.parent().ok_or("settings path has no parent")?;
    std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;

    let temporary = path.with_extension("json.tmp");
    let backup = path.with_extension("json.bak");
    {
        use std::io::Write;
        let mut file = std::fs::File::create(&temporary).map_err(|error| error.to_string())?;
        file.write_all(raw).map_err(|error| error.to_string())?;
        file.sync_all().map_err(|error| error.to_string())?;
    }
    if path.exists() {
        std::fs::copy(&path, &backup).map_err(|error| error.to_string())?;
    }
    // Rename replaces the previous file atomically, including on Windows.
    // Never unlink the live snapshot before its replacement is ready.
    std::fs::rename(&temporary, path).map_err(|error| error.to_string())
}

async fn blocking<T, F>(job: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    memory::blocking(job).await?
}

#[tauri::command]
async fn list_shells() -> Result<Vec<ShellInfo>, String> {
    blocking(|| Ok(shells::available_shells())).await
}

#[tauri::command]
fn home_dir() -> String {
    #[cfg(windows)]
    let home = std::env::var("USERPROFILE").unwrap_or_else(|_| "C:\\".into());
    #[cfg(not(windows))]
    let home = std::env::var("HOME").unwrap_or_else(|_| "/".into());
    home
}

/// Create `experiments` under `base` if needed and return its path.
fn ensure_experiments_dir(base: &Path) -> Result<PathBuf, String> {
    let dir = base.join("experiments");
    std::fs::create_dir_all(&dir)
        .map_err(|error| format!("Could not create {}: {error}", dir.display()))?;
    Ok(dir)
}

/// Duckweed's own scratch folder for quick terminals. It lives in the app data
/// directory, which stays writable even when the app is installed per machine.
#[tauri::command]
async fn experiments_dir(app: AppHandle) -> Result<String, String> {
    let base = app.path().app_data_dir().map_err(|error| error.to_string())?;
    blocking(move || ensure_experiments_dir(&base).map(|dir| dir.to_string_lossy().into_owned())).await
}

#[tauri::command]
async fn project_info(path: String) -> Result<ProjectInfo, String> {
    blocking(move || project::info(&path)).await
}

/// One level of a folder, for the tools panel's project explorer.
#[tauri::command]
async fn list_dir(path: String) -> Result<Vec<DirEntry>, String> {
    blocking(move || fs::list_dir(&path)).await
}

/// Read a file as text for the project explorer's popup editor.
#[tauri::command]
async fn read_file(path: String) -> Result<FileContent, String> {
    blocking(move || fs::read_file(&path)).await
}

/// Read a small local image dropped from the OS into the agent composer.
#[tauri::command]
async fn read_dropped_image(path: String) -> Result<Vec<u8>, String> {
    blocking(move || fs::read_dropped_image(&path)).await
}

/// Save the editor buffer, or initialize a missing file for the Context tool.
#[tauri::command]
async fn write_file(
    path: String,
    content: String,
    create_only: Option<bool>,
) -> Result<(), String> {
    blocking(move || {
        if create_only.unwrap_or(false) {
            fs::create_file_if_missing(&path, content)
        } else {
            fs::write_file(&path, content)
        }
    })
    .await
}

/// Read a file requested by an agent after resolving filesystem links and
/// proving the target remains inside the launched workspace.
#[tauri::command]
async fn read_workspace_file(workspace: String, path: String) -> Result<FileContent, String> {
    blocking(move || fs::read_workspace_file(&workspace, &path)).await
}

/// Write a file requested by an agent under the same canonical containment
/// check used for reads.
#[tauri::command]
async fn write_workspace_file(
    workspace: String,
    path: String,
    content: String,
) -> Result<(), String> {
    blocking(move || fs::write_workspace_file(&workspace, &path, content)).await
}

/// Local and remote branches of the repo `path` sits in.
#[tauri::command]
async fn git_branches(path: String) -> Result<Branches, String> {
    blocking(move || git::branches(&path)).await
}

#[tauri::command]
async fn git_create_worktree(path: String, name: String) -> Result<ProjectInfo, String> {
    blocking(move || git::create_worktree(&path, &name)).await
}

/// Every checkout of the repository, with what each one has uncommitted.
#[tauri::command]
async fn git_worktrees(path: String) -> Result<Vec<git::Worktree>, String> {
    blocking(move || git::worktrees(&path)).await
}

/// Delete a linked worktree. Its branch and commits are kept.
#[tauri::command]
async fn git_remove_worktree(path: String, target: String, force: bool) -> Result<(), String> {
    blocking(move || git::remove_worktree(&path, &target, force)).await
}

#[tauri::command]
async fn git_checkout(path: String, branch: String) -> Result<(), String> {
    blocking(move || git::checkout(&path, &branch)).await
}

/// Restore tracked files and permanently remove untracked files.
#[tauri::command]
async fn git_discard_all(path: String) -> Result<(), String> {
    blocking(move || git::discard_all(&path)).await
}

/// Counts for the status-bar chip: changed files, lines added, lines removed.
#[tauri::command]
async fn git_diff_stats(path: String) -> Result<DiffStats, String> {
    blocking(move || git::diff_stats(&path)).await
}

/// Every uncommitted change, hunk by hunk, for the changes panel.
#[tauri::command]
async fn git_diff(path: String) -> Result<Diff, String> {
    blocking(move || git::diff(&path)).await
}

/// One file with all of its unmodified lines, for expanding a collapsed run.
#[tauri::command]
async fn git_file_diff(path: String, file: String) -> Result<FileDiff, String> {
    blocking(move || git::file_diff(&path, &file)).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn pty_spawn(
    app: AppHandle,
    manager: State<'_, PtyManager>,
    on_data: Channel<tauri::ipc::Response>,
    id: String,
    cwd: Option<String>,
    shell: Option<String>,
    cols: u16,
    rows: u16,
    env: Option<HashMap<String, String>>,
) -> Result<SpawnResult, String> {
    let manager = manager.inner().clone();
    blocking(move || pty::spawn(&app, &manager, on_data, id, cwd, shell, cols, rows, env)).await
}

/// `data` is the raw keystroke text from xterm.js.
#[tauri::command]
fn pty_write(manager: State<'_, PtyManager>, id: String, data: String) -> Result<(), String> {
    manager.write(&id, data.as_bytes())
}

#[tauri::command]
fn pty_resize(
    manager: State<'_, PtyManager>,
    id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    manager.resize(&id, cols, rows)
}

#[tauri::command]
fn pty_kill(manager: State<'_, PtyManager>, id: String) -> Result<(), String> {
    manager.kill(&id)
}

/// Whether the shell for `id` currently has a child process running.
#[tauri::command]
fn pty_is_busy(manager: State<'_, PtyManager>, id: String) -> bool {
    manager.is_busy(&id)
}

/// Whether any of the listed sessions has a child process running.
#[tauri::command]
fn pty_any_busy(manager: State<'_, PtyManager>, ids: Vec<String>) -> bool {
    manager.any_busy(&ids)
}

/// TCP listeners opened by processes launched from a Duckweed pane or agent.
#[tauri::command]
async fn ports_list(
    ptys: State<'_, PtyManager>,
    agents: State<'_, AgentProcManager>,
    ports: State<'_, PortManager>,
) -> Result<PortSnapshot, String> {
    let ptys = ptys.inner().clone();
    let agents = agents.inner().clone();
    let ports = ports.inner().clone();
    blocking(move || Ok(ports::snapshot(&ptys, &agents, &ports))).await
}

/// Processes still running under Duckweed's threads, and their listeners.
#[tauri::command]
async fn processes_list(
    ptys: State<'_, PtyManager>,
    agents: State<'_, AgentProcManager>,
    ports: State<'_, PortManager>,
) -> Result<ProcessSnapshot, String> {
    let ptys = ptys.inner().clone();
    let agents = agents.inner().clone();
    let ports = ports.inner().clone();
    blocking(move || Ok(ports::processes(&ptys, &agents, &ports))).await
}

/// Stop one listed process tree, after rechecking its Duckweed ancestry.
#[tauri::command]
async fn process_stop(
    ptys: State<'_, PtyManager>,
    agents: State<'_, AgentProcManager>,
    ports: State<'_, PortManager>,
    pid: u32,
) -> Result<(), String> {
    let ptys = ptys.inner().clone();
    let agents = agents.inner().clone();
    let ports = ports.inner().clone();
    blocking(move || ports::stop_process(pid, &ptys, &agents, &ports)).await
}

/// Expose one owned local HTTP listener through a temporary public tunnel.
#[tauri::command]
async fn port_forward(
    app: AppHandle,
    ptys: State<'_, PtyManager>,
    agents: State<'_, AgentProcManager>,
    ports: State<'_, PortManager>,
    pid: u32,
    port: u16,
    owner_ids: Option<Vec<String>>,
) -> Result<ForwardInfo, String> {
    let ptys = ptys.inner().clone();
    let agents = agents.inner().clone();
    let ports = ports.inner().clone();
    let tools_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?
        .join("tools");
    blocking(move || {
        ports::forward(
            pid, port, &ptys, &agents, &ports, &tools_dir,
            owner_ids.unwrap_or_default(),
        )
    })
    .await
}

#[tauri::command]
fn port_forward_stop(ports: State<'_, PortManager>, id: String) -> Result<(), String> {
    ports.stop(&id)
}

#[tauri::command]
fn agent_watch(manager: State<'_, AgentActivityManager>, id: String, agent: String, cwd: String) {
    manager.watch(id, agent, cwd);
}

#[tauri::command]
fn agent_unwatch(manager: State<'_, AgentActivityManager>, id: String) {
    manager.unwatch(&id);
}

/// Past conversations `agent` recorded for `cwd`, so the custom UI can offer
/// to resume one. Reads the CLI's own session store — no agent is started.
#[tauri::command]
async fn agent_sessions_list(
    agent: String,
    cwd: String,
) -> Result<Vec<AgentSessionSummary>, String> {
    blocking(move || agent_sessions::list(&agent, &cwd)).await
}

#[tauri::command]
async fn agent_antigravity_activity(session_id: String) -> Result<Option<bool>, String> {
    blocking(move || {
        antigravity_subagents::activity(&session_id)
            .map_err(|error| format!("could not read Antigravity conversation status: {error}"))
    })
    .await
}

#[tauri::command]
async fn agent_antigravity_subagents(
    session_id: String,
    call_ids: Vec<String>,
) -> Result<Vec<antigravity_subagents::SubagentUpdate>, String> {
    blocking(move || {
        antigravity_subagents::subagents(&session_id, &call_ids)
            .map_err(|error| format!("could not read Antigravity subagent status: {error}"))
    })
    .await
}

/// Claude's durable record of its background agents, so a lost completion
/// frame cannot leave a finished agent marked as working.
#[tauri::command]
async fn agent_claude_subagents(
    cwd: String,
    session_id: String,
    agent_ids: Vec<String>,
    config_dir: Option<String>,
) -> Result<Vec<claude_subagents::ClaudeSubagentSnapshot>, String> {
    blocking(move || {
        claude_subagents::subagents(&cwd, &session_id, &agent_ids, config_dir.as_deref())
    })
    .await
}

/// Visible turns for agents whose resume protocol does not replay history.
#[tauri::command]
async fn agent_session_transcript(
    agent: String,
    cwd: String,
    session_id: String,
) -> Result<Vec<AgentTranscriptItem>, String> {
    blocking(move || agent_sessions::transcript(&agent, &cwd, &session_id)).await
}

/// Which headless agent CLIs this machine has, so the custom UI only takes
/// over commands it can actually drive.
#[tauri::command]
async fn agent_proc_probe(names: Vec<String>) -> Result<Vec<AgentAvailability>, String> {
    blocking(move || Ok(agent_proc::probe(names))).await
}

/// Refresh the catalog OpenCode uses to build its OpenRouter model picker.
#[tauri::command]
async fn opencode_models_refresh() -> Result<(), String> {
    blocking(agent_proc::refresh_opencode_models).await
}

#[tauri::command]
async fn codex_recover_audio(
    codex_home: Option<String>,
    path: std::path::PathBuf,
    thread_id: String,
    turn_id: String,
) -> Result<codex_audio::RecoveredThread, String> {
    blocking(move || {
        let home = codex_home.filter(|s| !s.is_empty()).map(std::path::PathBuf::from)
            .or_else(|| std::env::var_os("CODEX_HOME").map(std::path::PathBuf::from))
            .unwrap_or_else(|| std::path::PathBuf::from(home_dir()).join(".codex"));
        codex_audio::recover(&home, &path, &thread_id, &turn_id).map_err(|e| e.to_string())
    }).await
}

#[tauri::command]
async fn codex_persistent_catalog(app: AppHandle, codex_home: String) -> Result<Option<codex_catalog::PersistentCatalog>, String> {
    let cache = app.path().app_cache_dir().map_err(|error| error.to_string())?;
    blocking(move || Ok(codex_catalog::prepare(Path::new(&codex_home), &cache))).await
}

/// Browser and Computer Use connection settings for a new Codex provider thread.
/// `None` means the ChatGPT desktop app is not running or not signed in.
#[tauri::command]
async fn codex_desktop_bridge(codex_home: Option<String>) -> Result<Option<codex_desktop::DesktopBridge>, String> {
    blocking(move || Ok(codex_desktop::bridge(codex_home.as_deref()))).await
}

/// Operating-system memory headroom, or `None` where it is not measured.
#[tauri::command]
fn system_memory_status() -> Option<memory::SystemMemory> {
    memory::status()
}

/// Launch a coding agent in its line-delimited JSON mode.
#[tauri::command]
async fn agent_proc_start(
    manager: State<'_, AgentProcManager>,
    on_frame: Channel<AgentFrame>,
    id: String,
    options: AgentSpawnOptions,
) -> Result<AgentStarted, String> {
    let manager = manager.inner().clone();
    blocking(move || agent_proc::start(&manager, on_frame, id, options)).await
}

// Every agent command below runs off the UI thread. They all take locks that
// the stdout readers and stdin writers also hold, and a synchronous command
// waits on the thread that pumps the window: one stalled agent would freeze
// every pane, all frame delivery and the replies to every other command.

/// Rebind a surviving local agent after the WebView document was replaced.
#[tauri::command]
async fn agent_proc_attach(
    manager: State<'_, AgentProcManager>,
    id: String,
    instance_id: String,
    sequence: u64,
    on_frame: Channel<AgentFrame>,
) -> Result<bool, String> {
    let manager = manager.inner().clone();
    blocking(move || manager.attach(&id, &instance_id, sequence, on_frame)).await
}

/// Newest frame sequence produced for a live agent's renderer.
#[tauri::command]
async fn agent_proc_sequence(
    manager: State<'_, AgentProcManager>,
    id: String,
    instance_id: String,
) -> Result<Option<u64>, String> {
    let manager = manager.inner().clone();
    blocking(move || Ok(manager.sequence(&id, &instance_id))).await
}

/// Accept only transport metadata. Error strings and protocol payloads may
/// contain prompts, paths or credentials and must never enter the crash log.
#[derive(serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct AgentIncident {
    event: String,
    provider: String,
    session_id: Option<String>,
    sequence: u64,
    ticket: Option<u64>,
    elapsed_ms: Option<u64>,
    probe: Option<u32>,
}

#[tauri::command]
async fn agent_proc_incident(app: AppHandle, id: String, incident: AgentIncident) -> Result<(), String> {
    blocking(move || {
        let path = app.path().app_log_dir().map_err(|error| error.to_string())?.join("crash-recovery.log");
        let agents = app.state::<AgentProcManager>().diagnostics(Some(&id));
        let mut record = serde_json::to_value(incident).map_err(|error| error.to_string())?;
        record["timestamp"] = chrono::Utc::now().to_rfc3339().into();
        record["appVersion"] = app.package_info().version.to_string().into();
        record["termId"] = id.into();
        record["agents"] = agents;
        append_crash_recovery_record(&path, &record)
    }).await
}

/// Whether the agent process behind a pane is still running.
#[tauri::command]
async fn agent_proc_health(
    manager: State<'_, AgentProcManager>,
    id: String,
) -> Result<Option<agent_proc::AgentHealth>, String> {
    let manager = manager.inner().clone();
    blocking(move || Ok(manager.health(&id))).await
}

/// Terminal ids with a currently live native agent process.
#[tauri::command]
async fn agent_proc_live_ids(manager: State<'_, AgentProcManager>) -> Result<Vec<String>, String> {
    let manager = manager.inner().clone();
    blocking(move || Ok(manager.live_ids())).await
}

/// Global unattended permission policy, independent of window focus or visibility.
#[tauri::command]
async fn agent_automatic_approval(
    manager: State<'_, AgentProcManager>,
    setting: serde_json::Value,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    blocking(move || {
        manager.set_automatic_approval(&setting);
        Ok(())
    })
    .await
}

/// One protocol message to the agent's stdin.
#[tauri::command]
async fn agent_proc_send(
    manager: State<'_, AgentProcManager>,
    id: String,
    line: String,
    ticket: Option<u64>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    blocking(move || manager.send(&id, &line, ticket)).await
}

/// Signal end-of-input without killing the agent.
#[tauri::command]
async fn agent_proc_close_stdin(manager: State<'_, AgentProcManager>, id: String) -> Result<(), String> {
    let manager = manager.inner().clone();
    blocking(move || manager.close_stdin(&id)).await
}

#[tauri::command]
async fn agent_proc_set_runtime_roots(
    manager: State<'_, AgentProcManager>,
    id: String,
    pids: Vec<u32>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    blocking(move || {
        manager.set_runtime_roots(&id, pids);
        Ok(())
    })
    .await
}

#[tauri::command]
async fn agent_codex_auth_sync(manager: State<'_, AgentProcManager>, id: String, signed_in: bool) -> Result<String, String> {
    let manager = manager.inner().clone();
    blocking(move || manager.synchronize_codex_auth(&id, signed_in)).await
}

#[tauri::command]
async fn agent_codex_interrupt(manager: State<'_, AgentProcManager>, id: String) -> Result<(), String> {
    let manager = manager.inner().clone();
    blocking(move || manager.interrupt_codex(&id)).await
}

#[tauri::command]
async fn agent_proc_stop(
    manager: State<'_, AgentProcManager>,
    id: String,
    preserve_codex_work: Option<bool>,
) -> Result<(), String> {
    let manager = manager.inner().clone();
    blocking(move || manager.stop_detached(&id, preserve_codex_work.unwrap_or(false))).await
}

fn home_path() -> PathBuf {
    PathBuf::from(home_dir())
}

/// The page's answer to a ping from the interface watch. Reaching this at
/// all is the signal: the page ran a task and its IPC still works.
#[tauri::command]
async fn renderer_pulse(heap_mb: Option<u64>, frame_ms: Option<u64>, drawn: Option<bool>) -> Result<(), String> {
    ui_watch::pulse(heap_mb, frame_ms, drawn.unwrap_or(false));
    Ok(())
}

/// Reveal the initially hidden window only after React has painted its shell.
#[tauri::command]
fn frontend_ready(app: AppHandle) -> Result<(), String> {
    if let Some(window) = main_window::get(&app) {
        let _ = disable_browser_accelerator_keys(&window);
    }
    main_window::reveal(&app).map_err(|error| error.to_string())
}

/// Toggle OS fullscreen and stretch the webview to the monitor.
///
/// `set_fullscreen` on a frameless Windows window covers the taskbar but
/// leaves the WebView2 child at the work-area size, which is the black bar
/// under the status line. We unmaximize first (maximized → fullscreen is
/// even worse), then force the HWND and the webview onto the monitor.
/// DWM transitions stay off for the hop so Windows does not animate
/// restore → fullscreen → restore.
#[tauri::command]
fn toggle_window_fullscreen(
    app: AppHandle,
    restore: State<'_, FullscreenRestore>,
) -> Result<bool, String> {
    let window = main_window::get(&app)
        .ok_or_else(|| "main window missing".to_string())?;
    let next = !window.is_fullscreen().map_err(|error| error.to_string())?;
    // Stay off for the whole fullscreen stay. Re-enabling here would let
    // Windows animate the maximize we do on the way out.
    set_window_transitions(&window, false);
    if next {
        let maximized = window.is_maximized().unwrap_or(false);
        *restore.0.lock().unwrap_or_else(|error| error.into_inner()) = maximized;
        if maximized {
            window.unmaximize().map_err(|error| error.to_string())?;
        }
    }
    window
        .set_fullscreen(next)
        .map_err(|error| error.to_string())?;
    if !next {
        let maximized = std::mem::take(
            &mut *restore.0.lock().unwrap_or_else(|error| error.into_inner()),
        );
        if maximized {
            window.maximize().map_err(|error| error.to_string())?;
        }
        set_window_transitions(&window, true);
    }
    fit_webview_to_window(&window, next);
    window.is_fullscreen().map_err(|error| error.to_string())
}

/// Second pass after the HWND has actually grown into exclusive fullscreen.
#[tauri::command]
fn sync_webview_bounds(app: AppHandle) -> Result<(), String> {
    let Some(window) = main_window::get(&app) else {
        return Ok(());
    };
    let fullscreen = window.is_fullscreen().unwrap_or(false);
    fit_webview_to_window(&window, fullscreen);
    Ok(())
}

fn fit_webview_to_window(window: &tauri::WebviewWindow, fill_monitor: bool) {
    let size = if fill_monitor {
        window
            .current_monitor()
            .ok()
            .flatten()
            .map(|monitor| *monitor.size())
            .or_else(|| window.inner_size().ok())
    } else {
        window.inner_size().ok()
    };
    let Some(size) = size else { return };
    if fill_monitor {
        if let Some(monitor) = window.current_monitor().ok().flatten() {
            let _ = window.set_position(*monitor.position());
        }
        let _ = window.set_size(size);
    }
    set_webview_bounds(window, size.width, size.height);
}

fn set_window_transitions(window: &tauri::WebviewWindow, enabled: bool) {
    #[cfg(windows)]
    {
        use windows::Win32::Graphics::Dwm::{
            DwmSetWindowAttribute, DWMWA_TRANSITIONS_FORCEDISABLED,
        };

        let Ok(hwnd) = window.hwnd() else { return };
        let disable = i32::from(!enabled);
        unsafe {
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_TRANSITIONS_FORCEDISABLED,
                (&raw const disable).cast(),
                std::mem::size_of::<i32>() as u32,
            );
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (window, enabled);
    }
}

fn set_webview_bounds(window: &tauri::WebviewWindow, width: u32, height: u32) {
    #[cfg(windows)]
    {
        let _ = window.with_webview(move |webview| {
            use windows::Win32::Foundation::RECT;
            unsafe {
                let _ = webview.controller().SetBounds(RECT {
                    left: 0,
                    top: 0,
                    right: width as i32,
                    bottom: height as i32,
                });
            }
        });
    }
    #[cfg(not(windows))]
    {
        let _ = (window, width, height);
    }
}

/// Open an http(s) URL in the user's default browser.
///
/// Used for Ctrl/Cmd-click on terminal links. Only http and https are allowed —
/// anything else would let the terminal shell out to arbitrary schemes.
#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    open_external_url(&url)
}

/// Use a dedicated command so arbitrary terminal links remain HTTP-only.
#[tauri::command]
fn open_codex_desktop(thread_id: Option<String>, cwd: String, prompt: Option<String>) -> Result<(), String> {
    open_with_default_handler(&codex_desktop_url(thread_id.as_deref(), &cwd, prompt.as_deref())?)
}

fn codex_desktop_url(thread_id: Option<&str>, cwd: &str, prompt: Option<&str>) -> Result<String, String> {
    if let Some(id) = thread_id {
        if id.is_empty() || id.len() > 128 || id == "new" ||
            !id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_') {
            return Err("Invalid Codex thread id".into());
        }
        return Ok(format!("codex://threads/{id}"));
    }
    let mut url = reqwest::Url::parse("codex://threads/new").map_err(|error| error.to_string())?;
    url.query_pairs_mut().append_pair("path", cwd);
    if let Some(prompt) = prompt.filter(|prompt| !prompt.is_empty()) {
        url.query_pairs_mut().append_pair("prompt", prompt);
    }
    Ok(url.into())
}

/// Where the frontend should show a clicked agent link the OS must not run.
#[derive(serde::Serialize)]
struct AgentEditorTarget {
    path: String,
    line: Option<u32>,
}

/// Open an explicitly clicked local link from an agent response.
///
/// Documents, media and folders go to the OS default application. Anything
/// else is returned so the frontend shows it in the built-in editor instead,
/// since the OS default for scripts would execute them.
#[tauri::command]
async fn open_agent_document(path: String) -> Result<Option<AgentEditorTarget>, String> {
    blocking(move || {
        // Windows canonical paths carry a device prefix the shell need not see.
        let plain = |resolved: std::path::PathBuf| {
            let path = resolved.to_string_lossy();
            path.strip_prefix(r"\\?\").unwrap_or(&path).to_string()
        };
        match agent_documents::resolve(&path)? {
            agent_documents::Opening::External(resolved) => {
                open_with_default_handler(&plain(resolved))?;
                Ok(None)
            }
            agent_documents::Opening::Editor { path, line } => {
                Ok(Some(AgentEditorTarget { path: plain(path), line }))
            }
        }
    }).await
}

/// Show a folder in the system file manager (Explorer, Finder, ...).
///
/// Only existing directories are accepted, so this can never be used to launch
/// a file through its default handler.
#[tauri::command]
async fn reveal_folder(path: String) -> Result<(), String> {
    blocking(move || {
        let folder = std::path::Path::new(&path);
        if !folder.is_dir() {
            return Err(format!("not a folder: {path}"));
        }
        open_with_default_handler(&path)
    }).await
}

/// Suspend or shut the machine down for the power watch.
///
/// Runs on a blocking task: a Windows sleep does not return until the machine
/// wakes, and holding the IPC thread there would freeze the window that is
/// about to be suspended.
#[tauri::command]
async fn power_action(action: String) -> Result<(), String> {
    let action = power::Action::parse(&action)?;
    blocking(move || power::run(action)).await
}

/// Play one completion cue from this process.
///
/// Playing it in the WebView instead would file the sound under "Microsoft Edge
/// WebView2" in the Windows volume mixer, because that runtime process owns any
/// audio the WebView starts. Errors are the frontend's cue to fall back to its
/// own player, so a machine this cannot open a device on still gets sound.
#[tauri::command]
async fn play_completion_sound(
    player: State<'_, SoundPlayer>,
    cue_index: Option<usize>,
    semitones: Option<i32>,
) -> Result<(), String> {
    let player = player.inner().clone();
    blocking(move || player.play(cue_index, semitones.unwrap_or(0))).await
}

/// Validate and hand `url` to the OS default handler.
fn open_external_url(url: &str) -> Result<(), String> {
    let url = url.trim();
    if !is_safe_http_url(url) {
        return Err("only http(s) URLs can be opened".into());
    }
    open_with_default_handler(url)
}

/// True for plain `http://` / `https://` URLs with no control characters.
fn is_safe_http_url(url: &str) -> bool {
    if url.is_empty() || url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return false;
    }
    let lower = url.to_ascii_lowercase();
    lower.starts_with("https://") || lower.starts_with("http://")
}

#[cfg(windows)]
fn open_with_default_handler(url: &str) -> Result<(), String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::Shell::ShellExecuteW;

    fn wide(s: &str) -> Vec<u16> {
        OsStr::new(s).encode_wide().chain(Some(0)).collect()
    }

    // ShellExecute returns a HINSTANCE cast to a pointer; values ≤ 32 are errors.
    let operation = wide("open");
    let file = wide(url);
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            operation.as_ptr(),
            file.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            1, // SW_SHOWNORMAL
        )
    };
    if (result as isize) <= 32 {
        return Err(format!("could not open URL (code {})", result as isize));
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn open_with_default_handler(url: &str) -> Result<(), String> {
    std::process::Command::new("open")
        .arg(url)
        .spawn()
        .map_err(|error| format!("could not open URL: {error}"))?;
    Ok(())
}

#[cfg(all(unix, not(target_os = "macos")))]
fn open_with_default_handler(url: &str) -> Result<(), String> {
    std::process::Command::new("xdg-open")
        .arg(url)
        .spawn()
        .map_err(|error| format!("could not open URL: {error}"))?;
    Ok(())
}

/// Cold-start folder request from Explorer / the CLI, consumed once.
#[tauri::command]
fn take_launch_intent(pending: State<'_, PendingLaunch>) -> Option<LaunchIntent> {
    pending.0.lock().ok().and_then(|mut guard| guard.take())
}

/// Whether Explorer shows each Duckweed folder right-click verb.
///
/// `None` on non-Windows platforms where the setting does not apply.
#[tauri::command]
fn shell_integration_status() -> Option<shell_integration::ShellIntegrationStatus> {
    #[cfg(windows)]
    {
        // First launch enables "new tab" only; "new window" stays opt-in.
        match shell_integration::ensure_defaults() {
            Ok(status) => Some(status),
            Err(_) => Some(shell_integration::status()),
        }
    }
    #[cfg(not(windows))]
    {
        None
    }
}

/// Add or remove one Explorer verb (`"tab"` or `"window"`).
#[tauri::command]
fn shell_integration_set(
    verb: String,
    enabled: bool,
) -> Result<shell_integration::ShellIntegrationStatus, String> {
    let verb = match verb.as_str() {
        "tab" => shell_integration::ShellVerb::Tab,
        "window" => shell_integration::ShellVerb::Window,
        other => return Err(format!("unknown shell verb: {other}")),
    };
    shell_integration::set_verb(verb, enabled)
}

#[tauri::command]
fn watch_project(
    manager: State<'_, ProjectWatchManager>,
    path: Option<String>,
) -> Result<(), String> {
    manager.set(path)
}

#[tauri::command]
async fn workspace_paths(path: String) -> Result<Vec<WorkspacePath>, String> {
    // Walking a large checkout takes seconds, which the UI thread cannot spare.
    blocking(move || fs::workspace_paths(&path)).await
}

#[tauri::command]
async fn project_search(
    manager: State<'_, SearchGeneration>,
    projects: Vec<SearchProject>,
    query: String,
    generation: u64,
) -> Result<SearchResponse, String> {
    let current = manager.inner().clone();
    memory::blocking(move || {
        fs::search_projects(projects, query, generation, std::sync::Arc::new(current))
    })
    .await
    .map_err(|error| format!("search task failed: {error}"))?
}

#[tauri::command]
fn project_search_cancel(manager: State<'_, SearchGeneration>, generation: u64) {
    manager.cancel_before(generation);
}

#[cfg(not(debug_assertions))]
fn focus_main_window(app: &AppHandle) {
    if let Some(window) = main_window::get(app) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

#[cfg(not(debug_assertions))]
fn emit_launch_intent(app: &AppHandle, intent: LaunchIntent) {
    let _ = app.emit("launch-intent", intent);
    focus_main_window(app);
}

/// WebView2 treats F11 as its own fullscreen accelerator and never delivers
/// the key to the page. In a frameless window that "fullscreen" is a no-op,
/// so the JS handler never runs. Turning the browser accelerators off lets
/// F11 (and F5, which would otherwise reload the shell) reach the app.
#[cfg(windows)]
fn disable_browser_accelerator_keys(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    window.with_webview(|webview| {
        use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings3;
        use windows_core::Interface;

        unsafe {
            let Ok(core) = webview.controller().CoreWebView2() else { return };
            let Ok(settings) = core.Settings() else { return };
            let Ok(settings3) = settings.cast::<ICoreWebView2Settings3>() else { return };
            let _ = settings3.SetAreBrowserAcceleratorKeysEnabled(false);
        }
    })
}

/// Everything a freshly created WebView needs before its page takes over.
fn prepare_webview(window: &tauri::WebviewWindow) {
    let _ = disable_browser_accelerator_keys(window);
    let _ = recover_failed_webview(window);
}

/// Recover after WebView2 loses one of its processes.
///
/// Without this handler WebView2 can leave the native window alive with a
/// black surface or its generic localhost-style refresh page. A lost renderer
/// only needs a document reload. A lost browser process takes the WebView with
/// it, so the interface watch replaces the window. Either way this process and
/// its agents stay alive while React rebuilds.
#[cfg(windows)]
fn recover_failed_webview(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    let app = window.app_handle().clone();
    let label = window.label().to_owned();
    let crash_log_path = app
        .path()
        .app_log_dir()
        .ok()
        .map(|directory| directory.join("crash-recovery.log"));
    window.with_webview(|webview| {
        use webview2_com::{
            Microsoft::Web::WebView2::Win32::{
                COREWEBVIEW2_PROCESS_FAILED_KIND,
                COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
                COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED,
                COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
                COREWEBVIEW2_PROCESS_FAILED_REASON, ICoreWebView2ProcessFailedEventArgs,
                ICoreWebView2ProcessFailedEventArgs2,
            },
            ProcessFailedEventHandler,
        };
        use windows_core::Interface;

        unsafe {
            let Ok(core) = webview.controller().CoreWebView2() else { return };
            let mut browser_pid = 0;
            if core.BrowserProcessId(&mut browser_pid).is_ok() {
                main_window::note_browser(browser_pid);
            }
            let handler = ProcessFailedEventHandler::create(Box::new(
                move |sender, args: Option<ICoreWebView2ProcessFailedEventArgs>| {
                    if let (Some(_), Some(args)) = (sender, args) {
                        let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND(0);
                        if args.ProcessFailedKind(&mut kind).is_err() {
                            kind = COREWEBVIEW2_PROCESS_FAILED_KIND(-1);
                        }

                        let mut reason_code = None;
                        let mut exit_code = None;
                        let mut process_description = None;
                        if let Ok(details) = args.cast::<ICoreWebView2ProcessFailedEventArgs2>() {
                            let mut reason = COREWEBVIEW2_PROCESS_FAILED_REASON(0);
                            if details.Reason(&mut reason).is_ok() {
                                reason_code = Some(reason.0);
                            }
                            let mut code = 0;
                            if details.ExitCode(&mut code).is_ok() {
                                exit_code = Some(code);
                            }
                            let mut description = windows_core::PWSTR(std::ptr::null_mut());
                            if details.ProcessDescription(&mut description).is_ok()
                                && !description.0.is_null()
                            {
                                process_description = description.to_string().ok();
                                windows::Win32::System::Com::CoTaskMemFree(Some(
                                    description.0.cast(),
                                ));
                            }
                        }

                        let renderer_exited =
                            kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED;
                        // A window that was already replaced has nothing to recover.
                        let current = main_window::is_current(&label);
                        let browser_exited = current
                            && kind == COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED
                            && !main_window::system_is_shutting_down();
                        let (active_agent_sessions, protocol_frames, protocol_bytes) = app
                            .try_state::<AgentProcManager>()
                            .map(|manager| {
                                let (frames, bytes) = manager.traffic_totals();
                                (manager.open_count(), frames, bytes)
                            })
                            .unwrap_or((0, 0, 0));
                        if let Some(path) = crash_log_path.as_deref() {
                            let record = CrashRecoveryRecord {
                                timestamp: chrono::Utc::now().to_rfc3339(),
                                app_version: app.package_info().version.to_string(),
                                process_failed_kind: webview_failed_kind_name(kind.0).into(),
                                process_failed_kind_code: kind.0,
                                reason: reason_code
                                    .map(webview_failed_reason_name)
                                    .map(str::to_string),
                                reason_code,
                                exit_code,
                                exit_code_hex: exit_code
                                    .map(|code| format!("0x{:08X}", code as u32)),
                                process_description,
                                active_agent_sessions,
                                protocol_frames_forwarded: protocol_frames,
                                protocol_bytes_forwarded: protocol_bytes,
                                system_memory: memory::status(),
                                recovery_action: if renderer_exited && current {
                                    "reload_renderer"
                                } else if browser_exited {
                                    "replace_window"
                                } else {
                                    "record_only"
                                }
                                .into(),
                            };
                            if let Err(error) = append_crash_recovery_record(path, &record) {
                                eprintln!("duckweed: could not write WebView2 crash log: {error}");
                            }
                        }

                        // An unresponsive notification can be a temporary GC
                        // pause. Reloading at that point destroys the live JS
                        // session and makes a recoverable pause look like a
                        // conversation reset. Reload only after WebView2 says
                        // the renderer actually exited.
                        if browser_exited {
                            ui_watch::browser_exited();
                        } else if current && kind == COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED {
                            ui_watch::gpu_exited();
                        } else if renderer_exited && current {
                            // The next page needs time to load before its
                            // silence can count against it.
                            ui_watch::renderer_restarted();
                            // A delivery in progress may itself be waiting on this
                            // WebView2 callback. Release the UI thread before taking
                            // any channel locks, and reload only once ids are free.
                            let app = app.clone();
                            tauri::async_runtime::spawn(memory::blocking(move || {
                                if let Some(manager) = app.try_state::<AgentProcManager>() {
                                    manager.recover_renderer();
                                }
                                if let Some(window) = main_window::get(&app) {
                                    let _ = window.reload();
                                }
                            }));
                        }
                    }
                    Ok(())
                },
            ));
            let mut token = 0;
            let _ = core.add_ProcessFailed(&handler, &mut token);
        }
    })
}

#[cfg(not(windows))]
fn recover_failed_webview(_window: &tauri::WebviewWindow) -> tauri::Result<()> {
    Ok(())
}

#[cfg(not(windows))]
fn disable_browser_accelerator_keys(_window: &tauri::WebviewWindow) -> tauri::Result<()> {
    Ok(())
}

/// Give the dev binary its own WebView2 profile so it can run beside an
/// installed Duckweed. Both use identifier `dev.slop.duckweed`; sharing one
/// user-data folder makes the second process exit immediately on Windows.
#[cfg(all(windows, debug_assertions))]
fn isolate_dev_webview_profile() {
    let dir = std::env::temp_dir().join("duckweed-dev-webview");
    if let Err(error) = std::fs::create_dir_all(&dir) {
        eprintln!("duckweed: could not create dev webview profile dir: {error}");
        return;
    }
    // Official WebView2 env var — must be set before the runtime is created.
    std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", &dir);
}

fn window_state_flags() -> tauri_plugin_window_state::StateFlags {
    use tauri_plugin_window_state::StateFlags;
    StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED | StateFlags::FULLSCREEN
}

fn main() {
    // Packaged Unix GUI apps start outside a login shell. Repair PATH before
    // shell and agent discovery so Homebrew and user-installed CLIs stay visible.
    #[cfg(unix)]
    if let Err(error) = fix_path_env::fix() {
        eprintln!("duckweed: could not import the login-shell PATH: {error}");
    }

    #[cfg(all(windows, debug_assertions))]
    isolate_dev_webview_profile();

    let args: Vec<String> = std::env::args().collect();
    let startup_intent = launch::parse_args(&args);

    let builder = tauri::Builder::default();
    let agent_processes = AgentProcManager::default();

    // Single-instance is release-only and must register first so a second
    // Explorer click hands its argv to the running app. Debug/dev builds skip
    // it so `bun run app` can run next to an installed Duckweed while coding.
    // In release, "new window" still bypasses the plugin so Explorer can open
    // a real second process.
    #[cfg(all(
        any(target_os = "macos", windows, target_os = "linux"),
        not(debug_assertions)
    ))]
    let builder = {
        let force_new_window = launch::wants_new_window(&args);
        if !force_new_window {
            builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
                if let Some(intent) = launch::parse_args(&argv) {
                    emit_launch_intent(app, intent);
                } else {
                    focus_main_window(app);
                }
            }))
        } else {
            builder
        }
    };

    builder
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        // Register this before setup so it receives the initial window-ready
        // event and the final app-exit event.
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(window_state_flags())
                .map_label(main_window::state_label)
                .build(),
        )
        .manage(PtyManager::default())
        .manage(AgentActivityManager::default())
        .manage(agent_processes.clone())
        .manage(PortManager::default())
        .manage(ProjectWatchManager::default())
        .manage(DurableSettings::default())
        .manage(WorkspaceSlot::default())
        .manage(DiscordPresence::start(agent_processes))
        .manage(SearchGeneration::default())
        .manage(SoundPlayer::default())
        .manage(PendingLaunch(Mutex::new(startup_intent)))
        .manage(FullscreenRestore::default())
        .setup(|app| {
            if let Some(window) = main_window::get(app.handle()) {
                if let Some(icon) = app.default_window_icon().cloned() {
                    window.set_icon(icon)?;
                }
                prepare_webview(&window);
            }
            app.state::<AgentProcManager>().start_approval_monitor();
            pty::start_busy_monitor(app.handle().clone())?;
            agent_activity::start_monitor(app.handle().clone())?;
            watch::start_monitor(app.handle().clone())?;
            ui_watch::start(app.handle().clone())?;
            mobile_push::start_presence_monitor(app.handle().clone())?;
            // Heal context-menu entries left pointing at a development binary.
            shell_integration::repair_enabled_verbs();
            // Register "Open Duckweed in new tab" on first Windows run.
            let _ = shell_integration::ensure_defaults();
            // After an in-place update the exe icon can change while Explorer
            // still shows the previous one; notify once per product version.
            shell_integration::refresh_icons_if_needed(&app.package_info().version.to_string());
            Ok(())
        })
        .invoke_handler({
            let handler: Box<dyn Fn(tauri::ipc::Invoke) -> bool + Send + Sync> = Box::new(tauri::generate_handler![
            list_shells,
            home_dir,
            experiments_dir,
            project_info,
            project_catalog::project_availability,
            project_catalog::project_digest,
            project_describe::project_describe,
            project_describe::project_describe_cancel,
            openrouter::openrouter_key_set,
            openrouter::openrouter_key_present,
            openrouter::openrouter_complete,
            project_embeddings::project_embed,
            list_dir,
            workspace_paths,
            project_search,
            project_search_cancel,
            read_file,
            read_dropped_image,
            write_file,
            read_workspace_file,
            write_workspace_file,
            git_branches,
            git_checkout,
            git_create_worktree,
            git_worktrees,
            git_remove_worktree,
            git_discard_all,
            git_diff_stats,
            git_diff,
            git_file_diff,
            pty_spawn,
            pty_write,
            pty_resize,
            pty_kill,
            pty_is_busy,
            pty_any_busy,
            ports_list,
            port_forward,
            port_forward_stop,
            processes_list,
            process_stop,
            agent_watch,
            agent_unwatch,
            agent_sessions_list,
            agent_antigravity_activity,
            agent_antigravity_subagents,
            agent_claude_subagents,
            agent_session_transcript,
            agent_proc_probe,
            opencode_models_refresh,
            system_memory_status,
            agent_proc_start,
            agent_proc_attach,
            agent_proc_sequence,
            agent_proc_health,
            agent_proc_incident,
            agent_proc_live_ids,
            agent_proc_send,
            agent_automatic_approval,
            agent_proc_set_runtime_roots,
            agent_codex_auth_sync,
            agent_proc_close_stdin,
            agent_proc_stop,
            agent_codex_interrupt,
            frontend_ready,
            renderer_pulse,
            toggle_window_fullscreen,
            sync_webview_bounds,
            open_url,
            open_codex_desktop,
            codex_desktop_bridge,
            codex_persistent_catalog,
            codex_recover_audio,
            open_agent_document,
            reveal_folder,
            play_completion_sound,
            power_action,
            take_launch_intent,
            shell_integration_status,
            shell_integration_set,
            watch_project,
            settings_load,
            settings_save,
            recovery_save,
            workspace_slot_get,
            unexpected_exit_take,
            exit_expected,
            mobile_push::mobile_status,
            mobile_push::mobile_pair_start,
            mobile_push::mobile_pair_poll,
            mobile_push::mobile_device_remove,
            mobile_push::mobile_schedule_completion,
            mobile_push::mobile_cancel_completion,
            mobile_push::mobile_cancel_terminal_completions,
            mobile_push::mobile_cancel_selected_completions,
            mobile_push::mobile_send_workspace,
            mobile_push::mobile_send_experience_history,
            mobile_push::mobile_send_prompt_templates,
            mobile_push::mobile_poll_commands,
            mobile_push::mobile_ack_command,
            mobile_push::mobile_send_test,
            ]);
            move |invoke: tauri::ipc::Invoke| {
                let command = invoke.message.command().to_owned();
                ui_watch::during(&command, || handler(invoke))
            }
        })
        .on_window_event(|window, event| {
            // Make sure we never leave orphaned shells behind.
            if let tauri::WindowEvent::Destroyed = event {
                // A replaced window goes away while its agents carry on.
                if !main_window::is_current(window.label()) {
                    return;
                }
                main_window::destroy_retired(window.app_handle());
                project_describe::cancel_all();
                if let Some(manager) = window.app_handle().try_state::<PtyManager>() {
                    manager.kill_all();
                }
                if let Some(manager) = window.app_handle().try_state::<AgentProcManager>() {
                    manager.stop_all();
                }
                if let Some(manager) = window.app_handle().try_state::<PortManager>() {
                    manager.stop_all();
                }
                if let Some(presence) = window.app_handle().try_state::<DiscordPresence>() {
                    presence.stop();
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while running duckweed")
        .run(|app, event| {
            // Signing out or shutting down ends agents the user never stopped.
            if matches!(event, tauri::RunEvent::Exit) && !main_window::system_is_shutting_down() {
                expect_exit(app, true);
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_links_only_open_local_threads_and_encode_new_chat_context() {
        assert_eq!(codex_desktop_url(Some("01a12345-abcd-7654-abcd-0123456789ab"), "H:/project", None).unwrap(),
            "codex://threads/01a12345-abcd-7654-abcd-0123456789ab");
        for id in ["", "new", "../settings", "thread?x=y", "thread#hash", "thread\n", "thread/path"] {
            assert!(codex_desktop_url(Some(id), "H:/project", None).is_err(), "accepted {id:?}");
        }
        let url = codex_desktop_url(None, "H:/A project", Some("Check Chrome & keep #context")).unwrap();
        let parsed = reqwest::Url::parse(&url).unwrap();
        let query: std::collections::HashMap<_, _> = parsed.query_pairs().into_owned().collect();
        assert_eq!(parsed.scheme(), "codex");
        assert_eq!(parsed.host_str(), Some("threads"));
        assert_eq!(parsed.path(), "/new");
        assert_eq!(query["path"], "H:/A project");
        assert_eq!(query["prompt"], "Check Chrome & keep #context");
    }

    #[test]
    fn experiments_dir_is_created_on_demand_and_reused() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let base = std::env::temp_dir().join(format!("duckweed-experiments-{}-{unique}", std::process::id()));
        let first = ensure_experiments_dir(&base).unwrap();
        assert_eq!(first, base.join("experiments"));
        assert!(first.is_dir());
        std::fs::write(first.join("keep.txt"), "kept").unwrap();
        let second = ensure_experiments_dir(&base).unwrap();
        assert_eq!(second, first);
        assert_eq!(std::fs::read_to_string(second.join("keep.txt")).unwrap(), "kept");
        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn settings_checkpoint_replaces_existing_file_and_keeps_a_readable_backup() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let directory = std::env::temp_dir().join(format!("duckweed-settings-{}-{unique}", std::process::id()));
        let path = directory.join("durable-settings.json");
        write_settings_file(&path, br#"{"draft":"first"}"#).unwrap();
        write_settings_file(&path, br#"{"draft":"latest"}"#).unwrap();
        assert_eq!(read_settings(&path).get("draft").unwrap(), "latest");
        assert!(!path.with_extension("json.tmp").exists());
        std::fs::write(&path, "damaged").unwrap();
        assert_eq!(read_settings(&path).get("draft").unwrap(), "first");
        std::fs::remove_file(&path).unwrap();
        std::fs::remove_file(path.with_extension("json.bak")).unwrap();
        std::fs::remove_dir(directory).unwrap();
    }

    #[test]
    fn recovery_snapshot_lives_apart_from_small_settings_and_migrates() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let directory = std::env::temp_dir().join(format!("duckweed-recovery-{}-{unique}", std::process::id()));
        let path = directory.join("durable-settings.json");
        // A file written by an earlier version keeps the snapshot inline.
        let legacy = HashMap::from([
            (RECOVERY_KEY.to_string(), r#"{"version":1,"panes":{"a":{}}}"#.to_string()),
            ("duckweed:state:v1".to_string(), r#"{"tabs":1}"#.to_string()),
        ]);
        write_settings_map(&path, &legacy).unwrap();

        save_setting_at(&path, "duckweed:wellbeing:v1".into(), "{}".into(), false).unwrap();
        assert!(!read_settings(&path).contains_key(RECOVERY_KEY));
        assert_eq!(recovery(&load_settings_at(&path)), serde_json::json!({"a":{}}));

        save_setting_at(&path, RECOVERY_KEY.into(), r#"{"version":1,"panes":{}}"#.into(), false).unwrap();
        let loaded = load_settings_at(&path);
        assert_eq!(recovery(&loaded), serde_json::json!({}));
        assert_eq!(loaded["duckweed:state:v1"], r#"{"tabs":1}"#);
        assert_eq!(loaded["duckweed:wellbeing:v1"], "{}");
        assert!(!read_settings(&path).contains_key(RECOVERY_KEY));

        // The single file of earlier versions is still read when it is all there is.
        std::fs::remove_dir_all(directory.join("workspace-recovery")).unwrap();
        std::fs::write(directory.join("workspace-recovery.json"), "damaged").unwrap();
        std::fs::write(directory.join("workspace-recovery.json.bak"), r#"{"version":1,"panes":{"a":{}}}"#).unwrap();
        assert_eq!(recovery(&load_settings_at(&path)), serde_json::json!({"a":{}}));
        std::fs::remove_dir_all(directory).unwrap();
    }

    /// The panes of the recovery snapshot in a loaded settings map.
    fn recovery(settings: &HashMap<String, String>) -> serde_json::Value {
        serde_json::from_str::<serde_json::Value>(&settings[RECOVERY_KEY]).unwrap()["panes"].take()
    }

    fn scratch_dir(label: &str) -> PathBuf {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        std::env::temp_dir().join(format!("duckweed-{label}-{}-{unique}", std::process::id()))
    }

    #[test]
    fn a_second_process_never_writes_over_the_first_workspace() {
        let directory = scratch_dir("slots");
        let path = directory.join("durable-settings.json");
        let state = r#"{"version":1,"fontSize":16,"tabs":[{"id":"a"}],"activeTabIndex":0}"#;
        save_setting_at(&path, STATE_KEY.into(), state.into(), false).unwrap();
        save_setting_at(&path, RECOVERY_KEY.into(), r#"{"version":1,"panes":{"a":{"timedMessages":[1]}}}"#.into(), false).unwrap();
        save_setting_at(&path, "duckweed:wellbeing:v1".into(), "{}".into(), false).unwrap();

        // The second window starts with preferences, not the first window's threads.
        let second = load_settings_for(&path, 1);
        assert!(!second.contains_key(RECOVERY_KEY));
        let seeded: serde_json::Value = serde_json::from_str(&second[STATE_KEY]).unwrap();
        assert_eq!(seeded["fontSize"], 16);
        assert_eq!(seeded["tabs"], serde_json::json!([]));
        assert_eq!(second["duckweed:wellbeing:v1"], "{}");

        // Its workspace saves land in its own slot; shared preferences do not.
        for (key, value) in [
            (STATE_KEY, r#"{"version":1,"tabs":[{"id":"b"}]}"#),
            (RECOVERY_KEY, r#"{"version":1,"panes":{"b":{}}}"#),
            ("duckweed:wellbeing:v1", r#"{"shared":true}"#),
        ] {
            save_setting_at(&settings_path_for(&path, 1, key), key.into(), value.into(), false).unwrap();
        }
        let first = load_settings_for(&path, 0);
        assert_eq!(first[STATE_KEY], state);
        assert_eq!(recovery(&first), serde_json::json!({"a":{"timedMessages":[1]}}));
        assert_eq!(first["duckweed:wellbeing:v1"], r#"{"shared":true}"#);
        let second = load_settings_for(&path, 1);
        assert_eq!(second[STATE_KEY], r#"{"version":1,"tabs":[{"id":"b"}]}"#);
        assert_eq!(recovery(&second), serde_json::json!({"b":{}}));
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn each_live_process_claims_its_own_workspace_slot() {
        let directory = scratch_dir("slot-locks");
        let first = claim_workspace_slot(&directory);
        let second = claim_workspace_slot(&directory);
        assert_eq!((first.slot, second.slot), (0, 1));
        // A closed (or crashed) owner frees its slot for the next start.
        drop(first);
        let again = claim_workspace_slot(&directory);
        assert_eq!(again.slot, 0);
        drop((second, again));
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn only_a_run_that_never_exited_counts_as_unexpected() {
        let directory = scratch_dir("run-marker");
        let first = claim_workspace_slot(&directory);
        assert!(!first.ended_unexpectedly);
        // Another window next to it is not evidence of a crash.
        let second = claim_workspace_slot(&directory);
        assert!(!second.ended_unexpectedly);

        // Dropping the lock without a goodbye is what a crash looks like.
        drop(first);
        let after_crash = claim_workspace_slot(&directory);
        assert_eq!((after_crash.slot, after_crash.ended_unexpectedly), (0, true));

        record_run(after_crash.lock.as_ref().unwrap(), false);
        drop(after_crash);
        let after_exit = claim_workspace_slot(&directory);
        assert!(!after_exit.ended_unexpectedly);

        // An update that failed to install leaves the app running after all.
        record_run(after_exit.lock.as_ref().unwrap(), false);
        record_run(after_exit.lock.as_ref().unwrap(), true);
        drop(after_exit);
        let after_failed_update = claim_workspace_slot(&directory);
        assert!(after_failed_update.ended_unexpectedly);
        drop((second, after_failed_update));
        std::fs::remove_dir_all(directory).unwrap();
    }

    fn commands(raw: &str) -> Vec<String> {
        parse_history(raw).into_iter().map(|e| e.command).collect()
    }

    #[test]
    fn crash_recovery_log_is_jsonl_and_contains_the_diagnosis() {
        let directory = std::env::temp_dir().join(format!(
            "duckweed-crash-log-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&directory);
        let path = directory.join("crash-recovery.log");
        let record = CrashRecoveryRecord {
            timestamp: "2026-09-03T21:14:12Z".into(),
            app_version: "1.0.30".into(),
            process_failed_kind: "render_process_exited".into(),
            process_failed_kind_code: 1,
            reason: Some("out_of_memory".into()),
            reason_code: Some(5),
            exit_code: Some(-1073740791),
            exit_code_hex: Some("0xC0000409".into()),
            process_description: Some("Renderer".into()),
            active_agent_sessions: 2,
            protocol_frames_forwarded: 12_345,
            protocol_bytes_forwarded: 6_789_012,
            system_memory: Some(memory::SystemMemory {
                commit_limit_bytes: 8_000,
                commit_available_bytes: 100,
                physical_total_bytes: 6_000,
                physical_available_bytes: 2_000,
                low: true,
            }),
            recovery_action: "reload_renderer".into(),
        };

        append_crash_recovery_record(&path, &record).unwrap();
        let raw = std::fs::read_to_string(&path).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(raw.trim()).unwrap();
        assert_eq!(parsed["reason"], "out_of_memory");
        assert_eq!(parsed["processFailedKind"], "render_process_exited");
        assert_eq!(parsed["protocolFramesForwarded"], 12_345);
        assert_eq!(parsed["systemMemory"]["commitAvailableBytes"], 100);
        assert_eq!(parsed["systemMemory"]["low"], true);
        assert!(raw.ends_with('\n'));

        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn recovery_cursors_skip_transcripts_and_tolerate_other_shapes() {
        let raw = r#"{"version":1,"savedAt":5,"panes":{
            "live":{"draft":"x","agent":{"items":[{"kind":"tool","output":"big"}],
                "runtime":{"instanceId":"abc","sequence":42,"adapter":{"deep":[1,2,{"a":null}]}}}},
            "resumed":{"agent":{"items":[]}},
            "shell":{"cwd":"H:/","agent":null},
            "odd":{"agent":{"runtime":{"instanceId":7,"sequence":"x"}}}}}"#;
        assert_eq!(recovery_cursors(raw).unwrap(), [("live".to_string(), "abc".to_string(), 42)]);
        // Unexpected but valid JSON is still accepted, as it always was.
        assert!(recovery_cursors(r#"{"panes":[1,2]}"#).unwrap().is_empty());
        assert!(recovery_cursors("[]").unwrap().is_empty());
        assert!(recovery_cursors(r#"{"panes":{"a":{"agent":"#).is_err());
    }

    #[test]
    fn merge_keeps_commands_a_stale_snapshot_never_saw() {
        let stored = r#"[{"command":"cargo build","cwd":"/a","at":1}]"#;
        let incoming = r#"[{"command":"npm test","cwd":"/a","at":2}]"#;
        assert_eq!(
            commands(&merge_history(stored, incoming)),
            ["cargo build", "npm test"]
        );
    }

    #[test]
    fn merge_is_idempotent_and_ordered_by_recency() {
        let stored = r#"[{"command":"ls","cwd":"/a","at":5},{"command":"pwd","cwd":"/a","at":1}]"#;
        let once = merge_history(stored, stored);
        assert_eq!(commands(&once), ["pwd", "ls"]);
        assert_eq!(commands(&merge_history(&once, stored)), ["pwd", "ls"]);
    }

    #[test]
    fn merge_bumps_recency_but_keeps_other_directories() {
        let stored = r#"[{"command":"ls","cwd":"/a","at":1}]"#;
        let incoming = r#"[{"command":"ls","cwd":"/a","at":9},{"command":"ls","cwd":"/b","at":4}]"#;
        let merged = parse_history(&merge_history(stored, incoming));
        assert_eq!(merged.len(), 2);
        assert_eq!(merged[0].cwd.as_deref(), Some("/b"));
        assert_eq!(merged[1].at, 9);
    }

    #[test]
    fn merge_caps_the_stored_list_at_the_newest_entries() {
        let entries: Vec<String> = (0..MAX_HISTORY_ENTRIES + 20)
            .map(|i| format!(r#"{{"command":"c{i}","cwd":null,"at":{i}}}"#))
            .collect();
        let merged = parse_history(&merge_history("[]", &format!("[{}]", entries.join(","))));
        assert_eq!(merged.len(), MAX_HISTORY_ENTRIES);
        assert_eq!(merged[0].command, "c20");
    }

    #[test]
    fn merge_survives_a_corrupt_stored_copy() {
        let incoming = r#"[{"command":"ls","cwd":null,"at":1}]"#;
        assert_eq!(commands(&merge_history("not json", incoming)), ["ls"]);
    }

    #[test]
    fn only_http_urls_are_openable() {
        assert!(is_safe_http_url("https://example.com/path?q=1"));
        assert!(is_safe_http_url("http://localhost:3000"));
        assert!(is_safe_http_url("HTTPS://Example.COM"));
        assert!(!is_safe_http_url("file:///etc/passwd"));
        assert!(!is_safe_http_url("javascript:alert(1)"));
        assert!(!is_safe_http_url("https://example.com/a b"));
        assert!(!is_safe_http_url("https://example.com/\n"));
        assert!(!is_safe_http_url(""));
    }
}
