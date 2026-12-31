//! Headless coding-agent processes behind the custom agent UI.
//!
//! The terminal panes run agents as TUIs over a PTY. That is the right shape
//! for a terminal, but it gives the app nothing to render: the CLI paints
//! characters, not structure. Every agent we support also speaks a
//! line-delimited JSON protocol over plain pipes — Claude's `stream-json`,
//! Codex's `app-server`, and ACP for Cursor / Grok / OpenCode — and those
//! carry the reasoning, tool calls, and diffs the custom UI draws.
//!
//! This module is deliberately protocol-agnostic. It owns process lifetime and
//! framing (one JSON value per line, in both directions); the frontend owns
//! what those lines mean.

use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex, OnceLock, Weak};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use crate::automatic_approval::{Policy as ApprovalPolicy, Queue as ApprovalQueue};

/// Cap on one protocol line handed to the webview. Agents stream file contents
/// and diffs inline, so the ceiling is generous — but a runaway line must not
/// be able to grow the webview message queue without bound.
const MAX_LINE_BYTES: usize = 8 * 1024 * 1024;

/// Cap on one WebSocket message from the shared Codex service. A message over
/// it is a protocol error that ends the whole connection, so it must sit well
/// above any legitimate response. Do not request `plugin/list`: it returns the
/// full remote catalog, which has outgrown this cap. Messages over `MAX_LINE_BYTES` are still kept
/// out of the webview; this only decides whether the session survives them.
const MAX_CODEX_MESSAGE_BYTES: usize = 256 * 1024 * 1024;

/// Stderr is diagnostics, never protocol. Keep only enough to explain a failed
/// start; a chatty agent must not pin megabytes of logs in memory forever.
const MAX_STDERR_LINE_BYTES: usize = 64 * 1024;

#[derive(Serialize, Clone)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum AgentFrame {
    /// Ordered native delivery, retained briefly for renderer reattachment.
    Sequenced { sequence: u64, frame: Box<AgentFrame> },
    /// Multiple ordered frames coalesced into a single IPC message during bursts.
    Batch { frames: Vec<AgentFrame> },
    /// One protocol line from the agent's stdout.
    Stdout { line: String },
    /// One diagnostic line from the agent's stderr.
    Stderr { line: String },
    /// A permission was answered by native code while the renderer may be asleep.
    AutomaticApproval { permission_id: String, option_id: String },
    /// The process is gone; no further frames follow.
    Exit { code: Option<i32>, reconnect: bool },
}

#[derive(Serialize, Clone)]
pub struct AgentStarted {
    /// Executable actually resolved and launched, for error messages.
    pub program: String,
    pub pid: Option<u32>,
}

#[derive(Serialize, Clone)]
pub struct AgentAvailability {
    /// Candidate name the frontend asked about (`claude`, `codex`, …).
    pub name: String,
    /// Absolute path when the executable is on PATH, else null.
    pub path: Option<String>,
}

#[derive(Deserialize, Clone)]
pub struct AgentSpawnOptions {
    pub program: String,
    pub renderer_recovery_id: Option<String>,
    pub args: Vec<String>,
    pub cwd: Option<String>,
    pub env: Option<HashMap<String, String>>,
}

struct Process {
    stdin: Option<Arc<Mutex<ProcessInput>>>,
    child: Child,
    pid: Option<u32>,
    runtime_roots: Vec<u32>,
    ownership: CodexOwnership,
    service: Option<crate::codex_transport::Service>,
    reconnect_on_exit: bool,
    approvals: Arc<Mutex<ApprovalQueue>>,
    channel: Arc<Mutex<AgentDelivery>>,
    writes: Arc<Mutex<WriteProgress>>,
    /// Set by the waiter thread once the child is gone: exit code and whether
    /// the frontend should reconnect instead of ending the session.
    exit: Option<(Option<i32>, bool)>,
}

/// No message contents. Only hold this lock to advance or sample a stage,
/// never while waiting on the pipe, renderer or approval queue.
#[derive(Default)]
struct WriteProgress {
    written: u64,
    latest: Option<(u64, Instant, &'static str)>,
    operation: Option<&'static str>,
    bytes: usize,
}

impl WriteProgress {
    fn mark(&mut self, ticket: u64, stage: &'static str) {
        if stage == "delivered" {
            self.written = self.written.max(ticket);
        }
        match self.latest.as_mut() {
            Some((current, _, phase)) if *current == ticket => *phase = stage,
            Some((current, _, _)) if *current > ticket => {}
            _ => {
                self.latest = Some((ticket, Instant::now(), stage));
                self.operation = None;
                self.bytes = 0;
            }
        }
    }
}

/// Liveness of one agent process, read directly from the registry.
///
/// The `Exit` frame travels over the same channel as protocol output. When
/// that channel stops delivering, the session would otherwise look alive until
/// the next message fails to send.
#[derive(Serialize, Clone)]
pub struct AgentHealth {
    pub exited: bool,
    pub code: Option<i32>,
    pub reconnect: bool,
    /// Highest write ticket delivered to the agent, 0 before the first one.
    pub written: u64,
}

const MAX_REPLAY_BYTES: usize = 16 * 1024 * 1024;
const MAX_REPLAY_FRAMES: usize = 16_384;
/// Coalesce rapid protocol bursts into batched IPC messages so many concurrent
/// agents and subagents do not flood the WebView2 UI thread message queue.
const EMIT_BATCH_WINDOW: Duration = Duration::from_millis(16);
const EMIT_BATCH_MAX_FRAMES: usize = 64;
const EMIT_BATCH_MAX_BYTES: usize = 256 * 1024;

struct BatchFlusher {
    pending: Mutex<Vec<(Instant, Weak<Mutex<AgentDelivery>>)>>,
    ready: Condvar,
}

impl BatchFlusher {
    fn global() -> &'static Arc<Self> {
        static FLUSHER: OnceLock<Arc<BatchFlusher>> = OnceLock::new();
        FLUSHER.get_or_init(|| {
            let flusher = Arc::new(BatchFlusher {
                pending: Mutex::new(Vec::new()),
                ready: Condvar::new(),
            });
            let worker = Arc::clone(&flusher);
            let _ = thread::Builder::new()
                .name("agent-ipc-flusher".into())
                .spawn(move || worker.run());
            flusher
        })
    }

    fn schedule(delivery: &Arc<Mutex<AgentDelivery>>, delay: Duration) {
        let flusher = Self::global();
        let due = Instant::now() + delay;
        flusher.pending.lock().unwrap().push((due, Arc::downgrade(delivery)));
        flusher.ready.notify_one();
    }

    fn run(&self) {
        loop {
            let due_items = {
                let mut queue = self.pending.lock().unwrap();
                while queue.is_empty() {
                    queue = self.ready.wait(queue).unwrap();
                }
                let now = Instant::now();
                let next_due = queue.iter().map(|(due, _)| *due).min().unwrap();
                if next_due > now {
                    let wait = next_due.saturating_duration_since(now);
                    let _ = self.ready.wait_timeout(queue, wait).unwrap();
                    continue;
                }
                let mut ready = Vec::new();
                let mut idx = 0;
                while idx < queue.len() {
                    if queue[idx].0 <= now {
                        ready.push(queue.swap_remove(idx).1);
                    } else {
                        idx += 1;
                    }
                }
                ready
            };
            for weak in due_items {
                if let Some(delivery) = weak.upgrade() {
                    // One busy channel must not hold up other panes' batches.
                    let Ok(mut guard) = delivery.try_lock() else {
                        Self::schedule(&delivery, EMIT_BATCH_WINDOW);
                        continue;
                    };
                    guard.flush_scheduled = false;
                    let _ = guard.flush_pending();
                }
            }
        }
    }
}

struct AgentDelivery {
    channel: Option<Channel<AgentFrame>>,
    replayable: bool,
    instance_id: Option<String>,
    sequence: u64,
    replay_after: u64,
    frames: VecDeque<(u64, AgentFrame, usize)>,
    bytes: usize,
    pending: Vec<AgentFrame>,
    pending_bytes: usize,
    last_flush: Option<Instant>,
    flush_scheduled: bool,
}

impl AgentDelivery {
    fn new(channel: Channel<AgentFrame>, instance_id: Option<String>) -> Self {
        Self {
            channel: Some(channel),
            replayable: instance_id.is_some(),
            instance_id,
            sequence: 0,
            replay_after: 0,
            frames: VecDeque::new(),
            bytes: 0,
            pending: Vec::new(),
            pending_bytes: 0,
            last_flush: None,
            flush_scheduled: false,
        }
    }

    fn frame_bytes(frame: &AgentFrame) -> usize {
        match frame {
            AgentFrame::Stdout { line } | AgentFrame::Stderr { line } => line.len(),
            _ => 128,
        }
    }

    fn record_frame(&mut self, frame: AgentFrame) -> (AgentFrame, usize) {
        let bytes = Self::frame_bytes(&frame);
        if !self.replayable {
            return (frame, bytes);
        }
        self.sequence += 1;
        self.frames.push_back((self.sequence, frame.clone(), bytes));
        self.bytes += bytes;
        while self.bytes > MAX_REPLAY_BYTES || self.frames.len() > MAX_REPLAY_FRAMES {
            let (sequence, _, dropped) = self.frames.pop_front().unwrap();
            self.bytes -= dropped;
            self.replay_after = sequence;
        }
        (
            AgentFrame::Sequenced {
                sequence: self.sequence,
                frame: Box::new(frame),
            },
            bytes,
        )
    }

    fn send_wire(&mut self, wire: AgentFrame) -> Result<(), tauri::Error> {
        let Some(channel) = &self.channel else {
            return Ok(());
        };
        let result = channel.send(wire);
        if result.is_err() && self.replayable {
            self.channel = None;
            self.pending.clear();
            self.pending_bytes = 0;
            // A vanished renderer must never close a live agent's output pipe.
            return Ok(());
        }
        result
    }

    fn flush_pending(&mut self) -> Result<(), tauri::Error> {
        if self.pending.is_empty() {
            return Ok(());
        }
        let wire = if self.pending.len() == 1 {
            self.pending.pop().unwrap()
        } else {
            let frames = std::mem::take(&mut self.pending);
            AgentFrame::Batch { frames }
        };
        self.pending_bytes = 0;
        self.last_flush = Some(Instant::now());
        self.send_wire(wire)
    }

    /// Flush any queued frames and deliver `frame` immediately (used for exit,
    /// automatic approvals, and direct test calls).
    fn send(&mut self, frame: AgentFrame) -> Result<(), tauri::Error> {
        self.flush_pending()?;
        let (wire, _) = self.record_frame(frame);
        self.last_flush = Some(Instant::now());
        self.send_wire(wire)
    }

    /// Deliver `frame` immediately when idle, or coalesce into an IPC batch
    /// during high-throughput bursts.
    fn send_queued(
        delivery: &Arc<Mutex<Self>>,
        frame: AgentFrame,
    ) -> Result<(), tauri::Error> {
        Self::queue_with(delivery, frame, |_| {})
    }

    fn queue_with(
        delivery: &Arc<Mutex<Self>>,
        frame: AgentFrame,
        before_queue: impl FnOnce(&AgentFrame),
    ) -> Result<(), tauri::Error> {
        let schedule_delay = {
            let mut guard = delivery.lock().unwrap();
            before_queue(&frame);
            let (wire, bytes) = guard.record_frame(frame);
            if guard.channel.is_none() {
                return Ok(());
            }
            let elapsed = guard.last_flush.map(|last| last.elapsed());
            if guard.pending.is_empty()
                && elapsed.is_none_or(|delta| delta >= EMIT_BATCH_WINDOW)
            {
                guard.last_flush = Some(Instant::now());
                return guard.send_wire(wire);
            }
            guard.pending.push(wire);
            guard.pending_bytes = guard.pending_bytes.saturating_add(bytes);
            if guard.pending.len() >= EMIT_BATCH_MAX_FRAMES
                || guard.pending_bytes >= EMIT_BATCH_MAX_BYTES
            {
                return guard.flush_pending();
            }
            if guard.flush_scheduled {
                None
            } else {
                guard.flush_scheduled = true;
                let remaining = elapsed
                    .map(|delta| EMIT_BATCH_WINDOW.saturating_sub(delta))
                    .unwrap_or(EMIT_BATCH_WINDOW);
                Some(remaining.max(Duration::from_millis(1)))
            }
        };
        if let Some(delay) = schedule_delay {
            BatchFlusher::schedule(delivery, delay);
        }
        Ok(())
    }

