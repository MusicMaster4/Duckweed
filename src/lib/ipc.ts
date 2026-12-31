import { Channel, invoke } from "@tauri-apps/api/core";
import type { AgentItem } from "./agents/types";
import type {
  Branches,
  Diff,
  DiffStats,
  DirEntry,
  FileContent,
  FileDiff,
  ProjectInfo,
  ProjectSearchResponse,
  ProjectSearchTarget,
  ShellInfo,
  WorkspacePath,
} from "./types";

export const listShells = () => invoke<ShellInfo[]>("list_shells");
export const homeDir = () => invoke<string>("home_dir");
/** Duckweed's scratch folder for quick terminals, created on demand. */
export const experimentsDir = () => invoke<string>("experiments_dir");
export const createWorktree = (path: string, name: string) =>
  invoke<ProjectInfo>("git_create_worktree", { path, name });

/** One checkout of a repository, as the Worktrees tool lists it. */
export interface Worktree {
  path: string;
  /** Folder name. */
  name: string;
  /** Null when HEAD is detached. */
  branch: string | null;
  head: string;
  /** The checkout that owns the repository. It cannot be removed. */
  main: boolean;
  locked: boolean;
  /** Git still lists it, but the folder is gone. */
  missing: boolean;
  /** Uncommitted work, or null when it could not be read. */
  changes: DiffStats | null;
  /** Commits unique to this checkout and to the main checkout, respectively. */
  distance?: { ahead: number; behind: number } | null;
}

/** Every checkout of the repository `path` belongs to, main checkout first. */
export const gitWorktrees = (path: string) => invoke<Worktree[]>("git_worktrees", { path });

/** Delete a linked worktree. Its branch is kept; `force` drops uncommitted work. */
export const gitRemoveWorktree = (path: string, target: string, force: boolean) =>
  invoke<void>("git_remove_worktree", { path, target, force });
export const projectInfo = (path: string) => invoke<ProjectInfo>("project_info", { path });
export const watchProject = (path: string | null) => invoke<void>("watch_project", { path });
export const frontendReady = () => invoke<void>("frontend_ready");
export const toggleWindowFullscreen = () => invoke<boolean>("toggle_window_fullscreen");
export const syncWebviewBounds = () => invoke<void>("sync_webview_bounds");

/** Open an http(s) URL in the system default browser (Ctrl/Cmd-click on links). */
export const openUrl = (url: string) => invoke<void>("open_url", { url });

/** Open an agent-linked local document with its default desktop application. */
/**
 * Open a clicked local link from an agent response. Documents, media and
 * folders open in the OS; other files come back to show in the built-in editor.
 */
export const openAgentDocument = (path: string) =>
  invoke<{ path: string; line: number | null } | null>("open_agent_document", { path });

/** Show a folder in the system file manager (Explorer on Windows). */
export const revealFolder = (path: string) => invoke<void>("reveal_folder", { path });

/**
 * Play one completion cue from the app process instead of the WebView, so the
 * Windows volume mixer lists it as Duckweed. Resolves when the cue starts.
 */
export const playCompletionCue = (cueIndex: number, semitones = 0) =>
  invoke<void>("play_completion_sound", { cueIndex, semitones });

export interface MobileDevice {
  id: string;
  name: string;
  pairedAt: number;
  supportsGzip?: boolean;
}

export interface PendingMobilePairing {
  id: string;
  expiresAt: number;
}

export interface MobileNotificationStatus {
  relayUrl: string;
  devices: MobileDevice[];
  pending: PendingMobilePairing | null;
}

export interface MobilePairingStart {
  id: string;
  qrPayload: string;
  expiresAt: number;
}

export interface MobileCompletionMessage {
  agent: string;
  project: string;
  projectId: string | null;
  terminalId: string | null;
  terminalTitle: string | null;
  kind: "completed" | "attention";
  response: string | null;
  durationMs: number | null;
  soundCue: number | null;
  unreadOnDesktop: boolean;
  /** Identifies the exact terminal completion this notification represents. */
  completionSeq: number | null;
}