    fn checkpoint_saved(&mut self, sequence: u64) {
        if sequence > self.sequence || sequence < self.replay_after { return; }
        while self.frames.front().is_some_and(|(current, _, _)| *current <= sequence) {
            let (_, _, bytes) = self.frames.pop_front().unwrap();
            self.bytes -= bytes;
        }
        self.replay_after = sequence;
    }

    fn attach(&mut self, sequence: u64, channel: Channel<AgentFrame>) -> Result<(), String> {
        if !self.replayable || sequence > self.sequence || sequence < self.replay_after {
            return Err("The live agent is still running, but its renderer checkpoint is too old to reconnect safely.".into());
        }
        self.pending.clear();
        self.pending_bytes = 0;
        // Replay in the same bounded batches as live delivery. One IPC message
        // per frame can post more entries than the UI thread's queue accepts.
        let mut batch = Vec::new();
        let mut batch_bytes = 0usize;
        for (current, frame, bytes) in &self.frames {
            if *current <= sequence { continue; }
            batch.push(AgentFrame::Sequenced { sequence: *current, frame: Box::new(frame.clone()) });
            batch_bytes = batch_bytes.saturating_add(*bytes);
            if batch.len() >= EMIT_BATCH_MAX_FRAMES || batch_bytes >= EMIT_BATCH_MAX_BYTES {
                channel.send(AgentFrame::Batch { frames: std::mem::take(&mut batch) }).map_err(err)?;
                batch_bytes = 0;
            }
        }
        if !batch.is_empty() {
            channel.send(AgentFrame::Batch { frames: batch }).map_err(err)?;
        }
        self.channel = Some(channel);
        self.last_flush = Some(Instant::now());
        Ok(())
    }
}

/// Track only conversations addressed by this connection. A shared service
/// can broadcast unrelated thread notifications belonging to other clients.
#[derive(Default)]
struct CodexOwnership {
    threads: HashMap<String, Option<String>>,
    starts: HashMap<String, Option<String>>,
    unsubscribes: HashMap<String, String>,
    closing: HashSet<String>,
}

/// The server reports liveness. Rollout files can retain inProgress rows
/// indefinitely after an interrupted turn. Only the newest turn can be live.
fn resumed_turn(result: &serde_json::Value) -> Option<&str> {
    let thread = &result["thread"];
    let status = &thread["status"];
    if matches!(status["type"].as_str().or(status.as_str()),
        Some("idle" | "notLoaded" | "error" | "failed" | "errored" | "systemError")) {
        return None;
    }
    let explicit = thread["activeTurnId"].as_str()
        .or_else(|| thread["currentTurnId"].as_str())
        .or_else(|| thread["activeTurn"]["id"].as_str());
    let latest = result["initialTurnsPage"]["data"].as_array().and_then(|page| page.first())
        .or_else(|| thread["turns"].as_array().and_then(|turns| {
            if thread["turnsBackwardsCursor"].is_string() { turns.first() } else { turns.last() }
        }));
    if let Some(turn) = latest {
        let id = turn["id"].as_str();
        if matches!(turn["status"].as_str(), Some("completed" | "interrupted" | "failed" | "error" | "idle")) {
            return explicit.filter(|_| explicit != id);
        }
        if matches!(turn["status"].as_str(), Some("inProgress" | "running" | "active")) {
            return explicit.or(id);
        }
    }
    explicit
}

impl CodexOwnership {
    fn sent(&mut self, line: &str) -> &'static str {
        let Ok(frame) = serde_json::from_str::<serde_json::Value>(line) else {
            return "other";
        };
        let method = frame["method"].as_str().unwrap_or_default();
        let thread = frame["params"]["threadId"].as_str().map(str::to_owned);
        if matches!(
            method,
            "thread/start" | "thread/resume" | "thread/fork" | "turn/start"
        ) {
            self.starts.insert(
                frame["id"].to_string(),
                if method == "turn/start" {
                    thread.clone()
                } else {
                    None
                },
            );
        }
        if let Some(thread) = thread {
            if method == "thread/unsubscribe" {
                let id = frame["id"].to_string();
                self.closing.insert(id.clone());
                self.unsubscribes.insert(id, thread);
            } else if matches!(method, "turn/start" | "thread/shellCommand" | "thread/resume") {
                self.threads.entry(thread).or_default();
            }
        }
        // The timeout log must distinguish polling from a blocked prompt.
        // Only return fixed labels, never log arbitrary methods or parameters.
        match method {
            "thread/read" => "thread/read",
            "thread/turns/list" => "thread/turns/list",
            "thread/backgroundTerminals/list" => "thread/backgroundTerminals/list",
            "thread/list" => "thread/list",
            "thread/resume" => "thread/resume",
            "turn/start" => "turn/start",
            "turn/steer" => "turn/steer",
            "turn/interrupt" => "turn/interrupt",
            "$/cancelRequest" => "$/cancelRequest",
            _ => "other",
        }
    }

    /// Quick substring check so high-frequency streaming deltas bypass JSON
    /// parsing and process-lock contention completely.
    fn line_has_ownership_signal(line: &str) -> bool {
        line.contains("\"account/updated\"")
            || line.contains("\"thread/started\"")
            || line.contains("\"thread/closed\"")
            || line.contains("\"turn/started\"")
            || line.contains("\"turn/completed\"")
            || line.contains("\"collabAgentToolCall\"")
            || line.contains("\"collabToolCall\"")
    }

    fn line_might_affect_ownership(line: &str) -> bool {
        line.contains("\"id\"") || Self::line_has_ownership_signal(line)
    }

    /// Update ownership and report account changes from the same parse. Large
    /// transcript responses should not be deserialized again just to inspect
    /// their top-level method.
    fn received(&mut self, line: &str) -> bool {
        let awaiting_reply =
            !self.closing.is_empty() || !self.unsubscribes.is_empty() || !self.starts.is_empty();
        if !(awaiting_reply && line.contains("\"id\"")) && !Self::line_has_ownership_signal(line) {
            return false;
        }
        let Ok(frame) = serde_json::from_str::<serde_json::Value>(line) else {
            return false;
        };
        let account_updated = frame["method"] == "account/updated";
        if let Some(id) = frame.get("id") {
            let key = id.to_string();
            self.closing.remove(&key);
            if let Some(thread) = self.unsubscribes.remove(&key) {
                if frame.get("error").is_none() {
                    self.threads.remove(&thread);
                }
            }
            if let Some(start) = self.starts.remove(&key) {
                if let Some(thread) = frame["result"]["thread"]["id"].as_str() {
                    let turn = self.threads.entry(thread.to_owned()).or_default();
                    // A late resume snapshot must not replace a live turn notification.
                    if turn.is_none() {
                        *turn = resumed_turn(&frame["result"]).map(str::to_owned);
                    }
                } else if let (Some(thread), Some(turn)) =
                    (start, frame["result"]["turn"]["id"].as_str())
                {
                    if let Some(active) = self.threads.get_mut(&thread) {
                        *active = Some(turn.to_owned());
                    }
                }
            }
            return account_updated;
        }
        let method = frame["method"].as_str().unwrap_or_default();
        let params = &frame["params"];
        if method == "thread/started" {
            if let (Some(parent), Some(child)) = (
                params["thread"]["parentThreadId"].as_str(),
                params["thread"]["id"].as_str(),
            ) {
                if self.threads.contains_key(parent) {
                    self.threads.entry(child.to_owned()).or_default();
                }
            }
        }
        if let Some(thread) = params["threadId"].as_str() {
            if self.threads.contains_key(thread)
                && matches!(
                    params["item"]["type"].as_str(),
                    Some("collabAgentToolCall" | "collabToolCall")
                )
            {
                if let Some(children) = params["item"]["receiverThreadIds"].as_array() {
                    for child in children.iter().filter_map(|child| child.as_str()) {
                        self.threads.entry(child.to_owned()).or_default();
                    }
                }
            }
            if method == "thread/closed" {
                self.threads.remove(thread);
            } else if let Some(turn) = self.threads.get_mut(thread) {
                if method == "turn/started" {
                    *turn = params["turn"]["id"].as_str().map(str::to_owned);
                }
                if method == "turn/completed" {
                    *turn = None;
                }
            }
        }
        account_updated
    }

    fn shutdown_requests(&self) -> Vec<serde_json::Value> {
        let mut requests = Vec::new();
        for (thread, turn) in &self.threads {
            requests.push(serde_json::json!({"method":"thread/goal/set","params":{"threadId":thread,"status":"paused"}}));
            if let Some(turn) = turn {
                requests.push(serde_json::json!({"method":"turn/interrupt","params":{"threadId":thread,"turnId":turn}}));
            }
            requests.push(serde_json::json!({"method":"thread/backgroundTerminals/clean","params":{"threadId":thread}}));
            requests.push(
                serde_json::json!({"method":"thread/unsubscribe","params":{"threadId":thread}}),
            );
        }
        for (index, request) in requests.iter_mut().enumerate() {
            request["id"] = serde_json::json!(format!("duckweed-shutdown-{index}"));
        }
        requests
    }
}

enum ProcessInput {
    JsonLines(ChildStdin),
    Codex(tungstenite::WebSocket<crate::codex_transport::ProxyWriter>),
}

impl ProcessInput {
    fn send(&mut self, line: &str) -> Result<(), String> {
        match self {
            Self::JsonLines(stdin) => {
                stdin.write_all(line.as_bytes()).map_err(err)?;
                stdin.write_all(b"\n").map_err(err)?;
                stdin.flush().map_err(err)
            }
            Self::Codex(writer) => crate::codex_transport::send(writer, line),
        }
    }
}

#[derive(Default)]
struct AgentProcInner {
    processes: Mutex<HashMap<String, Arc<Mutex<Process>>>>,
    approval_policy: Mutex<ApprovalPolicy>,
    protocol_frames: AtomicU64,
    protocol_bytes: AtomicU64,
}

#[derive(Clone, Default)]
pub struct AgentProcManager {
    inner: Arc<AgentProcInner>,
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

impl AgentProcManager {
    pub fn set_automatic_approval(&self, setting: &serde_json::Value) {
        self.inner.approval_policy.lock().unwrap().set(setting);
    }