export interface MobileTerminalSnapshot {
  id: string;
  title: string;
  shell: string;
  agent: string | null;
  model: string | null;
  status: "starting" | "idle" | "working" | "waiting" | "error" | "exited";
  pinned?: boolean;
  /** Desktop Inbox membership, including its grace period after reading. */
  inbox?: boolean;
  /** Inbox countdown in desktop ms. `until` is null while the desktop has the thread open. */
  inboxReview?: { until: number | null; spanMs: number };
  /** The reply is ready but the agent is still waiting on a background process. */
  backgroundWait?: boolean;
  /** Raw PTY grid or the structured agent conversation surface. */
  mode: "terminal" | "conversation";
  terminalColumns?: number;
  terminalRows?: number;
  unreadOnDesktop: boolean;
  /** Unread because the user marked it by hand. Replies do not advance to it. */
  markedUnread?: boolean;
  /** Current terminal completion identity, used to reject stale read receipts. */
  completionSeq: number;
  readCompletionSeq?: number | null;
  /** Slash commands currently available in this agent session. */
  commands: MobileSlashCommandSnapshot[];
  /** Recent reasoning, plan, and tool steps shown inline with the conversation. */
  activity: MobileAgentActivitySnapshot[];
  conversation: MobileConversationSnapshot[];
  permission: MobilePermissionSnapshot | null;
  terminalOutput?: string;
  /** The same normalized state the desktop transcript renders. */
  experience?: import("./mobileExperience").MobileAgentExperience;
  history?: AgentSessionSummary[];
  historyError?: string | null;
  historyRequestId?: string;
  scheduled?: { at?: number; targetLabel?: string } | null;
}

export interface MobileSlashCommandSnapshot {
  name: string;
  description: string;
  options?: Array<{ value: string; label: string; description: string; current: boolean }>;
}

export interface MobileAgentActivitySnapshot {
  id: string;
  at: number;
  kind: "thinking" | "tool" | "plan";
  title: string;
  detail: string | null;
  /** Shell command kept separate from output so the phone can style it as code. */
  command: string | null;
  /** File edits attached to this tool call, including a bounded diff preview. */
  changes: MobileFileChangeSnapshot[];
  /** A plan stays one docked tracker on mobile instead of one timeline row per step. */
  planType?: "tasks" | "workflow";
  steps?: MobilePlanStepSnapshot[];
  status: "pending" | "running" | "done" | "error";
}

export interface MobilePlanStepSnapshot {
  text: string;
  status: "pending" | "running" | "done";
}

export interface MobileFileChangeSnapshot {
  path: string;
  insertions: number;
  deletions: number;
  diff: string | null;
}

export interface MobilePermissionOptionSnapshot {
  id: string;
  label: string;
  kind: "allow" | "allow-always" | "reject" | "reject-always";
}

export interface MobilePermissionSnapshot {
  id: string;
  kind: "approval" | "question";
  title: string;
  detail: string | null;
  command: string | null;
  options: MobilePermissionOptionSnapshot[];
  questions: MobileQuestionSnapshot[];
}

export interface MobileQuestionOptionSnapshot {
  id: string;
  label: string;
  description: string;
  preview: string | null;
}

export interface MobileQuestionSnapshot {
  id: string;
  header: string;
  question: string;
  multiSelect: boolean;
  options: MobileQuestionOptionSnapshot[];
}

export interface MobileQuestionAnswerSnapshot {
  questionId: string;
  labels: string[];
  custom: string | null;
}

export interface MobileConversationSnapshot {
  id: string;
  sentAt: number;
  role: "user" | "assistant";
  text: string;
  /** True while the assistant response is still arriving from the provider. */
  streaming?: boolean;
}

export interface MobileProjectSnapshot {
  id: string;
  name: string;
  path: string;
  branch: string | null;
  /** Desktop project appearance, independent of the thread title. */
  color?: string | null;
  icon?: string | null;
  pinned?: boolean;
  available?: boolean;
  terminals: MobileTerminalSnapshot[];
}

export interface MobileUsageLimitSnapshot {
  id: string;
  label: string;
  /** Provider-reported utilization, where 100 means the window is exhausted. */
  percent: number;
  resetsAt: number | null;
  /** Estimated hours of active use left, when the provider history supports it. */
  usageHoursLeft: number | null;
  /** Utilization points consumed per hour of continued use. */
  perHour: number | null;
  /** Utilization projected for the moment the window resets. */
  projectedPercent: number | null;
  /** Epoch ms this limit would hit 100%; null when the pace never gets there. */
  runsOutAt: number | null;
  /** Forecast basis from the desktop scan, including `exhausted`. */
  basis: "recent" | "blended" | "window" | "exhausted" | null;
}

export interface MobileUsageQuotaSnapshot {
  agent: string;
  label: string;
  plan: string | null;
  limits: MobileUsageLimitSnapshot[];
}