    /// Native timers and pipe writes remain live when WebView2 throttles or
    /// suspends the renderer. Every process, including later launches, shares policy.
    pub fn start_approval_monitor(&self) {
        let weak = Arc::downgrade(&self.inner);
        tauri::async_runtime::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_millis(100)).await;
                let Some(inner) = weak.upgrade() else {
                    break;
                };
                let handles = inner
                    .processes
                    .lock()
                    .unwrap()
                    .values()
                    .cloned()
                    .collect::<Vec<_>>();
                for handle in handles {
                    let approvals = handle.lock().unwrap().approvals.clone();
                    let due = {
                        let policy = inner.approval_policy.lock().unwrap();
                        let due = approvals.lock().unwrap().due(&policy, Instant::now());
                        due
                    };
                    for decision in due {
                        let handle = handle.clone();
                        let inner = inner.clone();
                        tauri::async_runtime::spawn(crate::memory::blocking(move || {
                            let (stdin, approvals, channel) = {
                                let process = handle.lock().unwrap();
                                (
                                    process.stdin.clone(),
                                    process.approvals.clone(),
                                    process.channel.clone(),
                                )
                            };
                            let Some(stdin) = stdin else {
                                return;
                            };
                            let mut input = stdin.lock().unwrap();
                            // Recheck after waiting for another writer. Stop, expiry,
                            // disabling or a manual response may have won meanwhile.
                            {
                                let policy = inner.approval_policy.lock().unwrap();
                                if !approvals.lock().unwrap().claim(
                                    &decision.key,
                                    &policy,
                                    Instant::now(),
                                ) {
                                    return;
                                }
                            }
                            let result = input.send(&decision.reply.to_string());
                            drop(input);
                            match result {
                                Ok(()) => {
                                    let _ = channel.lock().unwrap().send(AgentFrame::AutomaticApproval {
                                        permission_id: decision.permission_id,
                                        option_id: decision.option_id,
                                    });
                                }
                                Err(error) => {
                                    let _ = channel.lock().unwrap().send(AgentFrame::Stderr {
                                        line: format!(
                                            "Automatic approval could not reach the agent: {error}"
                                        ),
                                    });
                                }
                            }
                        }));
                    }
                }
            }
        });
    }
    pub fn synchronize_codex_auth(&self, id: &str, signed_in: bool) -> Result<String, String> {
        let service = self
            .get(id)
            .and_then(|process| process.lock().unwrap().service.clone());
        let Some(service) = service else {
            return Ok("unchanged".into());
        };
        crate::codex_transport::synchronize(&service, signed_in, || {
            for process in self.inner.processes.lock().unwrap().values() {
                let mut process = process.lock().unwrap();
                if process
                    .service
                    .as_ref()
                    .is_some_and(|other| other.home == service.home)
                {
                    process.reconnect_on_exit = true;
                    if let Some(service) = &process.service {
                        service.reconnecting.store(true, Ordering::Relaxed);
                    }
                }
            }
        })
        .map(str::to_owned)
    }
    pub fn interrupt_codex(&self, id: &str) -> Result<(), String> {
        let handle = self.get(id).ok_or_else(|| format!("no agent process `{id}`"))?;
        let (service, threads) = {
            let process = handle.lock().unwrap();
            (process.service.clone(), process.ownership.threads.iter()
                .map(|(thread, turn)| (thread.clone(), turn.clone())).collect::<Vec<_>>())
        };
        match service {
            Some(service) => crate::codex_transport::interrupt_threads(&service, &threads),
            // A private app-server has no shared work to preserve. Killing its
            // process tree is the backstop when the protocol stops answering.
            None => self.stop(id),
        }
    }

    pub fn set_runtime_roots(&self, id: &str, pids: Vec<u32>) {
        if let Some(process) = self.get(id) {
            process.lock().unwrap().runtime_roots =
                pids.into_iter().filter(|pid| *pid > 0).take(256).collect();
        }
    }
    fn get(&self, id: &str) -> Option<Arc<Mutex<Process>>> {
        self.inner.processes.lock().unwrap().get(id).cloned()
    }

    /// `None` when no process is registered under `id` at all.
    pub fn health(&self, id: &str) -> Option<AgentHealth> {
        let handle = self.get(id)?;
        let (exit, written) = {
            let process = handle.lock().unwrap();
            let written = process.writes.lock().unwrap().written;
            (process.exit, written)
        };
        Some(match exit {
            Some((code, reconnect)) => AgentHealth { exited: true, code, reconnect, written },
            None => AgentHealth { exited: false, code: None, reconnect: false, written },
        })
    }

    /// The stall watcher must not wait on the very locks it is diagnosing.
    pub fn diagnostics(&self, only: Option<&str>) -> serde_json::Value {
        use serde_json::json;
        let Ok(processes) = self.inner.processes.try_lock() else {
            return json!({"registryBusy": true});
        };
        let mut rows = serde_json::Map::new();
        for (id, handle) in processes.iter() {
            if only.is_some_and(|target| target != id) { continue; }
            let Ok(process) = handle.try_lock() else {
                rows.insert(id.clone(), json!({"processBusy": true}));
                continue;
            };
            let mut row = json!({"pid": process.pid, "exited": process.exit.is_some()});
            if let Ok(progress) = process.writes.try_lock() {
                row["written"] = json!(progress.written);
                if let Some((ticket, since, stage)) = progress.latest {
                    row["latestTicket"] = json!(ticket);
                    row["writeStage"] = json!(stage);
                    row["writeOperation"] = json!(progress.operation);
                    row["writeBytes"] = json!(progress.bytes);
                    row["writeAgeMs"] = json!(since.elapsed().as_millis());
                }
            }
            if let Ok(delivery) = process.channel.try_lock() {
                row["nativeSequence"] = json!(delivery.sequence);
                row["replayAfter"] = json!(delivery.replay_after);
                row["attached"] = json!(delivery.channel.is_some());
            } else {
                row["deliveryBusy"] = json!(true);
            }
            rows.insert(id.clone(), row);
        }
        serde_json::Value::Object(rows)
    }

    /// Number of coding-agent sessions currently owned by the custom UI.
    pub fn open_count(&self) -> usize {
        self.inner.processes.lock().unwrap().len()
    }

    /// Terminal ids with an agent process that has not exited.
    ///
    /// Used at boot so a WebView reload immediately reattaches surviving
    /// processes while a cold launch leaves idle background threads suspended.
    pub fn live_ids(&self) -> Vec<String> {
        self.inner
            .processes
            .lock()
            .unwrap()
            .iter()
            .filter_map(|(id, process)| process.lock().unwrap().exit.is_none().then(|| id.clone()))
            .collect()
    }

    /// Aggregate protocol traffic since this Duckweed process started.
    /// Content is deliberately not retained; crash diagnostics only need the
    /// volume that preceded a renderer failure.
    #[cfg(windows)]
    pub fn traffic_totals(&self) -> (u64, u64) {
        (
            self.inner.protocol_frames.load(Ordering::Relaxed),
            self.inner.protocol_bytes.load(Ordering::Relaxed),
        )
    }

    /// Append one protocol line to the agent's stdin.
    ///
    /// The newline is added here so callers cannot half-frame a message: every
    /// protocol we speak treats a line break as the message boundary.
    ///
    /// `ticket` is the renderer's id for this write. It is recorded once the
    /// line is on its way, so a write whose IPC reply was lost or delayed can
    /// still be told apart from one the agent never accepted.
    pub fn send(&self, id: &str, line: &str, ticket: Option<u64>) -> Result<(), String> {
        let handle = self
            .get(id)
            .ok_or_else(|| format!("no agent process `{id}`"))?;
        let (stdin, approvals, writes) = {
            let process = handle.lock().unwrap();
            let stdin = process.stdin.clone()
                .ok_or_else(|| format!("agent process `{id}` has no stdin"))?;
            (stdin, process.approvals.clone(), process.writes.clone())
        };
        let mark = |stage| {
            if let Some(ticket) = ticket { writes.lock().unwrap().mark(ticket, stage); }
        };
        mark("approval_queue");
        // Never wait on approvals under the process lock needed by health and Stop.
        if !approvals.lock().unwrap().outgoing(line) {
            mark("delivered");
            return Ok(());
        }
        mark("ownership");
        // Register before writing: a fast reply can beat the write's return.
        let operation = {
            let mut process = handle.lock().unwrap();
            if process.service.is_some() { process.ownership.sent(line) } else { "stdin" }
        };
        if let Some(ticket) = ticket {
            let mut progress = writes.lock().unwrap();
            if progress.latest.is_some_and(|(current, _, _)| current == ticket) {
                progress.operation = Some(operation);
                progress.bytes = line.len();
            }
        }
        // A full stdin pipe must never hold the process lock. The stdout reader
        // needs that lock to deliver replies, and Stop needs it to kill a wedged
        // proxy. Holding it across write_all creates a duplex pipe deadlock.
        mark("input_lock");
        let mut input = stdin.lock().unwrap();
        mark(match *input {
            ProcessInput::Codex(_) => "codex_socket",
            ProcessInput::JsonLines(_) => "stdin_pipe",
        });
        input.send(line).map_err(|error| {
            mark("failed");
            if matches!(*input, ProcessInput::Codex(_)) {
                format!("duckweed_connection_closed: {error}")
            } else {
                error
            }
        })?;
        mark("delivered");
        Ok(())
    }

    /// Close the agent's stdin without killing it.
    ///
    /// Claude's `--print` mode ends a session on EOF rather than on a control
    /// message, so this is a graceful stop rather than a kill.
    pub fn close_stdin(&self, id: &str) -> Result<(), String> {
        let Some(handle) = self.get(id) else {
            return Ok(());
        };
        handle.lock().unwrap().stdin.take();
        Ok(())
    }

    pub fn stop(&self, id: &str) -> Result<(), String> {
        let handle = match self.inner.processes.lock().unwrap().remove(id) {
            Some(process) => process,
            // Stopping an agent that already exited is how every teardown path
            // ends; it is not an error.
            None => return Ok(()),
        };
        Self::stop_handle(handle, false)
    }

    /// Detach `id` immediately and tear down its process tree off the caller's
    /// path so switching providers never waits on graceful shutdown or `taskkill`.
    pub fn stop_detached(&self, id: &str, preserve_codex_work: bool) -> Result<(), String> {
        let Some(handle) = self.inner.processes.lock().unwrap().remove(id) else {
            return Ok(());
        };
        let background = Arc::clone(&handle);
        let spawned = thread::Builder::new()
            .name("agent-proc-stop".into())
            .spawn(move || {
                let _ = Self::stop_handle(background, preserve_codex_work);
            });
        if spawned.is_err() {
            return Self::stop_handle(handle, preserve_codex_work);
        }
        Ok(())
    }

    /// Finish stopping a process already removed from the registry.
    fn stop_handle(handle: Arc<Mutex<Process>>, preserve_codex_work: bool) -> Result<(), String> {
        // A concurrent approval decision must not delay the kill below.
        let approvals = handle.lock().unwrap().approvals.clone();
        let cleared = approvals.try_lock().map(|mut queue| queue.clear()).is_ok();
        if !cleared {
            // Rare contention. Clear as soon as the reader lets go. Without
            // memory for a thread, the waiter clears it once the agent is gone.
            let _ = thread::Builder::new().spawn(move || approvals.lock().unwrap().clear());
        }
        let (stdin, requests, service, threads) = {
            let mut process = handle.lock().unwrap();
            if preserve_codex_work && process.service.is_some() {
                process.stdin.take();
                if let Some(pid) = process.pid { kill_tree(pid); }
                let _ = process.child.kill();
                return Ok(());
            }
            let requests = process.ownership.shutdown_requests();
            for frame in &requests {
                process.ownership.closing.insert(frame["id"].to_string());
            }
            let threads = process.ownership.threads.iter()
                .map(|(thread, turn)| (thread.clone(), turn.clone())).collect::<Vec<_>>();
            (process.stdin.take(), requests, process.service.clone(), threads)
        };
        // Cleanup also runs after the WebView disappears. Bound even the write
        // itself, not just the response wait, so backpressure cannot trap Stop.
        // Nor does it wait for memory: ending the agent is what gives it back.
        let (done, wait) = mpsc::channel();
        if let Some(stdin) = stdin {
            let _ = thread::Builder::new().spawn(move || {
                let mut input = stdin.lock().unwrap();
                for frame in requests {
                    if input.send(&frame.to_string()).is_err() { break; }
                }
                let _ = done.send(());
            });
        }
        let deadline = Instant::now() + Duration::from_millis(250);
        let _ = wait.recv_timeout(deadline.saturating_duration_since(Instant::now()));
        while !handle.lock().unwrap().ownership.closing.is_empty() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(5));
        }
        let mut process = handle.lock().unwrap();
        let cleanup_unconfirmed = !process.ownership.closing.is_empty();
        if let Some(pid) = process.pid {
            kill_tree(pid);
        }
        let _ = process.child.kill();
        drop(process);
        if cleanup_unconfirmed {
            if let Some(service) = service {
                return crate::codex_transport::interrupt_threads(&service, &threads);
            }
        }
        Ok(())
    }

    /// A renderer failure is not a user Stop. Shared-service work must remain
    /// live while the new document reconnects to its original conversations.
    #[cfg(any(windows, test))]
    pub fn recover_renderer(&self) {
        let ids: Vec<String> = self.inner.processes.lock().unwrap().keys().cloned().collect();
        let mut stale = Vec::new();
        for id in ids {
            let Some(handle) = self.get(&id) else { continue; };
            let delivery = handle.lock().unwrap().channel.clone();
            let mut delivery = delivery.lock().unwrap();
            if delivery.replayable {
                delivery.channel = None;
                delivery.pending.clear();
                delivery.pending_bytes = 0;
            } else {
                stale.push(id);
            }
        }
        // Free ids before the document reloads. Kill the old process trees
        // separately so reload can start replacements immediately: `taskkill` can take seconds, or never
        // return, on a machine that is already out of memory.
        let handles: Vec<_> = {
            let mut processes = self.inner.processes.lock().unwrap();
            stale.iter().filter_map(|id| processes.remove(id)).collect()
        };
        if handles.is_empty() { return; }
        let cleanup = thread::Builder::new().name("agent-renderer-recovery".into()).spawn(move || {
            for handle in handles {
                let _ = Self::stop_handle(handle, true);
            }
        });
        if let Err(error) = cleanup {
            eprintln!("duckweed: could not clean up agents after a renderer failure: {error}");
        }
    }

    /// Frames become dispensable only after their matching adapter state is on disk.
    pub fn checkpoint_saved(&self, id: &str, instance_id: &str, sequence: u64) {
        if let Some(handle) = self.get(id) {
            let delivery = handle.lock().unwrap().channel.clone();
            // Pruning is optional. A later checkpoint catches up and the replay
            // buffer is bounded independently. Never hold up all settings saves.
            let Ok(mut delivery) = delivery.try_lock() else { return };
            if delivery.instance_id.as_deref() == Some(instance_id) { delivery.checkpoint_saved(sequence); }
        }
    }

    /// Newest frame produced for a replayable renderer. A renderer that stays
    /// behind it is not receiving its channel and must reattach.
    pub fn sequence(&self, id: &str, instance_id: &str) -> Option<u64> {
        let handle = self.get(id)?;
        let delivery = handle.lock().unwrap().channel.clone();
        // A periodic poll can skip a busy delivery instead of accumulating
        // one more waiting native worker every four seconds.
        let delivery = delivery.try_lock().ok()?;
        (delivery.instance_id.as_deref() == Some(instance_id)).then_some(delivery.sequence)
    }

    /// Atomically replace a lost renderer channel and replay only newer frames.
    pub fn attach(&self, id: &str, instance_id: &str, sequence: u64, channel: Channel<AgentFrame>) -> Result<bool, String> {
        let Some(handle) = self.get(id) else { return Ok(false); };
        let delivery = handle.lock().unwrap().channel.clone();
        let mut delivery = delivery.lock().unwrap();
        if delivery.instance_id.as_deref() != Some(instance_id) {
            return Err("This pane's live agent has changed. Its current process has been kept running.".into());
        }
        delivery.attach(sequence, channel)?;
        Ok(true)
    }

    pub fn stop_all(&self) {
        let ids: Vec<String> = self
            .inner
            .processes
            .lock()
            .unwrap()
            .keys()
            .cloned()
            .collect();
        for id in ids {
            let _ = self.stop(&id);
        }
    }

    /// Headless agent roots keyed by terminal id. An agent may open a preview
    /// server without involving the shell that remains underneath its UI.
    pub fn root_processes(&self) -> Vec<(String, u32)> {
        self.inner
            .processes
            .lock()
            .unwrap()
            .iter()
            .flat_map(|(id, process)| {
                let process = process.lock().unwrap();
                process
                    .pid
                    .into_iter()
                    .chain(process.runtime_roots.iter().copied())
                    .map(|pid| (id.clone(), pid))
                    .collect::<Vec<_>>()
            })
            .collect()
    }
}

/// Kill the agent and everything it started.
///
/// Every supported agent is a launcher: npm shims re-exec node, Codex spawns
/// sandboxed children, and ACP agents keep worker processes. Killing only the
/// process we hold leaves those running with an orphaned pipe.
pub(crate) fn kill_tree(pid: u32) {
    #[cfg(windows)]
    {
        let mut command = Command::new("taskkill");
        command.args(["/PID", &pid.to_string(), "/T", "/F"]);
        command.stdout(Stdio::null()).stderr(Stdio::null());
        hide_console(&mut command);
        let _ = command.status();
    }
    #[cfg(not(windows))]
    {
        // Negative pid targets the process group created in `spawn`.
        let _ = Command::new("kill")
            .args(["-TERM", &format!("-{pid}")])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

/// Ties process trees to the lifetime of this process.
///
/// `stop_all` only runs on a clean exit. When Duckweed crashes or is ended as
/// "not responding", its agents used to keep running with nobody reading them,
/// together with every shell and worker they had started. The next launch then
/// resumed the same conversations in new processes, so each crash doubled the
/// agents working on a session. Windows closes the job handle whenever this
/// process ends, however it ends, and that terminates every member.
#[cfg(windows)]
struct KillOnExitJob(usize);

#[cfg(windows)]
impl KillOnExitJob {
    fn new() -> Option<Self> {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::JobObjects::{
            CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                return None;
            }
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let configured = SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            if configured == 0 {
                CloseHandle(job);
                return None;
            }
            Some(Self(job as usize))
        }
    }

    /// Later descendants join automatically. Failure leaves the child untied,
    /// which is the previous behavior, so it is not an error.
    fn adopt(&self, child: &Child) {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;
        unsafe {
            AssignProcessToJobObject(self.0 as _, child.as_raw_handle() as _);
        }
    }
}

#[cfg(windows)]
impl Drop for KillOnExitJob {
    fn drop(&mut self) {
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(self.0 as _);
        }
    }
}

/// End `child` and its descendants when Duckweed itself goes away.
#[cfg(windows)]
pub(crate) fn kill_with_app(child: &Child) {
    static JOB: std::sync::OnceLock<Option<KillOnExitJob>> = std::sync::OnceLock::new();
    if let Some(job) = JOB.get_or_init(KillOnExitJob::new) {
        job.adopt(child);
    }
}

#[cfg(not(windows))]
pub(crate) fn kill_with_app(_child: &Child) {}

#[cfg(windows)]
pub(crate) fn hide_console(command: &mut Command) {
    use std::os::windows::process::CommandExt;
    /// CREATE_NO_WINDOW — an npm shim would otherwise flash a console window.
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    command.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(not(windows))]
pub(crate) fn hide_console(_command: &mut Command) {}

/// Every suffix Windows will treat as executable, most specific first.
#[cfg(windows)]
fn path_extensions() -> Vec<String> {
    std::env::var("PATHEXT")
        .unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into())
        .split(';')
        .map(str::trim)
        .filter(|ext| ext.starts_with('.') && ext.len() > 1)
        .map(|ext| ext.to_ascii_lowercase())
        .collect()
}

/// Find `name` the way a shell would: an explicit path as given, otherwise the
/// first PATH entry that holds it.
pub fn resolve_program(name: &str) -> Option<PathBuf> {
    let candidate = Path::new(name);
    if candidate.components().count() > 1 {
        return resolve_direct(candidate);
    }

    let paths = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&paths) {
        if let Some(found) = resolve_direct(&dir.join(name)) {
            return Some(found);
        }
    }
    None
}

/// Resolve one concrete path, trying PATHEXT variants on Windows.
///
/// The extension variants are tried *before* the bare name, because npm
/// installs both: `…\npm\claude` is a POSIX shell script that Windows cannot
/// execute, and `…\npm\claude.cmd` beside it is the one that works. Preferring
/// the bare file finds a real file that then fails to spawn.
fn resolve_direct(candidate: &Path) -> Option<PathBuf> {
    #[cfg(windows)]
    {
        use std::ffi::OsString;
        for ext in path_extensions() {
            let mut name = OsString::from(candidate.as_os_str());
            name.push(&ext);
            let with_ext = PathBuf::from(name);
            if with_ext.is_file() {
                return Some(with_ext);
            }
        }
    }
    if candidate.is_file() {
        return Some(candidate.to_path_buf());
    }
    None
}

/// Which of the requested executables exist on this machine.
///
/// A PATH lookup rather than a `--version` run: the answer decides whether
/// typing `claude` opens the custom UI, so it has to be cheap enough to ask on
/// every keystroke-completed command and must never start a process.
pub fn probe(names: Vec<String>) -> Vec<AgentAvailability> {
    names
        .into_iter()
        .map(|name| {
            let path = resolve_program(&name).map(|p| p.to_string_lossy().to_string());
            AgentAvailability { name, path }
        })
        .collect()
}

/// Refresh OpenCode's models.dev cache before its ACP session advertises the
/// model picker. Filtering the command to OpenRouter keeps its otherwise large
/// stdout small; `--refresh` still updates OpenCode's shared model cache first.
pub fn refresh_opencode_models() -> Result<(), String> {
    let resolved = resolve_program("opencode")
        .ok_or_else(|| "`opencode` was not found on PATH".to_string())?;
    let mut command = build_command(&resolved);
    command.args(["models", "openrouter", "--refresh"]);
    command
        .env("NO_COLOR", "1")
        .env("TERM", "dumb")
        .env("TERM_PROGRAM", "Duckweed")
        .env("TERM_PROGRAM_VERSION", env!("CARGO_PKG_VERSION"))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    hide_console(&mut command);

    let mut child = command
        .spawn()
        .map_err(|error| format!("failed to start `{}`: {error}", resolved.display()))?;
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        match child.try_wait().map_err(err)? {
            Some(status) if status.success() => return Ok(()),
            Some(status) => {
                return Err(format!(
                    "OpenCode model refresh exited with {}",
                    status
                        .code()
                        .map_or_else(|| "an error".into(), |code| code.to_string())
                ));
            }
            None if Instant::now() < deadline => thread::sleep(Duration::from_millis(100)),
            None => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("OpenCode model refresh timed out after 30 seconds".into());
            }
        }
    }
}

/// Build the command for `program`, routing Windows batch shims through cmd.
///
/// `claude`, `codex`, and `opencode` all install as `.cmd` shims on Windows,
/// and CreateProcess cannot execute those directly.
pub(crate) fn build_command(resolved: &Path) -> Command {
    #[cfg(windows)]
    {
        let batch = resolved
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"));
        if batch {
            let mut command = Command::new("cmd");
            command.arg("/d").arg("/c").arg(resolved);
            return command;
        }
    }
    Command::new(resolved)
}