export interface MobileRejectedCommand {
  /** Pairing id from MobileRemoteCommand. Only that recipient sees the failure. */
  deviceId: string;
  commandId: string;
  reason: string;
}

export interface MobileWorkspaceSnapshot {
  projects: MobileProjectSnapshot[];
  rejectedCommands?: MobileRejectedCommand[];
  /** Compact provider-reported limits for the companion Settings page. */
  usageLimits?: MobileUsageQuotaSnapshot[];
}

export interface MobileRemoteCommand {
  deviceId: string;
  commandId: string;
  expectedMode?: "conversation" | "terminal" | null;
  kind: "input" | "refresh" | "approval" | "question" | "read" | "inbox" | "create_terminal" | "close_terminal" | "agent_control";
  terminalId: string | null;
  projectId: string | null;
  text: string | null;
  agent?: string | null;
  permissionId: string | null;
  optionId: string | null;
  completionSeq: number | null;
  answers: MobileQuestionAnswerSnapshot[];
  images: Array<{
    id: string;
    name: string;
    mimeType: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
    dataUrl: string;
    size: number;
  }>;
  /** Some images never reached the desktop. The prompt must be refused, not sent without them. */
  missingImages?: boolean;
  /**
   * Actions for `agent_control`, plus `settle` and `unread` for `inbox`.
   * `side` sends `text` to the side chat and `close_side` closes it.
   */
  action?: "interrupt" | "new_chat" | "model" | "effort" | "fast" | "persistent" | "history" | "resume" | "schedule" | "cancel_schedule" |
    "side" | "close_side" | "settle" | "unread";
  value?: string | null;
  scheduledAt?: number | null;
  targetTerminalId?: string | null;
  supportsGzip?: boolean;
}

export interface MobileExperienceHistoryBatch {
  deviceId?: string | null;
  terminalId: string;
  sessionId: string | null;
  conversationEpoch: string;
  items: import("./agents/types").AgentItem[];
}

export interface MobileSendResult {
  sent: number;
  failed: number;
  errors: string[];
}

export interface MobileScheduledCompletionDelivery {
  key: string;
  terminalId: string;
  selected: boolean;
  completedAt: number;
  result: MobileSendResult;
}

/** Paired phones and any QR code that is still waiting to be scanned. */
export const mobileStatus = () =>
  invoke<MobileNotificationStatus>("mobile_status");

/** Create a ten-minute, single-use pairing QR payload. */
export const mobilePairStart = () =>
  invoke<MobilePairingStart>("mobile_pair_start");

/** Ask the relay whether the pending phone has finished pairing. */
export const mobilePairPoll = () =>
  invoke<MobileNotificationStatus>("mobile_pair_poll");

export const mobileDeviceRemove = (id: string) =>
  invoke<MobileNotificationStatus>("mobile_device_remove", { id });

/**
 * Delay completion delivery in the native process. WebView timers can be
 * suspended while Duckweed is minimized, which is exactly when mobile alerts
 * must remain reliable.
 */
export const mobileScheduleCompletion = (
  key: string,
  message: MobileCompletionMessage,
  delayMs: number,
  selected: boolean,
  completedAt: number,
) => invoke<void>("mobile_schedule_completion", {
  key,
  message,
  delayMs,
  selected,
  completedAt,
});

export const mobileCancelTerminalCompletions = (terminalId: string) =>
  invoke<void>("mobile_cancel_terminal_completions", { terminalId });

export const mobileCancelCompletion = (key: string) =>
  invoke<void>("mobile_cancel_completion", { key });

export const mobileCancelSelectedCompletions = () =>
  invoke<void>("mobile_cancel_selected_completions");

// React effects can restart while a previous encrypted snapshot is still in
// flight. Keep sends ordered across effect lifetimes so an older "working"
// snapshot cannot reach the relay after the newer settled state.
let mobileWorkspaceSendQueue: Promise<void> = Promise.resolve();

export const mobileSendWorkspace = (snapshot: MobileWorkspaceSnapshot) => {
  const send = mobileWorkspaceSendQueue
    .catch(() => undefined)
    .then(() => invoke<MobileSendResult>("mobile_send_workspace", { snapshot }));
  mobileWorkspaceSendQueue = send.then(() => undefined, () => undefined);
  return send;
};

export const mobileSendPromptTemplates = (templates: readonly import("./promptTemplates").PromptTemplate[]) =>
  invoke<MobileSendResult>("mobile_send_prompt_templates", { templates });

export const mobileSendExperienceHistory = (batch: MobileExperienceHistoryBatch) =>
  invoke<MobileSendResult>("mobile_send_experience_history", { batch });

export const mobilePollCommands = () =>
  invoke<MobileRemoteCommand[]>("mobile_poll_commands");

export const mobileAckCommand = (deviceId: string, commandId: string) =>
  invoke<void>("mobile_ack_command", { deviceId, commandId });

export const mobileSendTest = () =>
  invoke<MobileSendResult>("mobile_send_test");

/**
 * Suspend or shut the machine down, for the power watch.
 *
 * A sleep only resolves once the machine wakes up again — the caller should
 * treat resolution as "the OS took it", not as "it happened just now".
 */
export const powerAction = (action: "suspend" | "shutdown") =>
  invoke<void>("power_action", { action });

export interface PortForward {
  id: string;
  target_pid: number;
  target_port: number;
  url: string;
  warning?: string | null;
  status?: "ready" | "reconnecting";
}

export interface AppPort {
  pid: number;
  port: number;
  address: string;
  process: string;
  owner_id: string;
  owner_kind: "terminal" | "agent";
  forward: PortForward | null;
}

export interface PortSnapshot {
  ports: AppPort[];
  scanned_at: number;
}

/** Listening TCP ports owned by terminal and agent process trees. */
export const portsList = () => invoke<PortSnapshot>("ports_list");

/** Expose a local HTTP listener through a temporary public tunnel. */
export const portForward = (pid: number, port: number, ownerIds: string[] = []) =>
  invoke<PortForward>("port_forward", { pid, port, ownerIds });

export const portForwardStop = (id: string) =>
  invoke<void>("port_forward_stop", { id });

/** One process a thread left running below its shell or agent. */
export interface AppProcess {
  pid: number;
  parent: number;
  name: string;
  command: string | null;
  /** Milliseconds since the Unix epoch. */
  started_at: number | null;
  /** Cumulative CPU and I/O activity where available. */
  activity?: number | null;
  owner_id: string;
  owner_kind: "terminal" | "agent";
  /** When the thread's own shell or agent started. */
  owner_started_at: number | null;
  /** 0 for something the thread started itself, 1 for what that started. */
  depth: number;
}

export interface ProcessSnapshot {
  processes: AppProcess[];
  ports: AppPort[];
  scanned_at: number;
}

/** Everything still running under Duckweed's threads, with its listeners. */
export const processesList = () => invoke<ProcessSnapshot>("processes_list");

/** Stop one listed process and everything it started. */
export const processStop = (pid: number) => invoke<void>("process_stop", { pid });

/** Folder request from Explorer / the CLI, if the app was cold-started with one. */
export type LaunchAction = "new_tab" | "new_window";

export interface LaunchIntent {
  action: LaunchAction;
  path: string;
}

export const takeLaunchIntent = () => invoke<LaunchIntent | null>("take_launch_intent");

export type ShellVerb = "tab" | "window";

export interface ShellIntegrationStatus {
  tab: boolean;
  window: boolean;
}

/**
 * Whether Explorer shows each Duckweed folder right-click verb.
 * `null` on non-Windows platforms where the setting does not apply.
 */
export const shellIntegrationStatus = () =>
  invoke<ShellIntegrationStatus | null>("shell_integration_status");

export const shellIntegrationSet = (verb: ShellVerb, enabled: boolean) =>
  invoke<ShellIntegrationStatus>("shell_integration_set", { verb, enabled });

/** One level of a folder: folders first, then files, ignored entries flagged. */
export const listDir = (path: string) => invoke<DirEntry[]>("list_dir", { path });

/** Bounded project file index for agent `@` completion. */
export const workspacePaths = (path: string) =>
  invoke<WorkspacePath[]>("workspace_paths", { path });

/** Parallel, gitignore-aware literal search across open projects. */
export const projectSearch = (
  projects: ProjectSearchTarget[],
  query: string,
  generation: number,
) => invoke<ProjectSearchResponse>("project_search", { projects, query, generation });

/** Stop an older native walk when the query is cleared or replaced. */
export const cancelProjectSearch = (generation: number) =>
  invoke<void>("project_search_cancel", { generation });

/** Read a file for the project explorer's popup editor. */
export const readFile = (path: string) => invoke<FileContent>("read_file", { path });

/** Read a size-limited image that arrived through Tauri's native file drop. */
export const readDroppedImage = (path: string) =>
  invoke<number[]>("read_dropped_image", { path });

/** Save the popup editor's buffer. */
export const writeFile = (path: string, content: string) =>
  invoke<void>("write_file", { path, content });