/// Launch an agent and stream its protocol lines to the webview.
pub fn start(
    manager: &AgentProcManager,
    on_frame: Channel<AgentFrame>,
    id: String,
    options: AgentSpawnOptions,
) -> Result<AgentStarted, String> {
    if manager.inner.processes.lock().unwrap().contains_key(&id) {
        return Err(format!("agent process `{id}` already exists"));
    }

    let resolved = resolve_program(&options.program)
        .ok_or_else(|| format!("`{}` was not found on PATH", options.program))?;

    let claude_stream = options.args.windows(2).any(|pair| {
        pair[0] == "--output-format" && pair[1] == "stream-json"
    });
    let shared = crate::codex_transport::connect(&resolved, &options, MAX_CODEX_MESSAGE_BYTES)?;

    let mut command = build_command(&resolved);
    for arg in &options.args {
        command.arg(arg);
    }
    if let Some(cwd) = options
        .cwd
        .filter(|p| !p.is_empty() && Path::new(p).is_dir())
    {
        command.current_dir(cwd);
    }
    // Agents check these to decide whether they are attached to a terminal.
    // Saying "no colour, not a TTY" is what keeps ANSI escapes out of the JSON
    // some of them emit on stderr.
    command.env("NO_COLOR", "1");
    command.env("TERM", "dumb");
    command.env("TERM_PROGRAM", "Duckweed");
    command.env("TERM_PROGRAM_VERSION", env!("CARGO_PKG_VERSION"));
    if let Some(env) = options.env {
        for (key, value) in env {
            command.env(key, value);
        }
    }
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    hide_console(&mut command);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // Own process group, so `kill_tree` can reach the agent's children.
        command.process_group(0);
    }

    let (mut child, shared_reader, shared_writer, service) = match shared {
        Some(connection) => (
            connection.child,
            Some(connection.reader),
            Some(connection.writer),
            Some(connection.service),
        ),
        None => {
            let child = command
                .spawn()
                .map_err(|error| format!("failed to start `{}`: {error}", resolved.display()))?;
            // Not the shared Codex proxy above: its daemon owns work that is
            // meant to outlive this window.
            kill_with_app(&child);
            (child, None, None, None)
        }
    };
    let pid = Some(child.id());
    let stdin = shared_writer
        .map(ProcessInput::Codex)
        .or_else(|| child.stdin.take().map(ProcessInput::JsonLines))
        .map(|input| Arc::new(Mutex::new(input)));
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    manager.inner.processes.lock().unwrap().insert(
        id.clone(),
        Arc::new(Mutex::new(Process {
            stdin,
            child,
            pid,
            runtime_roots: Vec::new(),
            ownership: CodexOwnership::default(),
            service,
            reconnect_on_exit: false,
            approvals: Arc::new(Mutex::new(ApprovalQueue::default())),
            channel: Arc::new(Mutex::new(AgentDelivery::new(on_frame, options.renderer_recovery_id))),
            writes: Default::default(),
            exit: None,
        })),
    );

    if let Some(mut reader) = shared_reader {
        let process = manager.get(&id).ok_or("Codex proxy disappeared")?;
        let (channel, approvals) = {
            let guard = process.lock().unwrap();
            (guard.channel.clone(), guard.approvals.clone())
        };
        let metrics = Arc::clone(&manager.inner);
        std::thread::Builder::new()
            .name(format!("agent-codex-{id}"))
            .spawn(move || {
                loop {
                    let message = match reader.read() {
                        Ok(message) => message,
                        Err(error) => {
                            if !matches!(
                                error,
                                tungstenite::Error::ConnectionClosed
                                    | tungstenite::Error::AlreadyClosed
                            ) {
                                let _ = channel.lock().unwrap().send(AgentFrame::Stderr {
                                    line: format!("Codex service connection ended: {error}"),
                                });
                            }
                            break;
                        }
                    };
                    match message {
                        tungstenite::Message::Text(line) => {
                            let line = if line.len() <= MAX_LINE_BYTES {
                                line.to_string()
                            } else if let Some(compacted) =
                                crate::codex_transport::compact_oversized(&line, MAX_LINE_BYTES)
                            {
                                compacted
                            } else {
                                let _ = channel.lock().unwrap().send(AgentFrame::Stderr {
                                    line: format!(
                                        "Dropped a {} byte Codex message over the {MAX_LINE_BYTES} byte limit.",
                                        line.len()
                                    ),
                                });
                                if let Some(reply) =
                                    crate::codex_transport::oversized_reply(&line, MAX_LINE_BYTES)
                                {
                                    process.lock().unwrap().ownership.received(&reply);
                                    if AgentDelivery::send_queued(&channel, AgentFrame::Stdout { line: reply }).is_err() {
                                        break;
                                    }
                                }
                                continue;
                            };
                            if CodexOwnership::line_might_affect_ownership(&line) {
                                let mut process = process.lock().unwrap();
                                if process.ownership.received(&line) {
                                    if let Some(service) = &process.service {
                                        service.acknowledge();
                                    }
                                }
                            }
                            let bytes = line.len() as u64;
                            if deliver_stdout(&approvals, &channel, line).is_err() { break; }
                            metrics.protocol_frames.fetch_add(1, Ordering::Relaxed);
                            metrics.protocol_bytes.fetch_add(bytes, Ordering::Relaxed);
                        }
                        tungstenite::Message::Close(_) => break,
                        // Reading schedules protocol replies. Flush even when an
                        // idle service sends only a ping and no subsequent data.
                        tungstenite::Message::Ping(_) => {
                            if reader.flush().is_err() {
                                break;
                            }
                        }
                        _ => {}
                    }
                }
                if let Some(pid) = pid {
                    kill_tree(pid);
                }
            })
            .map_err(err)?;
    } else if let Some(stdout) = stdout {
        let process = manager.get(&id).ok_or("Agent process disappeared")?;
        let (channel, approvals) = {
            let guard = process.lock().unwrap();
            (guard.channel.clone(), guard.approvals.clone())
        };
        let metrics = Arc::clone(&manager.inner);
        let thread_id = id.clone();
        std::thread::Builder::new()
            .name(format!("agent-out-{thread_id}"))
            .spawn(move || {
                let mut reader = BufReader::with_capacity(64 * 1024, stdout);
                let mut buffer = Vec::new();
                loop {
                    match read_bounded_line(&mut reader, &mut buffer, MAX_LINE_BYTES) {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {
                            let mut line = trimmed_line(&buffer, MAX_LINE_BYTES);
                            if line.is_empty() || (claude_stream && !prepare_claude_frame(&mut line)) {
                                continue;
                            }
                            let bytes = line.len() as u64;
                            if deliver_stdout(&approvals, &channel, line).is_err() { break; }
                            metrics.protocol_frames.fetch_add(1, Ordering::Relaxed);
                            metrics.protocol_bytes.fetch_add(bytes, Ordering::Relaxed);
                        }
                    }
                }
            })
            .map_err(err)?;
    }

    if let Some(stderr) = stderr {
        let channel = manager.get(&id).ok_or("Agent process disappeared")?.lock().unwrap().channel.clone();
        let thread_id = id.clone();
        std::thread::Builder::new()
            .name(format!("agent-err-{thread_id}"))
            .spawn(move || {
                let mut reader = BufReader::new(stderr);
                let mut buffer = Vec::new();
                loop {
                    match read_bounded_line(&mut reader, &mut buffer, MAX_STDERR_LINE_BYTES) {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {
                            let line = trimmed_line(&buffer, MAX_STDERR_LINE_BYTES);
                            if line.is_empty() {
                                continue;
                            }
                            if AgentDelivery::send_queued(&channel, AgentFrame::Stderr { line }).is_err() {
                                break;
                            }
                        }
                    }
                }
            })
            .map_err(err)?;
    }

    // Waiter thread: the UI needs the exit to close the session, and reaping
    // the child here keeps a finished agent from lingering as a zombie.
    let processes = Arc::clone(&manager_handle(manager, &id).ok_or("agent process vanished")?);
    let wait_id = id.clone();
    let channel = processes.lock().unwrap().channel.clone();
    std::thread::Builder::new()
        .name(format!("agent-wait-{wait_id}"))
        .spawn(move || {
            let code = loop {
                let status = {
                    let mut process = processes.lock().unwrap();
                    process.child.try_wait()
                };
                match status {
                    Ok(Some(status)) => break status.code(),
                    Ok(None) => std::thread::sleep(std::time::Duration::from_millis(60)),
                    Err(_) => break None,
                }
            };
            let mut process = processes.lock().unwrap();
            process.stdin.take();
            let approvals = process.approvals.clone();
            // A proxy can exit during daemon maintenance or lose its local
            // connection while provider-owned work is still running.
            let reconnect = process.reconnect_on_exit || process.service.is_some();
            process.exit = Some((code, reconnect));
            drop(process);
            approvals.lock().unwrap().clear();
            let _ = channel.lock().unwrap().send(AgentFrame::Exit { code, reconnect });
        })
        .map_err(err)?;

    Ok(AgentStarted {
        program: resolved.to_string_lossy().to_string(),
        pid,
    })
}

/// Claude sends both partial tokens and the complete child message. The
/// adapter only uses block starts from child streams. Drop redundant deltas
/// before allocating replay entries, sequence numbers or WebView messages.
/// Keep malformed or unfamiliar envelopes intact for the adapter.
fn prepare_claude_frame(line: &mut String) -> bool {
    if !line.contains("\"parent_tool_use_id\"") {
        return true;
    }
    #[derive(Deserialize)]
    struct Envelope<'a> {
        #[serde(rename = "type")]
        kind: &'a str,
        parent_tool_use_id: Option<&'a str>,
        #[serde(borrow)]
        event: Option<Event<'a>>,
    }
    #[derive(Deserialize)]
    struct Event<'a> {
        #[serde(rename = "type")]
        kind: &'a str,
    }
    let Ok(frame) = serde_json::from_str::<Envelope>(line) else { return true };
    if frame.parent_tool_use_id.is_none_or(str::is_empty) {
        return true;
    }
    if frame.kind == "stream_event" {
        return !matches!(frame.event.map(|event| event.kind), Some(
            "content_block_delta" | "content_block_stop" | "message_start" |
            "message_delta" | "message_stop"
        ));
    }
    // Nested tool results use message.content. The provider also includes a
    // second, sometimes much larger, structured copy used only for root tools.
    if frame.kind == "user" && line.len() >= 4096 {
        if let Ok(mut fields) = serde_json::from_str::<HashMap<&str, &serde_json::value::RawValue>>(line) {
            if fields.contains_key("message") {
                let count = fields.len();
                for key in ["tool_use_result", "toolUseResult", "tool_result"] {
                    fields.remove(key);
                }
                if fields.len() != count {
                    if let Ok(compact) = serde_json::to_string(&fields) {
                        *line = compact;
                    }
                }
            }
        }
    }
    true
}

/// Publish the request before the monitor can publish its acknowledgement.
fn deliver_stdout(
    approvals: &Arc<Mutex<ApprovalQueue>>,
    channel: &Arc<Mutex<AgentDelivery>>,
    line: String,
) -> Result<(), tauri::Error> {
    // Order the request before its automatic response using the delivery lock.
    // Release the approval queue before channel.send can wait on the WebView.
    // Otherwise a stalled renderer also blocks stdin and every approval scan.
    AgentDelivery::queue_with(channel, AgentFrame::Stdout { line }, |frame| {
        if let AgentFrame::Stdout { line } = frame {
            approvals.lock().unwrap().observe(line);
        }
    })
}

fn manager_handle(manager: &AgentProcManager, id: &str) -> Option<Arc<Mutex<Process>>> {
    manager.inner.processes.lock().unwrap().get(id).cloned()
}

/// Read through one complete line while retaining at most `limit` bytes.
///
/// `BufRead::read_until` only lets callers truncate after the delimiter is
/// found, so a malformed or very large JSON response could allocate the whole
/// line first. Codex child hydration returns full transcripts on one JSONL
/// line, making that behavior especially costly when several children finish
/// together. This reader keeps the retained buffer bounded and drains the tail
/// in the `BufReader`'s fixed-size chunks.
fn read_bounded_line<R: BufRead>(
    reader: &mut R,
    buffer: &mut Vec<u8>,
    limit: usize,
) -> std::io::Result<usize> {
    buffer.clear();
    let mut total = 0usize;
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            return Ok(total);
        }
        let newline = available.iter().position(|byte| *byte == b'\n');
        let consumed = newline.map_or(available.len(), |index| index + 1);
        let retained = consumed.min(limit.saturating_sub(buffer.len()));
        buffer.extend_from_slice(&available[..retained]);
        reader.consume(consumed);
        total = total.saturating_add(consumed);
        if newline.is_some() {
            return Ok(total);
        }
    }
}