/** Initialize an instruction file without replacing a concurrent edit. */
export const createFileIfMissing = (path: string, content: string) =>
  invoke<void>("write_file", { path, content, createOnly: true });

export const gitBranches = (path: string) => invoke<Branches>("git_branches", { path });

export const gitCheckout = (path: string, branch: string) =>
  invoke<void>("git_checkout", { path, branch });

/** Restore tracked files and permanently remove untracked files. */
export const gitDiscardAll = (path: string) => invoke<void>("git_discard_all", { path });

/** Counts only — cheap enough to poll while the window has focus. */
export const gitDiffStats = (path: string) => invoke<DiffStats>("git_diff_stats", { path });

/** Every uncommitted change, with the three context lines a patch carries. */
export const gitDiff = (path: string) => invoke<Diff>("git_diff", { path });

/** One file with its unmodified lines filled back in. */
export const gitFileDiff = (path: string, file: string) =>
  invoke<FileDiff>("git_file_diff", { path, file });

export interface SpawnResult {
  id: string;
  shell_id: string;
  shell_label: string;
  program: string;
  cwd: string;
}

export const ptySpawn = (args: {
  id: string;
  cwd?: string | null;
  shell?: string | null;
  cols: number;
  rows: number;
}, onData: Channel<ArrayBuffer>) =>
  invoke<SpawnResult>("pty_spawn", {
    ...args,
    onData,
    cols: Math.round(args.cols),
    rows: Math.round(args.rows),
  });

export const ptyWrite = (id: string, data: string) => invoke<void>("pty_write", { id, data });

export const ptyResize = (id: string, cols: number, rows: number) =>
  invoke<void>("pty_resize", { id, cols: Math.round(cols), rows: Math.round(rows) });

export const ptyKill = (id: string) => invoke<void>("pty_kill", { id });

/** Bind a persistent coding-agent session to its on-disk turn-completion log. */
export const agentWatch = (id: string, agent: string, cwd: string) =>
  invoke<void>("agent_watch", { id, agent, cwd });

export const agentUnwatch = (id: string) => invoke<void>("agent_unwatch", { id });

/** One line of an agent's headless protocol, or the notice that it ended. */
export type AgentFrame =
  | { kind: "sequenced"; sequence: number; frame: AgentFrame }
  | { kind: "batch"; frames: AgentFrame[] }
  | { kind: "stdout"; line: string }
  | { kind: "stderr"; line: string }
  | { kind: "automaticapproval"; permission_id: string; option_id: string }
  | { kind: "exit"; code: number | null; reconnect?: boolean };

export interface AgentAvailability {
  name: string;
  /** Absolute path when the executable is on PATH, else null. */
  path: string | null;
}

export interface AgentSpawnOptions {
  renderer_recovery_id?: string;
  program: string;
  args: string[];
  cwd?: string | null;
  env?: Record<string, string> | null;
}

export interface AgentStarted {
  program: string;
  pid: number | null;
}

/** One resumable conversation, read from an agent CLI's own session store. */
export interface AgentSessionSummary {
  /** What that agent's resume takes — a CLI flag value or a protocol id. */
  id: string;
  title: string;
  /** Epoch milliseconds of the newest activity. */
  updatedAt: number;
  /** Epoch milliseconds, or 0 when the record does not say. */
  createdAt: number;
  /** 0 when counting would have meant reading the whole transcript. */
  messageCount: number;
  /** Empty unless the record names the model it ran with. */
  model: string;
  path: string;
}

/** Past sessions `agent` recorded for `cwd`, newest first. Starts nothing. */
export const agentSessionsList = (agent: string, cwd: string) =>
  invoke<AgentSessionSummary[]>("agent_sessions_list", { agent, cwd });

/**
 * Normalized visible transcript from a selected session's durable record.
 *
 * Most agents replay history through their protocol. This is the fallback for
 * CLIs such as Claude Code that resume context without re-emitting old turns.
 */
export const agentSessionTranscript = (agent: string, cwd: string, sessionId: string) =>
  invoke<AgentItem[]>("agent_session_transcript", { agent, cwd, sessionId });

/** Which agent CLIs this machine has, without starting any of them. */
export const agentProcProbe = (names: string[]) =>
  invoke<AgentAvailability[]>("agent_proc_probe", { names });

/** Refresh OpenCode's cached model registry, including its OpenRouter models. */
export const openCodeModelsRefresh = () => invoke<void>("opencode_models_refresh");