/// Decode one raw line, dropping the line terminator and any oversize tail.
fn trimmed_line(buffer: &[u8], limit: usize) -> String {
    let slice = &buffer[..buffer.len().min(limit)];
    String::from_utf8_lossy(slice).trim_end().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn agents_and_their_children_end_when_the_app_handle_closes() {
        let mut command = Command::new("cmd");
        // The shell stays as the parent of a second, long-lived process.
        command.args(["/d", "/c", "ping -n 60 127.0.0.1 >nul & exit"])
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        hide_console(&mut command);
        let mut child = command.spawn().unwrap();
        let pid = child.id();
        let job = KillOnExitJob::new().unwrap();
        job.adopt(&child);
        let descendant = || crate::process_tree::process_snapshot().into_iter()
            .find(|process| process.ppid == pid).map(|process| process.pid);
        let deadline = Instant::now() + Duration::from_secs(10);
        let grandchild = loop {
            if let Some(found) = descendant() { break found; }
            assert!(Instant::now() < deadline, "the shell never started its child");
            thread::sleep(Duration::from_millis(20));
        };
        // What Windows does to the handle when Duckweed crashes or is killed.
        drop(job);
        let deadline = Instant::now() + Duration::from_secs(10);
        while child.try_wait().unwrap().is_none()
            || crate::process_tree::process_snapshot().iter().any(|process| process.pid == grandchild)
        {
            if Instant::now() >= deadline { kill_tree(pid); panic!("the agent tree outlived the app"); }
            thread::sleep(Duration::from_millis(20));
        }
    }

    #[test]
    fn account_changes_are_reported_without_affecting_ownership() {
        let mut owner = CodexOwnership::default();
        assert!(owner.received(r#"{"method":"account/updated","params":{"authMode":"chatgpt"}}"#));
        assert!(!owner.received(r#"{"method":"account/rateLimits/updated","params":{}}"#));
        assert!(!owner.received("invalid json"));
        assert!(owner.threads.is_empty());
    }

    #[test]
    fn shared_shutdown_owns_only_subscribed_threads_and_their_children() {
        let mut owner = CodexOwnership::default();
        owner.sent(r#"{"id":1,"method":"thread/start","params":{}}"#);
        owner.received(r#"{"id":1,"result":{"thread":{"id":"ours"}}}"#);
        owner.sent(r#"{"id":2,"method":"thread/read","params":{"threadId":"foreign"}}"#);
        owner.received(r#"{"method":"turn/started","params":{"threadId":"foreign","turn":{"id":"foreign-turn"}}}"#);
        owner.received(
            r#"{"method":"turn/started","params":{"threadId":"ours","turn":{"id":"our-turn"}}}"#,
        );
        owner.received(r#"{"method":"item/started","params":{"threadId":"ours","item":{"type":"collabAgentToolCall","receiverThreadIds":["our-child"]}}}"#);
        let requests = owner.shutdown_requests();
        assert_eq!(requests.len(), 7);
        assert!(requests
            .iter()
            .all(|request| request["params"]["threadId"] != "foreign"));
        assert!(requests
            .iter()
            .any(|request| request["method"] == "turn/interrupt"
                && request["params"]["turnId"] == "our-turn"));
    }

    #[test]
    fn shutdown_keeps_threads_until_unsubscribe_is_acknowledged() {
        let mut owner = CodexOwnership::default();
        owner.sent(r#"{"id":1,"method":"turn/start","params":{"threadId":"ours"}}"#);
        owner.sent(r#"{"id":2,"method":"thread/unsubscribe","params":{"threadId":"ours"}}"#);
        assert!(!owner.shutdown_requests().is_empty());
        assert!(!owner.closing.is_empty());
        owner.received(r#"{"id":2,"error":{"code":-1}}"#);
        assert!(owner.closing.is_empty());
        assert!(!owner.shutdown_requests().is_empty());
        owner.sent(r#"{"id":3,"method":"thread/unsubscribe","params":{"threadId":"ours"}}"#);
        owner.received(r#"{"id":3,"result":{}}"#);
        assert!(owner.shutdown_requests().is_empty());
    }

    // A real pipe round-trip without a WebView, provider CLI, or API call.
    #[test]
    #[ignore]
    fn automatic_approval_helper() {
        let Some(path) = std::env::var_os("DUCKWEED_APPROVAL_HELPER_PATH") else { return; };
        let mut log = std::fs::File::create(path).unwrap();
        for id in ["first", "second"] {
            println!("{}", serde_json::json!({"type":"control_request","request_id":id,"request":{
                "subtype":"can_use_tool","tool_name":"Bash","input":{"command":format!("echo {id}")}}}));
        }
        std::io::stdout().flush().unwrap();
        for line in std::io::stdin().lock().lines().take(2) {
            writeln!(log, "{}", line.unwrap()).unwrap();
            log.flush().unwrap();
        }
    }

    #[test]
    fn native_automatic_approvals_run_without_renderer_for_existing_and_later_processes() {
        let root = std::env::temp_dir().join(format!("duckweed-approvals-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let manager = AgentProcManager::default();
        manager.start_approval_monitor();
        let start_fixture = |id: &str| {
            let path = root.join(format!("{id}.jsonl"));
            let env = HashMap::from([("DUCKWEED_APPROVAL_HELPER_PATH".into(), path.to_string_lossy().into_owned())]);
            start(&manager, Channel::new(|_| Ok(())), id.into(), AgentSpawnOptions {
                program: std::env::current_exe().unwrap().to_string_lossy().into_owned(),
                renderer_recovery_id: None, args: vec!["--exact".into(), "agent_proc::tests::automatic_approval_helper".into(),
                    "--ignored".into(), "--nocapture".into()], cwd: None, env: Some(env),
            }).unwrap();
            path
        };
        let existing = start_fixture("existing");
        let timeout = Instant::now() + Duration::from_secs(5);
        loop {
            let count = manager.get("existing").unwrap().lock().unwrap().approvals.lock().unwrap().pending_count();
            if count == 2 { break; }
            assert!(Instant::now() < timeout, "fixture never delivered its permission requests");
            thread::sleep(Duration::from_millis(10));
        }
        assert!(std::fs::read_to_string(&existing).unwrap().is_empty());
        manager.set_automatic_approval(&serde_json::json!("until-disabled"));
        let later = start_fixture("later");
        let timeout = Instant::now() + Duration::from_secs(8);
        loop {
            let done = [&existing, &later].iter().all(|path|
                std::fs::read_to_string(path).unwrap_or_default().lines().count() == 2);
            if done { break; }
            if Instant::now() >= timeout {
                let _ = manager.stop_all();
                panic!("native approvals stalled without a renderer");
            }
            thread::sleep(Duration::from_millis(20));
        }
        for path in [&existing, &later] {
            let replies = std::fs::read_to_string(path).unwrap();
            for line in replies.lines() {
                let frame: serde_json::Value = serde_json::from_str(line).unwrap();
                assert_eq!(frame["response"]["response"]["behavior"], "allow");
                let id = frame["response"]["request_id"].as_str().unwrap();
                assert_eq!(frame["response"]["response"]["updatedInput"]["command"], format!("echo {id}"));
            }
        }
        manager.stop_all();
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn renderer_recovery_reattaches_the_same_local_process_and_replays_missed_output() {
        let manager = AgentProcManager::default();
        let (old_tx, old_rx) = mpsc::channel();
        let started = start(&manager, Channel::new(move |body| { old_tx.send(body).unwrap(); Ok(()) }),
            "live-recovery".into(), AgentSpawnOptions {
                program: std::env::current_exe().unwrap().to_string_lossy().into_owned(),
                renderer_recovery_id: Some("local-fixture".into()),
                args: vec!["--exact".into(), "agent_proc::tests::backpressure_helper".into(), "--ignored".into(), "--nocapture".into()],
                cwd: None, env: Some(HashMap::from([("DUCKWEED_BACKPRESSURE_HELPER".into(), "1".into())])),
            }).unwrap();
        let checkpoint = loop {
            let tauri::ipc::InvokeResponseBody::Json(raw) = old_rx.recv_timeout(Duration::from_secs(3)).unwrap() else { panic!("expected JSON"); };
            let frame: serde_json::Value = serde_json::from_str(&raw).unwrap();
            if frame["frame"]["line"].as_str().is_some_and(|line| line.contains("ready")) {
                break frame["sequence"].as_u64().unwrap();
            }
        };
        manager.recover_renderer();
        let handle = manager.get("live-recovery").expect("renderer failure removed the local process");
        assert_eq!(handle.lock().unwrap().pid, started.pid);
        assert!(handle.lock().unwrap().child.try_wait().unwrap().is_none());
        let delivery = handle.lock().unwrap().channel.clone();
        let deadline = Instant::now() + Duration::from_secs(3);
        while !delivery.lock().unwrap().frames.iter().any(|(_, frame, _)| matches!(frame, AgentFrame::Stdout { line } if line.contains("alive"))) {
            if Instant::now() >= deadline { manager.stop_all(); panic!("the agent stopped producing output while detached"); }
            thread::sleep(Duration::from_millis(10));
        }
        // A checkpoint from an earlier process in the same pane cannot bind
        // to this one or discard the output needed by its actual renderer.
        assert!(manager.attach("live-recovery", "other-process", checkpoint, Channel::new(|_| Ok(()))).is_err());
        let busy = delivery.lock().unwrap();
        let latest = busy.sequence;
        let (tx, rx) = mpsc::channel();
        let probe = manager.clone();
        let check = thread::spawn(move || {
            probe.checkpoint_saved("live-recovery", "local-fixture", checkpoint);
            let sequence = probe.sequence("live-recovery", "local-fixture");
            let snapshot = probe.diagnostics(Some("live-recovery"));
            let _ = tx.send((sequence, snapshot));
        });
        let sampled = rx.recv_timeout(Duration::from_secs(2));
        drop(busy);
        check.join().unwrap();
        let (sequence, snapshot) = sampled.expect("a busy channel held up checkpointing");
        assert_eq!(sequence, None);
        assert_eq!(snapshot["live-recovery"]["deliveryBusy"], true);
        // The renderer compares this cursor with its own to detect a silent channel.
        assert!(manager.sequence("live-recovery", "local-fixture").is_some_and(|sequence| sequence >= latest && sequence > checkpoint));
        assert_eq!(manager.sequence("live-recovery", "other-process"), None);
        manager.checkpoint_saved("live-recovery", "other-process", latest);
        let (new_tx, new_rx) = mpsc::channel();
        assert!(manager.attach("live-recovery", "local-fixture", checkpoint, Channel::new(move |body| { let _ = new_tx.send(body); Ok(()) })).unwrap());
        let mut replayed = Vec::new();
        while let Ok(tauri::ipc::InvokeResponseBody::Json(raw)) = new_rx.try_recv() {
            let batch = serde_json::from_str::<serde_json::Value>(&raw).unwrap();
            assert_eq!(batch["kind"], "batch");
            replayed.extend(batch["frames"].as_array().unwrap().iter().cloned());
        }
        assert!(replayed.iter().all(|frame| frame["sequence"].as_u64().unwrap() > checkpoint));
        assert!(replayed.iter().any(|frame| frame["frame"]["line"].as_str().is_some_and(|line| line.contains("alive"))));
        manager.stop_all();
    }

    #[test]
    fn persisted_checkpoints_release_old_replay_frames_without_losing_new_output() {
        let mut delivery = AgentDelivery::new(Channel::new(|_| Ok(())), Some("fixture".into()));
        delivery.send(AgentFrame::Stdout { line: "saved".into() }).unwrap();
        delivery.send(AgentFrame::Stdout { line: "new".into() }).unwrap();
        delivery.checkpoint_saved(1);
        assert_eq!(delivery.frames.len(), 1);
        assert_eq!(delivery.frames.front().unwrap().0, 2);
        assert!(delivery.attach(1, Channel::new(|_| Ok(()))).is_ok());
        delivery.checkpoint_saved(2);
        assert_eq!(delivery.bytes, 0);
        assert!(delivery.frames.is_empty());
        assert!(delivery.attach(1, Channel::new(|_| Ok(()))).is_err());
        assert!(delivery.attach(2, Channel::new(|_| Ok(()))).is_ok());
        delivery.checkpoint_saved(100);
        assert_eq!(delivery.replay_after, 2);
    }

    #[test]
    fn renderer_replay_is_bounded_and_rejects_a_gap_without_discarding_the_process() {
        let mut delivery = AgentDelivery::new(Channel::new(|_| Ok(())), Some("fixture".into()));
        delivery.channel = None;
        for _ in 0..20 { delivery.send(AgentFrame::Stdout { line: "x".repeat(1024 * 1024) }).unwrap(); }
        assert!(delivery.bytes <= MAX_REPLAY_BYTES);
        assert!(delivery.attach(0, Channel::new(|_| Ok(()))).is_err());
        assert!(delivery.channel.is_none());
        let latest = delivery.sequence;
        assert!(delivery.attach(latest, Channel::new(|_| Ok(()))).is_ok());
        assert!(delivery.attach(latest + 1, Channel::new(|_| Ok(()))).is_err());
        for _ in 0..MAX_REPLAY_FRAMES + 1 { delivery.send(AgentFrame::Stderr { line: "x".into() }).unwrap(); }
        assert!(delivery.frames.len() <= MAX_REPLAY_FRAMES);
    }

    // Run only as the child of the backpressure test. No Codex or inference.
    #[test]
    #[ignore]
    fn backpressure_helper() {
        if std::env::var_os("DUCKWEED_BACKPRESSURE_HELPER").is_none() { return; }
        println!("ready");
        std::io::stdout().flush().unwrap();
        thread::sleep(Duration::from_millis(150));
        println!("alive");
        std::io::stdout().flush().unwrap();
        // Deliberately never read stdin, simulating a blocked agent/proxy.
        thread::sleep(Duration::from_secs(30));
    }

    // An isolated pipe reader records shutdown requests without launching Codex.
    #[test]
    #[ignore]
    fn shutdown_helper() {
        let Some(path) = std::env::var_os("DUCKWEED_SHUTDOWN_HELPER_PATH") else { return; };
        let mut log = std::fs::File::create(path).unwrap();
        println!("ready");
        std::io::stdout().flush().unwrap();
        for line in std::io::stdin().lock().lines() {
            writeln!(log, "{}", line.unwrap()).unwrap();
            log.flush().unwrap();
        }
    }

    #[test]
    fn renderer_recovery_and_disconnect_preserve_shared_work_but_stop_still_cleans_it() {
        let root = std::env::temp_dir().join(format!("duckweed-disconnect-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        for mode in ["disconnect", "renderer", "stop"] {
            let preserve = mode != "stop";
            let path = root.join(format!("shutdown-{mode}.jsonl"));
            let mut command = Command::new(std::env::current_exe().unwrap());
            command.args(["--exact", "agent_proc::tests::shutdown_helper", "--ignored", "--nocapture"])
                .env("DUCKWEED_SHUTDOWN_HELPER_PATH", &path)
                .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
            hide_console(&mut command);
            #[cfg(unix)]
            {
                use std::os::unix::process::CommandExt;
                command.process_group(0);
            }
            let mut child = command.spawn().unwrap();
            let pid = child.id();
            let mut output = BufReader::new(child.stdout.take().unwrap());
            let mut line = String::new();
            while !line.contains("ready") {
                line.clear();
                assert!(output.read_line(&mut line).unwrap() > 0);
            }
            let input = child.stdin.take().unwrap();
            let mut ownership = CodexOwnership::default();
            ownership.sent(r#"{"id":1,"method":"turn/start","params":{"threadId":"ours"}}"#);
            ownership.received(r#"{"id":1,"result":{"turn":{"id":"live-turn"}}}"#);
            let handle = Arc::new(Mutex::new(Process {
                stdin: Some(Arc::new(Mutex::new(ProcessInput::JsonLines(input)))),
                child, pid: Some(pid), runtime_roots: Vec::new(), ownership,
                service: Some(crate::codex_transport::test_service(&root)), reconnect_on_exit: false,
                approvals: Arc::new(Mutex::new(ApprovalQueue::default())), channel: Arc::new(Mutex::new(AgentDelivery::new(Channel::new(|_| Ok(())), None))), writes: Default::default(), exit: None,
            }));
            // All cleanup requests are confirmed locally. This fixture tests
            // pipe writes and must never invoke the real control-plane fallback.
            let reader_handle = handle.clone();
            let reader = thread::spawn(move || {
                while output.read_line(&mut String::new()).unwrap_or(0) > 0 {}
                reader_handle.lock().unwrap().ownership.closing.clear();
            });
            let manager = AgentProcManager::default();
            manager.inner.processes.lock().unwrap().insert("fixture".into(), handle.clone());
            // The helper exits on EOF once the cleanup writer releases stdin.
            match mode {
                "renderer" => manager.recover_renderer(),
                "disconnect" => manager.stop_detached("fixture", true).unwrap(),
                _ => manager.stop("fixture").unwrap(),
            }
            // Renderer recovery kills off the calling thread, so never hold the
            // process lock across a blocking wait here.
            let deadline = Instant::now() + Duration::from_secs(10);
            while handle.lock().unwrap().child.try_wait().unwrap().is_none() {
                assert!(Instant::now() < deadline, "{mode} left the process running");
                thread::sleep(Duration::from_millis(10));
            }
            reader.join().unwrap();
            let recorded = std::fs::read_to_string(&path).unwrap();
            if preserve { assert!(recorded.is_empty(), "reconnection sent shutdown requests: {recorded}"); }
            else {
                for method in ["turn/interrupt", "thread/goal/set", "thread/backgroundTerminals/clean", "thread/unsubscribe"] {
                    assert!(recorded.contains(method), "Stop omitted {method}: {recorded}");
                }
            }
            assert_eq!(manager.open_count(), 0);
            std::fs::remove_file(path).unwrap();
        }
        std::fs::remove_dir(root).unwrap();
    }

    #[test]
    fn replay_reaches_a_new_renderer_in_bounded_batches() {
        let mut delivery = AgentDelivery::new(Channel::new(|_| Ok(())), Some("fixture".into()));
        delivery.channel = None;
        let total = EMIT_BATCH_MAX_FRAMES * 3 + 5;
        for index in 0..total { delivery.send(AgentFrame::Stdout { line: index.to_string() }).unwrap(); }
        let (tx, rx) = mpsc::channel();
        delivery.attach(0, Channel::new(move |body| { let _ = tx.send(body); Ok(()) })).unwrap();
        let mut messages = 0;
        let mut lines = Vec::new();
        while let Ok(tauri::ipc::InvokeResponseBody::Json(raw)) = rx.try_recv() {
            messages += 1;
            let batch = serde_json::from_str::<serde_json::Value>(&raw).unwrap();
            let frames = batch["frames"].as_array().unwrap();
            assert!(frames.len() <= EMIT_BATCH_MAX_FRAMES);
            lines.extend(frames.iter().map(|frame| frame["frame"]["line"].as_str().unwrap().to_owned()));
        }
        assert_eq!(messages, 4);
        assert_eq!(lines, (0..total).map(|index| index.to_string()).collect::<Vec<_>>());
    }

    #[test]
    fn delivering_stdout_releases_the_approval_queue_before_ipc() {
        let approvals = Arc::new(Mutex::new(ApprovalQueue::default()));
        let observed = approvals.clone();
        let (tx, rx) = mpsc::channel();
        let channel = Channel::new(move |_| {
            tx.send(observed.try_lock().ok().map(|queue| queue.pending_count())).unwrap();
            Ok(())
        });
        let delivery = Arc::new(Mutex::new(AgentDelivery::new(channel, Some("live".into()))));
        deliver_stdout(&approvals, &delivery, r#"{"type":"control_request","request_id":"a","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{}}}"#.into()).unwrap();
        assert_eq!(rx.try_recv().unwrap(), Some(1));
    }

    // Waiting for a concurrent approval must not prevent health checks or Stop.
    #[test]
    fn a_stalled_approval_does_not_block_health_or_stop() {
        let mut command = Command::new(std::env::current_exe().unwrap());
        command.args(["--exact", "agent_proc::tests::backpressure_helper", "--ignored", "--nocapture"])
            .env("DUCKWEED_BACKPRESSURE_HELPER", "1")
            .stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null());
        hide_console(&mut command);
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            command.process_group(0);
        }
        let mut child = command.spawn().unwrap();
        let pid = child.id();
        let input = child.stdin.take().unwrap();
        let approvals = Arc::new(Mutex::new(ApprovalQueue::default()));
        let handle = Arc::new(Mutex::new(Process {
            stdin: Some(Arc::new(Mutex::new(ProcessInput::JsonLines(input)))),
            child, pid: Some(pid), runtime_roots: Vec::new(),
            ownership: CodexOwnership::default(), service: None, reconnect_on_exit: false,
            approvals: approvals.clone(), channel: Arc::new(Mutex::new(AgentDelivery::new(Channel::new(|_| Ok(())), None))), writes: Default::default(), exit: None,
        }));
        let manager = AgentProcManager::default();
        manager.inner.processes.lock().unwrap().insert("stalled".into(), handle.clone());

        let delivering = approvals.lock().unwrap();
        let sender = manager.clone();
        let (sent, send_result) = mpsc::channel();
        let writer = thread::spawn(move || { let _ = sent.send(sender.send("stalled", "{}", Some(3))); });
        thread::sleep(Duration::from_millis(150));
        let write_waits = send_result.try_recv().is_err();

        let prober = manager.clone();
        let (probed, probe_result) = mpsc::channel();
        thread::spawn(move || { let _ = probed.send(prober.health("stalled")); });
        let health = probe_result.recv_timeout(Duration::from_secs(2));
        let stopper = manager.clone();
        let (stopped, stop_result) = mpsc::channel();
        thread::spawn(move || { let _ = stopped.send(stopper.stop("stalled")); });
        let stop = stop_result.recv_timeout(Duration::from_secs(5));

        // Release everything before asserting so a failure cannot leak the child.
        drop(delivering);
        kill_tree(pid);
        writer.join().unwrap();
        let _ = handle.lock().unwrap().child.wait();
        assert!(write_waits, "the fixture did not hold the write behind stdout delivery");
        let health = health.expect("a health check waited on a stalled stdout delivery");
        assert!(health.is_some_and(|health| !health.exited && health.written == 0));
        assert!(stop.is_ok(), "Stop waited on a stalled stdout delivery");
    }

    #[test]
    fn full_stdin_does_not_block_output_or_stop() {
        let mut command = Command::new(std::env::current_exe().unwrap());
        command.args(["--exact", "agent_proc::tests::backpressure_helper", "--ignored", "--nocapture"])
            .env("DUCKWEED_BACKPRESSURE_HELPER", "1")
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
        hide_console(&mut command);
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            command.process_group(0);
        }
        let mut child = command.spawn().unwrap();
        let pid = child.id();
        let mut output = BufReader::new(child.stdout.take().unwrap());
        let mut line = String::new();
        while !line.contains("ready") {
            line.clear();
            assert!(output.read_line(&mut line).unwrap() > 0);
        }
        let input = child.stdin.take().unwrap();
        let handle = Arc::new(Mutex::new(Process {
            stdin: Some(Arc::new(Mutex::new(ProcessInput::JsonLines(input)))),
            child, pid: Some(pid), runtime_roots: Vec::new(),
            ownership: CodexOwnership::default(), service: None, reconnect_on_exit: false,
            approvals: Arc::new(Mutex::new(ApprovalQueue::default())), channel: Arc::new(Mutex::new(AgentDelivery::new(Channel::new(|_| Ok(())), None))), writes: Default::default(), exit: None,
        }));
        let manager = AgentProcManager::default();
        manager.inner.processes.lock().unwrap().insert("backpressure".into(), handle.clone());
        let sender = manager.clone();
        let (written, write_result) = mpsc::channel();
        let writer = thread::spawn(move || {
            let result = sender.send("backpressure", &"x".repeat(4 * 1024 * 1024), Some(7));
            let _ = written.send(result);
        });
        let reader_handle = handle.clone();
        let (received, read_result) = mpsc::channel();
        let reader = thread::spawn(move || {
            let mut line = String::new();
            while output.read_line(&mut line).unwrap_or(0) > 0 {
                if line.contains("alive") {
                    // The production stdout reader takes this lock to update
                    // ownership before forwarding the frame to the WebView.
                    let _process = reader_handle.lock().unwrap();
                    let _ = received.send(());
                    break;
                }
                line.clear();
            }
        });
        let output_arrived = read_result.recv_timeout(Duration::from_secs(2)).is_ok();
        let write_is_blocked = write_result.try_recv().is_err();
        // The renderer asks this when the write's own reply is overdue. A
        // ticket still in the pipe must not be reported as delivered.
        let snapshot = manager.diagnostics(Some("backpressure"));
        let undelivered = manager.health("backpressure").is_some_and(|health| health.written == 0);
        // Clean up even when checking the old implementation, whose process
        // lock is held by the blocked write and prevents manager.stop().
        if !output_arrived { kill_tree(pid); }
        let started = Instant::now();
        manager.stop("backpressure").unwrap();
        let stop_elapsed = started.elapsed();
        writer.join().unwrap();
        reader.join().unwrap();
        let _ = handle.lock().unwrap().child.wait();
        assert!(output_arrived, "a full stdin pipe blocked live stdout delivery");
        assert!(write_is_blocked, "the fixture did not reproduce stdin backpressure");
        assert!(undelivered, "a write still blocked in the pipe was reported as delivered");
        assert_eq!(snapshot["backpressure"]["writeStage"], "stdin_pipe");
        assert_eq!(snapshot["backpressure"]["latestTicket"], 7);
        assert!(snapshot.to_string().len() < 512);
        assert!(stop_elapsed < Duration::from_secs(2), "Stop waited on the blocked stdin writer");
        assert_eq!(manager.open_count(), 0);
    }

    #[test]
    fn stale_rollout_turns_are_not_interrupt_targets() {
        let mut result = serde_json::json!({
            "thread": { "status": {"type":"idle"}, "activeTurnId":"old",
                "turns":[{"id":"old","status":"inProgress"}] }
        });
        assert_eq!(resumed_turn(&result), None);
        result["thread"] = serde_json::json!({"status":"active"});
        result["initialTurnsPage"] = serde_json::json!({"data":[
            {"id":"new","status":"completed"}, {"id":"old","status":"inProgress"}
        ]});
        assert_eq!(resumed_turn(&result), None);
    }

    #[test]
    fn resumed_live_turn_is_owned_even_without_a_start_notification() {
        let mut owner = CodexOwnership::default();
        owner.sent(r#"{"id":1,"method":"thread/resume","params":{"threadId":"resumed"}}"#);
        assert!(owner.threads.contains_key("resumed"));
        owner.received(r#"{"id":1,"result":{"thread":{"id":"resumed"},"initialTurnsPage":{"data":[{"id":"live-turn","status":"inProgress"}]}}}"#);
        let requests = owner.shutdown_requests();
        assert!(requests.iter().any(|request| request["method"] == "turn/interrupt" && request["params"]["turnId"] == "live-turn"));
        assert!(requests.iter().any(|request| request["method"] == "thread/goal/set" && request["params"]["status"] == "paused"));
    }

    #[test]
    fn timeout_diagnostics_only_identify_known_operations() {
        let mut ownership = CodexOwnership::default();
        assert_eq!(ownership.sent(r#"{"id":1,"method":"thread/read","params":{"threadId":"private"}}"#), "thread/read");
        assert_eq!(ownership.sent(r#"{"method":"private","params":{"text":"private"}}"#), "other");
    }

    #[test]
    fn claude_fleet_filters_only_unused_child_stream_data_before_replay() {
        let mut forwarded = 0;
        for child in 0..50 {
            let parent = format!("task-{child}");
            for kind in ["content_block_start", "content_block_delta", "content_block_stop"] {
                let mut line = serde_json::json!({
                    "event": { "type": kind }, "parent_tool_use_id": parent, "type": "stream_event"
                }).to_string();
                if prepare_claude_frame(&mut line) {
                    assert_eq!(kind, "content_block_start");
                    forwarded += 1;
                }
            }
            for kind in ["assistant", "control_request", "system", "result"] {
                let mut line = serde_json::json!({"type": kind, "parent_tool_use_id": parent}).to_string();
                assert!(prepare_claude_frame(&mut line));
            }
        }
        assert_eq!(forwarded, 50);
        let mut root = r#"{"type":"stream_event","parent_tool_use_id":null,"event":{"type":"content_block_delta","parent_tool_use_id":"nested"}}"#.to_string();
        assert!(prepare_claude_frame(&mut root));
        assert!(prepare_claude_frame(&mut String::from("{")));
    }

    #[test]
    fn claude_fleet_keeps_messages_and_root_tool_metadata() {
        for parent in [None, Some("task")] {
            let mut line = serde_json::json!({
                "type": "user", "parent_tool_use_id": parent,
                "tool_use_result": { "data": "x".repeat(20_000) },
                "message": { "content": [{"type":"tool_result","content":"done"}] }
            }).to_string();
            assert!(prepare_claude_frame(&mut line));
            let frame: serde_json::Value = serde_json::from_str(&line).unwrap();
            assert_eq!(frame["message"]["content"][0]["content"], "done");
            assert_eq!(frame.get("tool_use_result").is_some(), parent.is_none());
        }
    }

    #[test]
    fn strips_the_line_terminator() {
        assert_eq!(trimmed_line(b"{\"a\":1}\r\n", MAX_LINE_BYTES), "{\"a\":1}");
        assert_eq!(trimmed_line(b"{\"a\":1}\n", MAX_LINE_BYTES), "{\"a\":1}");
        assert_eq!(trimmed_line(b"{\"a\":1}", MAX_LINE_BYTES), "{\"a\":1}");
    }

    #[test]
    fn truncates_a_runaway_line_instead_of_forwarding_it_whole() {
        let huge = vec![b'x'; 128];
        assert_eq!(trimmed_line(&huge, 16).len(), 16);
    }

    #[test]
    fn drains_a_runaway_line_without_retaining_its_tail() {
        use std::io::Cursor;

        let mut input = vec![b'x'; 128];
        input.extend_from_slice(b"\nnext\n");
        let mut reader = BufReader::with_capacity(8, Cursor::new(input));
        let mut buffer = Vec::new();

        assert_eq!(
            read_bounded_line(&mut reader, &mut buffer, 16).unwrap(),
            129
        );
        assert_eq!(buffer, vec![b'x'; 16]);
        assert_eq!(read_bounded_line(&mut reader, &mut buffer, 16).unwrap(), 5);
        assert_eq!(buffer, b"next\n");
    }

    #[test]
    fn blank_lines_survive_as_empty_strings() {
        assert_eq!(trimmed_line(b"\n", MAX_LINE_BYTES), "");
        assert_eq!(trimmed_line(b"   \n", MAX_LINE_BYTES), "");
    }

    #[test]
    fn probing_a_nonexistent_binary_reports_no_path() {
        let found = probe(vec!["duckweed-not-a-real-agent".into()]);
        assert_eq!(found.len(), 1);
        assert!(found[0].path.is_none());
    }

    /// The whole spawn chain against a real agent, when one is installed:
    /// PATH resolution, the batch-shim detour through `cmd`, and one round
    /// trip of line-delimited JSON-RPC.
    ///
    /// This is the path that silently failed before `resolve_direct` learned
    /// to prefer `codex.cmd` over the extensionless npm shim beside it, and a
    /// unit test on resolution order alone would not have caught it.
    #[test]
    fn spawns_an_installed_agent_and_reads_a_protocol_line() {
        use std::io::{BufRead, BufReader, Write};

        let Some(resolved) = resolve_program("codex") else {
            eprintln!("codex is not installed; skipping the live spawn check");
            return;
        };

        let mut command = build_command(&resolved);
        command
            .arg("app-server")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        hide_console(&mut command);
        let mut child = command.spawn().expect("agent should spawn");

        let mut stdin = child.stdin.take().unwrap();
        stdin
            .write_all(
                br#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"duckweed","title":"Duckweed","version":"0.1.0"}}}"#,
            )
            .unwrap();
        stdin.write_all(b"\n").unwrap();
        stdin.flush().unwrap();

        let mut line = String::new();
        BufReader::new(child.stdout.take().unwrap())
            .read_line(&mut line)
            .expect("agent should answer initialize");
        kill_tree(child.id());
        let _ = child.wait();

        assert!(line.contains("\"id\":1"), "unexpected reply: {line}");
    }

    /// npm drops a POSIX shell script next to the `.cmd` shim under the same
    /// name. Windows can only execute the latter, so resolution must not stop
    /// at the first file that happens to exist.
    #[cfg(windows)]
    #[test]
    fn windows_resolution_prefers_the_executable_over_a_bare_shim() {
        let dir = std::env::temp_dir().join("duckweed-resolve-test");
        std::fs::create_dir_all(&dir).unwrap();
        let shim = dir.join("faux-agent");
        let executable = dir.join("faux-agent.cmd");
        std::fs::write(&shim, b"#!/bin/sh\n").unwrap();
        std::fs::write(&executable, b"@echo off\n").unwrap();

        assert_eq!(resolve_direct(&shim), Some(executable));

        std::fs::remove_file(&shim).unwrap();
        std::fs::remove_file(&dir.join("faux-agent.cmd")).unwrap();
    }

    #[test]
    fn live_ids_lists_only_non_exited_registered_processes() {
        let manager = AgentProcManager::default();
        assert!(manager.live_ids().is_empty());

        let spawn_dummy = || {
            #[cfg(windows)]
            let mut cmd = {
                let mut c = Command::new("cmd");
                c.args(["/C", "exit", "0"]);
                hide_console(&mut c);
                c
            };
            #[cfg(not(windows))]
            let mut cmd = {
                let mut c = Command::new("true");
                c
            };
            cmd.stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .unwrap()
        };

        let make_process = |exit: Option<(Option<i32>, bool)>| {
            Arc::new(Mutex::new(Process {
                stdin: None,
                child: spawn_dummy(),
                pid: None,
                runtime_roots: Vec::new(),
                ownership: CodexOwnership::default(),
                service: None,
                reconnect_on_exit: false,
                approvals: Arc::new(Mutex::new(ApprovalQueue::default())),
                channel: Arc::new(Mutex::new(AgentDelivery {
                    channel: None,
                    replayable: false,
                    instance_id: None,
                    sequence: 0,
                    replay_after: 0,
                    frames: VecDeque::new(),
                    bytes: 0,
                    pending: Vec::new(),
                    pending_bytes: 0,
                    last_flush: None,
                    flush_scheduled: false,
                })),
                writes: Default::default(),
                exit,
            }))
        };

        {
            let mut processes = manager.inner.processes.lock().unwrap();
            processes.insert("live-term".into(), make_process(None));
            processes.insert("exited-term".into(), make_process(Some((Some(0), false))));
        }

        assert_eq!(manager.live_ids(), vec!["live-term".to_string()]);
        manager.stop_all();
    }

    #[test]
    fn queued_delivery_coalesces_bursts_and_preserves_order_and_sequences() {
        let (tx, rx) = mpsc::channel();
        let delivery = Arc::new(Mutex::new(AgentDelivery::new(
            Channel::new(move |body| {
                tx.send(body).unwrap();
                Ok(())
            }),
            Some("batch-fixture".into()),
        )));

        // First frame after idle is delivered immediately as a single sequenced frame.
        AgentDelivery::send_queued(&delivery, AgentFrame::Stdout { line: "first".into() }).unwrap();
        // Rapid burst within the batch window is coalesced, then flushed in order before Exit.
        for index in 2..=10 {
            AgentDelivery::send_queued(
                &delivery,
                AgentFrame::Stdout {
                    line: format!("line-{index}"),
                },
            )
            .unwrap();
        }
        delivery
            .lock()
            .unwrap()
            .send(AgentFrame::Exit {
                code: Some(0),
                reconnect: false,
            })
            .unwrap();

        let mut raw_messages = Vec::new();
        while let Ok(tauri::ipc::InvokeResponseBody::Json(raw)) = rx.try_recv() {
            raw_messages.push(serde_json::from_str::<serde_json::Value>(&raw).unwrap());
        }
        // Fewer wire messages than the 11 logical frames, proving batching happened.
        assert!(raw_messages.len() < 11, "expected burst to coalesce, got {}", raw_messages.len());

        let mut sequences = Vec::new();
        let mut lines = Vec::new();
        let mut saw_exit = false;
        let mut unpack = |frame: &serde_json::Value| {
            let seq = frame["sequence"].as_u64().unwrap();
            sequences.push(seq);
            match frame["frame"]["kind"].as_str().unwrap() {
                "stdout" => lines.push(frame["frame"]["line"].as_str().unwrap().to_owned()),
                "exit" => saw_exit = true,
                other => panic!("unexpected frame kind: {other}"),
            }
        };
        for message in &raw_messages {
            if message["kind"] == "batch" {
                for entry in message["frames"].as_array().unwrap() {
                    unpack(entry);
                }
            } else {
                unpack(message);
            }
        }
        assert_eq!(sequences, (1..=11).collect::<Vec<u64>>());
        assert_eq!(lines.first().map(String::as_str), Some("first"));
        assert_eq!(lines.last().map(String::as_str), Some("line-10"));
        assert!(saw_exit);
    }

    #[test]
    fn codex_ownership_fast_filter_skips_deltas_and_tracks_lifecycle() {
        let mut ownership = CodexOwnership::default();
        ownership.sent(r#"{"id":1,"method":"thread/start","params":{}}"#);
        // High-frequency deltas must not trigger ownership changes or account updates.
        assert!(!CodexOwnership::line_might_affect_ownership(
            r#"{"method":"item/agentMessage/delta","params":{"threadId":"t1","delta":"hello"}}"#
        ));
        assert!(!ownership.received(
            r#"{"method":"item/agentMessage/delta","params":{"threadId":"t1","delta":"hello"}}"#
        ));
        // Response to thread/start registers the thread.
        assert!(!ownership.received(r#"{"id":1,"result":{"thread":{"id":"parent-1"}}}"#));
        assert!(ownership.threads.contains_key("parent-1"));
        // Child spawn and turn lifecycle are still tracked.
        assert!(!ownership.received(
            r#"{"method":"thread/started","params":{"thread":{"id":"child-1","parentThreadId":"parent-1"}}}"#
        ));
        assert!(ownership.threads.contains_key("child-1"));
        assert!(!ownership.received(
            r#"{"method":"turn/started","params":{"threadId":"child-1","turn":{"id":"turn-1"}}}"#
        ));
        assert_eq!(
            ownership.threads.get("child-1").and_then(|t| t.as_deref()),
            Some("turn-1")
        );
        assert!(!ownership.received(
            r#"{"method":"turn/completed","params":{"threadId":"child-1","turn":{"id":"turn-1"}}}"#
        ));
        assert_eq!(ownership.threads.get("child-1").and_then(|t| t.as_deref()), None);
        assert!(ownership.received(r#"{"method":"account/updated","params":{}}"#));
    }
}