export interface SystemMemory {
  commitLimitBytes: number;
  commitAvailableBytes: number;
  physicalTotalBytes: number;
  physicalAvailableBytes: number;
  /** New processes and large allocations are likely to fail. */
  low: boolean;
}

/** Operating-system memory headroom, or null where it is not measured. */
export const systemMemoryStatus = () => invoke<SystemMemory | null>("system_memory_status");

/** Launch a coding agent in its line-delimited JSON mode. */
export const agentProcStart = (
  id: string,
  options: AgentSpawnOptions,
  onFrame: Channel<AgentFrame>,
) => invoke<AgentStarted>("agent_proc_start", { id, options, onFrame });

/** Reconnect to a local agent without restarting or resending its prompt. */
export const agentProcAttach = (id: string, instanceId: string, sequence: number, onFrame: Channel<AgentFrame>) =>
  invoke<boolean>("agent_proc_attach", { id, instanceId, sequence, onFrame });

/** Newest frame the native side produced for this renderer instance, or null when it is gone. */
export const agentProcSequence = (id: string, instanceId: string) =>
  invoke<number | null>("agent_proc_sequence", { id, instanceId });

export interface AgentHealth {
  exited: boolean;
  code: number | null;
  /** The native side would have asked for a reconnect rather than an ending. */
  reconnect: boolean;
  /** Highest write ticket that reached the agent, 0 before the first one. */
  written: number;
}

/** Whether the agent process behind a pane still runs. Null when none is registered. */
export const agentProcHealth = (id: string) =>
  invoke<AgentHealth | null>("agent_proc_health", { id });

/** Terminal ids with a currently running native agent process. */
export const agentProcLiveIds = () =>
  invoke<string[]>("agent_proc_live_ids");

/** True once when the previous run ended in a crash, power cut or forced close. */
export const unexpectedExitTake = () => invoke<boolean>("unexpected_exit_take");

/** Announce an exit the native side cannot see coming, or take it back. */
export const exitExpected = (expected: boolean) => invoke<void>("exit_expected", { expected });

/**
 * Agent commands run off the native UI thread, where two calls made back to
 * back can finish in either order. Where the last value must win, each call
 * waits for the one before it.
 */
const lastCall = new Map<string, Promise<void>>();
function inOrder(key: string, call: () => Promise<void>): Promise<void> {
  const next = (lastCall.get(key) ?? Promise.resolve()).then(call);
  const settled = next.catch(() => {});
  lastCall.set(key, settled);
  void settled.then(() => { if (lastCall.get(key) === settled) lastCall.delete(key); });
  return next;
}

/** Global native policy also applies to agents launched after this call. */
export const agentAutomaticApproval = (setting: number | "until-disabled" | null) =>
  inOrder("approval", () => invoke<void>("agent_automatic_approval", { setting }));

/** `ticket` lets `agentProcHealth` confirm this write if its own reply goes missing. */
export const agentProcSend = (id: string, line: string, ticket?: number) =>
  invoke<void>("agent_proc_send", { id, line, ticket });

/** End-of-input without killing the process. */
export const agentProcCloseStdin = (id: string) =>
  invoke<void>("agent_proc_close_stdin", { id });

/** Reconnecting a shared Codex proxy must leave its provider-owned work running. */
export const agentProcStop = (id: string, preserveCodexWork = false) =>
  invoke<void>("agent_proc_stop", { id, preserveCodexWork });

/** Open only a local Codex conversation through the official desktop URL handler. */
export const openCodexDesktop = (threadId: string | null, cwd: string, prompt?: string) =>
  invoke<void>("open_codex_desktop", { threadId, cwd, prompt });

/** Per-thread MCP settings that reach the ChatGPT desktop app's browser and Computer Use host. */
export interface CodexDesktopBridge {
  /** Changes when the desktop app restarts with a new pipe or signing key. */
  fingerprint: string;
  config: Record<string, unknown>;
}

export const codexDesktopBridge = (codexHome: string | null) =>
  invoke<CodexDesktopBridge | null>("codex_desktop_bridge", { codexHome });

export const agentCodexAuthSync = (id: string, signedIn: boolean) =>
  invoke<"unchanged" | "deferred" | "restarted">("agent_codex_auth_sync", { id, signedIn });

/** True when the shell for `id` has a child process (a command still running). */
export const ptyIsBusy = (id: string) => invoke<boolean>("pty_is_busy", { id });

/** True when any of the listed sessions has a command still running. */
export const ptyAnyBusy = (ids: string[]) => invoke<boolean>("pty_any_busy", { ids });
