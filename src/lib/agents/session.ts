import { agentModes } from "../agentModelMenu";
import { backgroundProcessOwners } from "../agentProcesses";
import { Channel, invoke } from "@tauri-apps/api/core";
import { workspaceRecovery, type AgentRecovery } from "../workspaceRecovery";

import {
  agentProcCloseStdin,
  agentProcProbe,
  agentProcSend,
  agentProcStart,
  agentProcAttach,
  agentProcSequence,
  agentProcHealth,
  agentProcStop,
  agentCodexAuthSync,
  openCodeModelsRefresh,
  codexDesktopBridge,
  openCodexDesktop,
  openUrl,
  type AgentFrame,
  type ProcessSnapshot,
  type SystemMemory,
} from "../ipc";
import type { AdapterContext, AgentAdapter, AntigravitySubagentUpdate, ClaudeSubagentSnapshot } from "./adapter";
import {
  completionDetailsFromState,
  type AgentCompletionDetails,
} from "../mobileCompletion";
import {
  isAuthenticationFailure,
  nativeAuthCommand,
  type AgentAuthAction,
} from "./auth";
import { createAcpAdapter } from "./adapters/acp";
import { createClaudeAdapter } from "./adapters/claude";
import { createCodexAdapter } from "./adapters/codex";
import { ProtocolWriter } from "./protocolWriter";
import { AGENTS, agentPresentation, agentSpawnEnv } from "./catalog";
import {
  applyEvent,
  clampEnd,
  MAX_TEXT,
  MAX_TOOL_OUTPUT,
  didStatusEnterIdle,
  isAnnounceableTurn,
  isTurnEnd,
  type AgentEvent,
  type TurnAnnounceInput,
} from "./events";
import { hasActiveSubagents } from "./subagents";
import { hasBackgroundWork, hasRuntimeWork } from "./activity";
import { latest as latestSession, rememberTitle, transcript as sessionTranscript } from "./history";
import { AGENT_PROGRAMS, freshAgentLaunch, type AgentLaunch } from "./launch";
import {
  CLAUDE_AI_LOGIN_SHADOWED_NOTICE,
  claudeChromeArgs,
  getCachedClaudeChromeDefault,
  loadClaudeChromeDefault,
  loadClaudeSettingsDefaults,
  shadowsClaudeAiLogin,
} from "./claudeSettings";
import {
  CODEX_CAPACITY_REPLY_DELAY_MS,
  codexCapacityReplySettings,
  isCodexCapacityError,
  type CodexCapacityReplySettings,
} from "./capacityReply";
import {
  preferenceScope,
  rememberConfigurationChoice,
  rememberedBaseEffort,
  rememberPreferences,
  withRememberedPreferences,
} from "./preferences";
import {
  claudexDefaultModel,
  fallbackCommands,
  fallbackModels,
  formatSessionUsage,
  isClaudexProgram,
} from "./slashCatalog";
import { discoverLocalSkills } from "./localSkills";
import {
  emptyUsage,
  findModelChoice,
  type AgentAccessMode,
  type AgentId,
  type AgentFollowupMode,
  type AgentImageAttachment,
  type AgentItem,
  type AgentModelChoice,
  type AgentPrompt,
  type AgentQuestionAnswer,
  type AgentSessionState,
} from "./types";

/**
 * One agent session per terminal.
 *
 * A session outlives the React tree that renders it — panes remount on every
 * split, drag, and zoom, exactly like the terminals this module sits beside —
 * so the state lives here and components subscribe to it. That is the same
 * arrangement `terminals.ts` uses for xterm, for the same reason.
 */

const runtimeWindow = globalThis.window;
const TAURI_RUNTIME =
  typeof runtimeWindow !== "undefined" && "__TAURI_INTERNALS__" in runtimeWindow;
/** Fast enough to look live without making Markdown and long timelines render at 60 fps. */
const STREAM_FLUSH_INTERVAL_MS = 50;

interface Session {
  pendingTitle?: string;
  termId: string;
  instanceId: string;
  frameSequence: number;
  handlingFrame: boolean;
  /** The channel the native side currently writes to; replaced on reattach. */
  channel: Channel<AgentFrame> | null;
  /** Polls the native cursor so a channel that silently stopped delivering is replaced. */
  deliveryWatch: ReturnType<typeof setInterval> | null;
  /** Local cursor seen behind the native one on the previous poll. */
  deliveryStalledAt: number | null;
  deliveryFailures: number;
  retryDeliveryAt: number;
  reattaching: boolean;
  /** Polls the native registry so a process that died unannounced is noticed. */
  healthWatch: ReturnType<typeof setInterval> | null;
  /** Consecutive polls that found the process gone while the session looked live. */
  healthMisses: number;
  frameFailureReported: boolean;
  state: AgentSessionState;
  adapter: AgentAdapter;
  /** Picker, slash menu and focus events may all occur on the same click. */
  lastModelRequest?: number;
  context: AdapterContext;
  launch: AgentLaunch;
  /** Diagnostics kept only to explain a start that never got anywhere. */
  stderr: string[];
  /** Prompts submitted before the handshake finished or while a turn runs. */
  queued: Array<{ id: string; prompt: AgentPrompt; echoed: boolean }>;
  /** Stop suspends queued work until another explicit send, including after recovery. */
  queuePaused: boolean;
  /** An unsent prompt awaits an explicit retry after a rejected selection. */
  configurationBlocked: boolean;
  /** The provider may echo the user before reporting that work has started. */
  dispatching?: boolean;
  protocolWriter: ProtocolWriter;
  /** Reserves the surface while outstanding requests settle before reconnection. */
  reconnecting: boolean;
  /** Preserve actual activity while Codex reports temporary startup and history states. */
  recoveryWork?: boolean;
  /** Keep late RPC completion from reviving a terminal transport failure. */
  connectionError: string | null;
  /** Unsent composer content, so a pane remount never loses a draft. */
  draft: string;
  draftImages: AgentImageAttachment[];
  /**
   * Prompts from the current conversation (oldest first). Used by ↑/↓ history
   * in the custom agent composer — same idea as the shell's per-pane history.
   */
  promptHistory: string[];
  /**
   * A conversation to pick up as soon as the handshake finishes. Resuming
   * before the agent is ready would be answered with "no session", and the
   * user may have asked for it (`--continue`) before there was a protocol to
   * ask on.
   */
  pendingResume: { id: string; title: string; silent?: boolean } | null;
  restoring: boolean;
  recovery: AgentRecovery | null;
  /** Coalesces streamed deltas into one notification per frame. */
  notifyHandle: number | null;
  /** Coalesces reducer work too, so a fast stream cannot outrun WebView2's GC. */
  streamFlushHandle: number | null;
  streamEvents: Map<string, AgentEvent>;
  /**
   * The user interrupted the turn in flight. The idle that follows is them
   * stopping the agent, not the agent finishing, so it must not be announced.
   */
  interrupted: boolean;
  /**
   * A user action owns the current working stretch: a new prompt, a steer, or
   * rejoining live work. Cleared on idle so a later synthetic transition
   * cannot reuse it and announce work nobody requested.
   */
  userInitiatedTurn: boolean;
  /**
   * An authoritative turn end received while resume history was still being
   * hydrated. Announce it when loading finishes instead of confusing it with
   * the resume handshake's own synthetic idle transition.
   */
  deferredTurnEnd: TurnAnnounceInput | null;
  /** A picker command is negotiating with the CLI without becoming a chat turn. */
  configuring: boolean;
  preparing: {
    id: string;
    prompt: AgentPrompt;
    echoed: boolean;
    model: string | null;
    effort: string | null;
  } | null;
  /** Tracks whether a provider-native config turn such as Claude `/effort` worked. */
  configurationTurn: {
    kind: "model" | "effort";
    value: string;
    succeeded: boolean;
    resolve: (succeeded: boolean) => void;
  } | null;
  /** Increments whenever real user work starts, invalidating late picker notices. */
  interactionEpoch: number;
  capacityReplyTimer: number | null;
  /** Deadline for the second Ctrl+C in this session. */
  exitArmedUntil: number;
  /** Prevent late protocol frames from requesting the same native handoff. */
  authHandoff: boolean;
  /** Side responses the user already dismissed while their request was in flight. */
  dismissedSideQuestions: Set<string>;
  /** Wall-clock ms of the newest user interaction or live agent update. */
  lastActivityAt: number;
  disposed: boolean;
}

const sessions = new Map<string, Session>();
const teardowns = new Map<string, Promise<void>>();
/** Last discovered live model catalog per CLI scope so switches populate immediately. */
const cachedModelsByScope = new Map<string, AgentModelChoice[]>();
/** Bound recurring failures across replacement Session objects. */
const reconnectAttempts = new Map<string, { count: number; startedAt: number }>();
const MAX_RECONNECT_ATTEMPTS = 3;
const RECONNECT_WINDOW_MS = 60_000;
const recoveryTimers = new Map<string, ReturnType<typeof setTimeout>>();

/** Exclude an incompatible inherited level from sibling and recovery commands. */
function launchSelection({ state, preparing }: Session) {
  const stagedModel = state.nextModel ?? preparing?.model;
  const model = stagedModel ?? state.model;
  const choice = stagedModel && findModelChoice(stagedModel, state.models);
  const inherited = choice && choice.reportsEfforts !== false && state.effort &&
    !choice.efforts.includes(state.effort) ? null : state.effort;
  return { model, effort: state.nextEffort ?? preparing?.effort ?? inherited };
}

/** True while the session holds work that should survive or reconnect on reload. */
function sessionHasActiveWork(state: AgentSessionState): boolean {
  return (
    state.status === "working" ||
    state.status === "waiting" ||
    hasActiveSubagents(state.items) ||
    state.goal?.status === "active" ||
    hasRuntimeWork(state)
  );
}

function pendingRuntime(session: Session) {
  return session.restoring && !session.channel ? session.recovery?.runtime : undefined;
}

function checkpoint(session: Session): void {
  if (session.handlingFrame) { scheduleCheckpoint(session); return; }
  // The protocol cursor and adapter state must describe the same painted data.
  flushStreamEvents(session);
  const timer = recoveryTimers.get(session.termId);
  if (timer) clearTimeout(timer);
  recoveryTimers.delete(session.termId);
  if (session.disposed) return;
  // Empty Codex threads have an id but no resumable rollout on disk yet.
  const sessionId = session.pendingResume?.id ??
    (session.restoring ? session.launch.resumeId :
      session.state.agent === "codex" && !session.launch.resumeId &&
          !session.state.items.some((item) => item.kind === "user")
        ? null : session.state.sessionId);
  const { items: _items, pending: _pending, ...runtimeState } = session.state;
  // During attach the visible state is provisional. Keep the saved process
  // state and cursor intact even if the user edits the draft or queues a prompt.
  const attaching = pendingRuntime(session);
  const activeWork = attaching ? session.recovery?.activeWork :
    session.recoveryWork ?? sessionHasActiveWork(session.state);
  workspaceRecovery.update(session.termId, { agent: {
    ...(session.adapter.checkpoint ? { runtime: attaching ?? {
      instanceId: session.instanceId,
      sequence: session.frameSequence,
      adapter: session.adapter.checkpoint(),
      userInitiatedTurn: session.userInitiatedTurn,
      interrupted: session.interrupted,
      state: runtimeState,
    } } : {}),
    launch: {
      ...session.launch,
      prompt: null,
      resume: false,
      // Never relaunch the provider with the choice it just rejected.
      ...(session.configurationBlocked
        ? { model: session.state.model, effort: session.state.effort }
        : launchSelection(session)),
      accessMode: session.state.accessMode,
      serviceTier: session.state.serviceTier,
    },
    cwd: session.state.cwd,
    sessionId,
    draftThreadId: session.state.draftThreadId,
    draft: session.draft,
    continuation: session.state.continuation,
    images: session.draftImages,
    history: session.promptHistory,
    queued: [
      ...(session.preparing ? [{
        id: session.preparing.id, prompt: session.preparing.prompt, echoed: session.preparing.echoed,
      }] : []),
      ...session.queued,
    ],
    queuePaused: session.queuePaused,
    configurationBlocked: session.configurationBlocked,
    items: session.restoring && session.recovery ? session.recovery.items : session.state.items,
    usage: session.state.usage,
    goal: session.state.goal,
    serviceTier: session.state.serviceTier,
    ...(activeWork ? { activeWork: true } : {}),
  } });
}

export function flushRecovery(): void {
  for (const session of sessions.values()) {
    flushStreamEvents(session);
    // Every notification and sequenced frame queues a checkpoint. Immediate
    // edits already updated the recovery store. A focus change must not turn
    // unchanged sessions into dirty panes and serialize all their transcripts.
    if (recoveryTimers.has(session.termId) || !workspaceRecovery.get(session.termId)?.agent) {
      checkpoint(session);
    }
  }
  // Also flush shell drafts and schedules when there are no agent sessions.
  workspaceRecovery.flush();
}

function scheduleCheckpoint(session: Session): void {
  if (!session.disposed && !recoveryTimers.has(session.termId)) {
    const delay =
      sessions.size <= 1 && session.state.items.length <= 50
        ? 250
        : Math.min(1_500, 250 + sessions.size * 150 + Math.floor(session.state.items.length / 20) * 100);
    recoveryTimers.set(session.termId, setTimeout(() => checkpoint(session), delay));
  }
}

/** Scheduled sends must wait until the original conversation is ready. */
export function readyForScheduledSend(termId: string): boolean {
  const session = sessions.get(termId);
  return !!session && !session.disposed && !session.pendingResume && !session.restoring &&
    !session.state.loadingHistory && !session.state.authenticationRequired &&
    session.state.status === "idle" && !hasActiveSubagents(session.state.items);
}
let followupMode: AgentFollowupMode = "queue";
let capacityReply = codexCapacityReplySettings();
let queuedPromptSequence = 0;

function cancelCapacityReply(session: Session): void {
  if (session.capacityReplyTimer === null) return;
  runtimeWindow.clearTimeout(session.capacityReplyTimer);
  session.capacityReplyTimer = null;
}

export function setCodexCapacityReply(settings: CodexCapacityReplySettings): void {
  const next = codexCapacityReplySettings(settings);
  if (!next.enabled || next.message !== capacityReply.message) {
    for (const session of sessions.values()) cancelCapacityReply(session);
  }
  capacityReply = next;
}

function scheduleCapacityReply(session: Session, event: AgentEvent): void {
  if (session.state.agent !== "codex" || !capacityReply.enabled ||
      !capacityReply.message.trim() || session.capacityReplyTimer !== null ||
      session.restoring || session.pendingResume || session.state.loadingHistory ||
      session.configuring || session.interrupted || session.queued.length > 0 ||
      event.type !== "notice" || event.tone !== "error" || event.transient ||
      !isCodexCapacityError(event.text)) return;

  const epoch = session.interactionEpoch;
  const sessionId = session.state.sessionId;
  session.capacityReplyTimer = runtimeWindow.setTimeout(() => {
    session.capacityReplyTimer = null;
    if (sessions.get(session.termId) !== session || session.disposed ||
        !capacityReply.enabled || !capacityReply.message.trim() ||
        session.interactionEpoch !== epoch || session.state.sessionId !== sessionId ||
        !readyForScheduledSend(session.termId) || session.configuring ||
        session.interrupted || session.queued.length > 0) return;
    submit(session.termId, capacityReply.message, [], "default", { preserveDraft: true });
  }, CODEX_CAPACITY_REPLY_DELAY_MS);
}

function nextQueuedPromptId(): string {
  queuedPromptSequence += 1;
  return `queued-${Date.now().toString(36)}-${queuedPromptSequence.toString(36)}`;
}

export function setFollowupMode(mode: AgentFollowupMode): void {
  followupMode = mode;
}

export function getFollowupMode(): AgentFollowupMode {
  return followupMode;
}
/**
 * Subscribers per pane, kept outside the session they watch.
 *
 * Resuming a Claude conversation means relaunching the CLI, which replaces the
 * `Session` object behind a pane that never unmounted. Listeners stored on the
 * session would go with it and the pane would freeze on the old transcript, so
 * they live here — keyed by terminal id, which is the thing that persists.
 */
const paneListeners = new Map<string, Set<() => void>>();
const globalListeners = new Set<() => void>();
const turnEndListeners = new Set<(termId: string) => void>();
const turnStartListeners = new Set<(termId: string) => void>();
export interface AgentAuthRequest {
  termId: string;
  agent: AgentId;
  action: AgentAuthAction | "native";
  command: string;
}
const authRequestListeners = new Set<(request: AgentAuthRequest) => void>();

/**
 * "This pane finished a turn, or is now blocked on the user."
 *
 * The protocol says so directly here — no log tailing, no heuristics — which
 * makes it the most precise completion signal in the app. `terminals` turns it
 * into the same sound and unread marker a raw CLI pane gets. Only announceable
 * ends are forwarded — see {@link isAnnounceableTurn}.
 */
export function subscribeTurnEnd(callback: (termId: string) => void): () => void {
  turnEndListeners.add(callback);
  return () => turnEndListeners.delete(callback);
}

/**
 * "This pane just began working on a user-facing turn."
 *
 * Used to start the completion-duration clock per turn rather than once at
 * session launch — otherwise a short `/effort` after a long session looks like
 * a job that ran for the whole session.
 */
export function subscribeTurnStart(callback: (termId: string) => void): () => void {
  turnStartListeners.add(callback);
  return () => turnStartListeners.delete(callback);
}

const firstPromptListeners = new Set<(termId: string, text: string) => void>();

/**
 * "The user just sent this conversation's first prompt."
 *
 * Fires from {@link submit} only, so replayed, restored and resumed history
 * never counts. `text` is exactly what was submitted, including any handoff
 * context the composer appended.
 */
export function subscribeFirstPrompt(callback: (termId: string, text: string) => void): () => void {
  firstPromptListeners.add(callback);
  return () => firstPromptListeners.delete(callback);
}

function isFirstPrompt(session: Session): boolean {
  return !session.restoring && !session.pendingResume && !session.state.loadingHistory &&
    session.queued.length === 0 && !session.state.items.some((item) => item.kind === "user");
}

function announceFirstPrompt(session: Session, text: string): void {
  for (const listener of [...firstPromptListeners]) {
    try { listener(session.termId, text); }
    catch (error) { console.warn("first prompt listener", error); }
  }
}

/** Ask the terminal owner to replace the headless process with native auth. */
export function subscribeAuthRequest(
  callback: (request: AgentAuthRequest) => void,
): () => void {
  authRequestListeners.add(callback);
  return () => authRequestListeners.delete(callback);
}

function handoffToNativeAuth(session: Session, action: AgentAuthAction): boolean {
  if (session.authHandoff || authRequestListeners.size === 0) return false;
  session.authHandoff = true;
  const request: AgentAuthRequest = {
    termId: session.termId,
    agent: session.state.agent,
    action,
    command: nativeAuthCommand(session.state.agent, action),
  };
  for (const listener of [...authRequestListeners]) listener(request);
  return true;
}

function announceTurnEnd(session: Session): void {
  for (const listener of turnEndListeners) listener(session.termId);
}

function announceTurnStart(session: Session): void {
  for (const listener of turnStartListeners) listener(session.termId);
}

/**
 * Facts about the turn that just became idle, read from the transcript.
 *
 * Walks back from the newest item to the latest user message — that stretch is
 * the turn. Notices alone are not tools; `/effort`-style handlers use them to
 * confirm, and those stays silent via {@link isMetaSlashCommand}.
 */
function inspectTurn(items: AgentItem[]): {
  usedTools: boolean;
  userText: string | null;
} {
  let usedTools = false;
  let userText: string | null = null;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.kind === "user") {
      userText = item.text;
      break;
    }
    if (item.kind === "tool") usedTools = true;
  }
  return { usedTools, userText };
}

/** Subscribe to "any session appeared, changed, or ended". */
export function subscribeAll(callback: () => void): () => void {
  globalListeners.add(callback);
  return () => globalListeners.delete(callback);
}

export function subscribe(termId: string, callback: () => void): () => void {
  let listeners = paneListeners.get(termId);
  if (!listeners) {
    listeners = new Set();
    paneListeners.set(termId, listeners);
  }
  listeners.add(callback);
  return () => {
    listeners.delete(callback);
    if (listeners.size === 0) paneListeners.delete(termId);
  };
}

// A generated name can arrive before the provider assigns its session ID.
// Keep it on this session instance so a replacement chat cannot inherit it.
export function rememberThreadTitle(termId: string, title: string): void {
  const session = sessions.get(termId);
  if (!session || session.disposed) return;
  const { agent, cwd, sessionId } = session.state;
  const id = session.pendingResume?.id ?? sessionId ?? session.launch.resumeId;
  if (id) rememberTitle(agent, cwd, id, title);
  else session.pendingTitle = title;
}

export function get(termId: string): AgentSessionState | null {
  return sessions.get(termId)?.state ?? null;
}

/** Sidebar and mobile activity exclude automatic startup and transcript replay.
 * Keep actual session readiness separate so a prompt cannot race the handshake. */
export function listedStatus(termId: string): AgentSessionState["status"] | null {
  const session = sessions.get(termId);
  if (!session) return null;
  const { status, items } = session.state;
  if (session.recoveryWork === false && (status === "starting" || status === "working" || status === "idle")) {
    return "idle";
  }
  return status === "idle" && hasActiveSubagents(items) ? "working" : status;
}

/** True when a pane's agent process is suspended and its state rests in recovery. */
export function isHibernated(termId: string): boolean {
  return !sessions.has(termId) && Boolean(workspaceRecovery.get(termId)?.agent);
}

// Recovery replaces AgentRecovery objects on edits. Reusing the projection lets
// mobile and the sidebar share one model catalog and one compact preview per
// sleeping thread, without retaining closed threads.
const suspendedViews = new WeakMap<AgentRecovery, {
  state: AgentSessionState;
  catalog: AgentModelChoice[] | undefined;
}>();

/**
 * Read-only projection of a suspended agent thread from its saved snapshot.
 * Used by sidebar rows, follow-ups, and mobile sync without spawning the CLI.
 */
export function hibernatedState(termId: string): AgentSessionState | null {
  if (sessions.has(termId)) return null;
  const saved = workspaceRecovery.get(termId)?.agent;
  if (!saved) return null;
  const catalog = cachedModelsByScope.get(preferenceScope(saved.launch));
  const cached = suspendedViews.get(saved);
  if (cached && cached.state.termId === termId && cached.catalog === catalog) return cached.state;
  const presentation = agentPresentation(saved.launch.agent, saved.launch.program);
  const state: AgentSessionState = {
    termId,
    agent: saved.launch.agent,
    program: saved.launch.program,
    label: presentation.label,
    continuation: saved.continuation,
    mark: presentation.mark,
    accent: presentation.accent,
    status: "idle",
    workStartedAt: null,
    lastWorkedForMs: null,
    cwd: saved.cwd,
    model: saved.launch.model,
    effort: saved.launch.effort,
    serviceTier: saved.serviceTier ?? saved.launch.serviceTier ?? null,
    accessMode: saved.launch.accessMode ?? "default",
    models: catalog ??
      fallbackModels(saved.launch.agent, saved.launch.program),
    sessionId: saved.sessionId,
    draftThreadId: saved.draftThreadId,
    goal: saved.goal ?? null,
    items: saved.items,
    pending: saved.queued.map((entry) => ({ ...entry.prompt, id: entry.id })),
    permission: null,
    usage: saved.usage,
    error: null,
    commands: fallbackCommands(saved.launch.agent, saved.launch.program),
    started: saved.items.length > 0,
  };
  suspendedViews.set(saved, { state, catalog });
  return state;
}

// The periodic scan and the pre-suspension scan can finish out of order.
let lastProcessScan = 0;
export function observeProcesses(snapshot: ProcessSnapshot): ReadonlySet<number> | undefined {
  if (snapshot.scanned_at < lastProcessScan) return;
  lastProcessScan = snapshot.scanned_at;
  const stalled = new Set<number>();
  for (const session of sessions.values()) {
    if (session.disposed || !session.adapter.observeProcesses) continue;
    session.adapter.observeProcesses(session.state, snapshot, session.context);
    for (const task of session.state.runtimeTasks ?? []) {
      if (task.stalledPid && snapshot.processes.some(p =>
        p.pid === task.stalledPid && p.owner_id === session.termId && p.owner_kind === "agent")) {
        stalled.add(task.stalledPid);
      }
    }
  }
  const owners = backgroundProcessOwners(snapshot.processes, id => get(id)?.items, stalled);
  for (const session of sessions.values()) {
    const active = owners.has(session.termId);
    if (session.disposed || !!session.state.hasBackgroundProcess === active) continue;
    session.state = { ...session.state, hasBackgroundProcess: active };
    session.lastActivityAt = Date.now();
    notifyNow(session);
  }
  return stalled;
}

/** Check daemon-owned jobs that a local process-tree snapshot cannot see. */
export async function confirmIdle(termId: string): Promise<boolean> {
  const session = sessions.get(termId);
  if (!session || !canHibernate(termId)) return false;
  if (await session.adapter.hasBackgroundTerminals?.(session.context)) return false;
  return sessions.get(termId) === session && canHibernate(termId);
}

/** Last observed user interaction or live agent update timestamp (ms). */
export function lastActivityAt(termId: string): number | null {
  return sessions.get(termId)?.lastActivityAt ?? null;
}

/** True when `termId` is an idle live session that can safely suspend and resume later. */
export function canHibernate(termId: string): boolean {
  const session = sessions.get(termId);
  if (!session || session.disposed) return false;
  if (session.state.status !== "idle") return false;
  if (
    session.restoring ||
    session.reconnecting ||
    session.reattaching ||
    session.configuring ||
    session.preparing !== null ||
    session.pendingResume !== null ||
    session.connectionError !== null ||
    session.protocolWriter.failure !== null ||
    session.authHandoff ||
    session.capacityReplyTimer !== null ||
    session.queued.length > 0 ||
    session.state.pending.length > 0 ||
    session.state.loadingHistory ||
    session.state.authenticationRequired ||
    session.state.permission !== null ||
    session.state.goal?.status === "active" ||
    hasActiveSubagents(session.state.items) ||
    session.state.sideConversation?.turns.some((turn) => turn.status === "asking") ||
    hasRuntimeWork(session.state)
  ) {
    return false;
  }
  const hasConversation =
    session.state.items.some((item) => item.kind === "user") ||
    Boolean(session.launch.resumeId);
  if (!hasConversation) return true;
  const sessionId = session.state.sessionId ?? session.launch.resumeId;
  return Boolean(sessionId) && session.adapter.canResume?.() === true;
}

/** A submitted prompt is waiting for its staged configuration to finish. */
export function isPreparingPrompt(termId: string): boolean {
  return Boolean(sessions.get(termId)?.preparing);
}

/** Content safe to hand to the encrypted mobile-notification transport. */
export function completionDetails(termId: string): AgentCompletionDetails | null {
  const state = sessions.get(termId)?.state;
  if (!state) return null;
  return completionDetailsFromState(state);
}

export function isActive(termId: string): boolean {
  return sessions.has(termId);
}

/** Every terminal currently showing the custom agent UI. */
export function activeTermIds(): string[] {
  return [...sessions.keys()];
}

export function getDraft(termId: string): string {
  return sessions.get(termId)?.draft ?? workspaceRecovery.get(termId)?.agent?.draft ?? "";
}

/** True when the composer holds unsent text or images. */
export function hasDraft(termId: string): boolean {
  return !!getDraft(termId).trim() || getDraftImages(termId).length > 0;
}

export function setDraft(termId: string, text: string): void {
  const session = sessions.get(termId);
  if (!session || session.draft === text) return;
  const had = hasDraft(termId);
  session.draft = text;
  session.lastActivityAt = Date.now();
  checkpoint(session);
  // The sidebar's Drafts filter only cares when a draft starts or ends.
  if (hasDraft(termId) !== had) notify(session);
}

export function setContinuation(termId: string, continuation?: AgentSessionState["continuation"]) {
  const session = sessions.get(termId);
  if (!session || session.state.continuation === continuation) return;
  session.state = { ...session.state, continuation };
  session.lastActivityAt = Date.now();
  notifyNow(session);
}

export function getDraftImages(termId: string): AgentImageAttachment[] {
  return sessions.get(termId)?.draftImages ?? workspaceRecovery.get(termId)?.agent?.images ?? [];
}

export function setDraftImages(termId: string, images: AgentImageAttachment[]): void {
  const session = sessions.get(termId);
  if (!session) return;
  const had = hasDraft(termId);
  session.draftImages = [...images];
  session.lastActivityAt = Date.now();
  checkpoint(session);
  if (hasDraft(termId) !== had) notify(session);
}

/** Max prompts kept for per-pane ↑/↓ history in the agent composer. */
const MAX_PROMPT_HISTORY = 200;

/**
 * Record a submitted prompt for ↑/↓ navigation. Consecutive duplicates collapse
 * to a single newest entry (shell-style). Empty/whitespace-only is ignored.
 */
function recordPromptHistory(session: Session, text: string): void {
  const trimmed = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trimEnd();
  if (!trimmed.trim()) return;
  const last = session.promptHistory[session.promptHistory.length - 1];
  if (last === trimmed) return;
  session.promptHistory = [...session.promptHistory, trimmed].slice(-MAX_PROMPT_HISTORY);
}

/**
 * Prompts from this conversation, including resumed turns, oldest first.
 * Distinct from the follow-up queue and from the transcript items.
 */
export function localPromptHistory(termId: string): readonly string[] {
  return sessions.get(termId)?.promptHistory ?? [];
}

const dirtyNotifyPanes = new Set<string>();
let notifyFrameHandle: number | null = null;

function cancelPendingNotifyFrameIfEmpty(): void {
  if (dirtyNotifyPanes.size === 0 && notifyFrameHandle !== null) {
    runtimeWindow.cancelAnimationFrame(notifyFrameHandle);
    notifyFrameHandle = null;
  }
}

function clearPendingPaneNotify(session: Session): void {
  dirtyNotifyPanes.delete(session.termId);
  session.notifyHandle = null;
  cancelPendingNotifyFrameIfEmpty();
}

function announcePane(termId: string): void {
  const listeners = paneListeners.get(termId);
  if (listeners) for (const listener of [...listeners]) listener();
}

function announce(termId: string): void {
  announcePane(termId);
  for (const listener of [...globalListeners]) listener();
}

function notify(session: Session): void {
  scheduleCheckpoint(session);
  dirtyNotifyPanes.add(session.termId);
  if (notifyFrameHandle !== null) {
    session.notifyHandle = notifyFrameHandle;
    return;
  }
  notifyFrameHandle = runtimeWindow.requestAnimationFrame(() => {
    notifyFrameHandle = null;
    const panes = [...dirtyNotifyPanes];
    dirtyNotifyPanes.clear();
    for (const termId of panes) {
      const target = sessions.get(termId);
      if (target) target.notifyHandle = null;
      announcePane(termId);
    }
    for (const listener of [...globalListeners]) listener();
  });
  session.notifyHandle = notifyFrameHandle;
}

/** Flush any pending notification immediately — used when a session ends. */
function notifyNow(session: Session): void {
  scheduleCheckpoint(session);
  clearPendingPaneNotify(session);
  announce(session.termId);
}

function streamEventKey(event: AgentEvent): string | null {
  if (event.type === "assistant-delta" || event.type === "thinking-delta") {
    return `${event.type}:${event.id}`;
  }
  if (
    event.type === "tool" &&
    event.outputDelta !== undefined &&
    event.output === undefined &&
    event.changes === undefined &&
    event.subagent === undefined &&
    event.subagentItem === undefined
  ) {
    return `tool-output:${event.callId}`;
  }
  if (
    event.type === "tool" &&
    event.status === undefined &&
    event.name === undefined &&
    event.tool === undefined &&
    event.title === undefined &&
    event.command === undefined &&
    event.output === undefined &&
    event.outputDelta === undefined &&
    event.changes === undefined &&
    event.subagentItem === undefined &&
    event.subagentMessage === undefined &&
    event.subagent !== undefined &&
    event.subagent.items === undefined
  ) {
    return `subagent-meta:${event.callId}`;
  }
  return null;
}

function mergeStreamEvent(previous: AgentEvent | undefined, event: AgentEvent): AgentEvent {
  // Bound the pending batch too. Background WebView timers can be delayed,
  // so the reducer's eventual clamp alone cannot bound a fast native stream.
  if (event.type === "assistant-delta" || event.type === "thinking-delta") {
    const earlier = previous?.type === event.type ? previous.text : "";
    return { ...event, text: clampEnd(earlier + event.text, MAX_TEXT) };
  }
  if (event.type === "tool" && event.subagent !== undefined) {
    const earlier = previous?.type === "tool" ? previous.subagent : undefined;
    return { ...event, subagent: { ...earlier, ...event.subagent } };
  }
  if (event.type === "tool") {
    const earlier = previous?.type === "tool" ? previous.outputDelta ?? "" : "";
    return { ...event, outputDelta: clampEnd(earlier + (event.outputDelta ?? ""), MAX_TOOL_OUTPUT) };
  }
  return event;
}

function flushStreamEvents(session: Session): void {
  if (session.streamFlushHandle !== null) {
    runtimeWindow.clearTimeout(session.streamFlushHandle);
    session.streamFlushHandle = null;
  }
  if (session.streamEvents.size === 0) return;
  const events = [...session.streamEvents.values()];
  session.streamEvents.clear();
  for (const event of events) emitNow(session, event);
}

function createAdapter(agent: AgentId): AgentAdapter {
  switch (AGENTS[agent].protocol) {
    case "claude-stream-json":
      return createClaudeAdapter();
    case "codex-app-server":
      return createCodexAdapter(TAURI_RUNTIME ? {
        desktopBridge: codexDesktopBridge,
        persistentCatalog: (codexHome) => invoke("codex_persistent_catalog", { codexHome }),
        recoverAudio: (source) => invoke("codex_recover_audio", source),
      } : {});
    case "acp":
      return createAcpAdapter(agent);
  }
}

/**
 * Which agents are installed.
 *
 * Probed once and cached: the answer gates whether typing `claude` opens the
 * custom UI, so it has to be available synchronously by the time a command is
 * submitted, and a PATH lookup does not change while the app is open.
 */
let availabilityProbe: Promise<Set<string>> | null = null;
let availablePrograms: Set<string> = new Set();
let availabilityKnown = false;

/**
 * One refresh per WebView lifetime. React remounts and an OpenCode launch can
 * both request it, so keep the shared promise and let the launch await the
 * same work the app boot already started.
 */
let openCodeModelsRefreshTask: Promise<void> | null = null;

export function refreshOpenCodeModels(): Promise<void> {
  if (!TAURI_RUNTIME) return Promise.resolve();
  if (!openCodeModelsRefreshTask) {
    openCodeModelsRefreshTask = openCodeModelsRefresh().catch(() => {
      // OpenCode is optional, may be offline, or may not have OpenRouter set
      // up. None of those should make Duckweed startup noisy or unusable.
    });
  }
  return openCodeModelsRefreshTask;
}

function nativeResumeCommand(agent: AgentId, program: string, sessionId: string | null): string {
  if (!sessionId) return program;
  const quoted = ` "${sessionId.replace(/"/g, '\\"')}"`;
  switch (agent) {
    case "codex":
      return `${program} resume${quoted}`;
    case "opencode":
      return `${program} --session${quoted}`;
    case "antigravity":
      return `${program} --conversation${quoted}`;
    case "claude":
    case "cursor":
    case "grok":
      return `${program} --resume${quoted}`;
  }
}

/** Replace the structured harness with the provider's native terminal UI. */
export function handoffToNative(termId: string): boolean {
  const session = sessions.get(termId);
  if (!session || session.disposed || session.authHandoff || authRequestListeners.size === 0) {
    return false;
  }
  if (session.state.status === "working" || session.state.status === "waiting") return false;
  session.authHandoff = true;
  const program = session.launch.program;
  // Codex gives `thread/start` an id before the first turn, but that empty
  // thread is not written to its resumable session store. Passing the
  // provisional id to `codex resume` exits with "No saved session found".
  // Once a user turn exists the rollout has been persisted and the id is safe
  // to hand to the native CLI. Other providers persist their session during
  // the handshake, so keep their existing behaviour.
  const id =
    session.state.agent === "codex" &&
    !session.state.items.some((item) => item.kind === "user")
      ? null
      : session.state.sessionId;
  const command = nativeResumeCommand(session.state.agent, program, id);
  const request: AgentAuthRequest = {
    termId,
    agent: session.state.agent,
    action: "native",
    command,
  };
  for (const listener of [...authRequestListeners]) listener(request);
  return true;
}

/** The terminal fallback cannot establish the desktop app's browser authorization. */
export async function continueInCodexDesktop(termId: string): Promise<boolean> {
  const session = sessions.get(termId);
  if (!session || session.disposed || session.state.agent !== "codex" ||
      session.state.status === "starting" || session.state.status === "working" ||
      session.state.status === "waiting" || session.configuring || session.reconnecting) return false;
  const persisted = session.state.items.some((item) => item.kind === "user");
  try {
    // Keep this pane, its queue, and drafts intact if the OS handler fails.
    // Opening the desktop app must never restart the shared daemon.
    const threadId = persisted ? session.adapter.desktopThreadId?.() ?? session.state.sessionId : null;
    await openCodexDesktop(threadId, session.state.cwd, persisted ? undefined : session.draft);
    return true;
  } catch (error) {
    emit(session, { type: "notice", tone: "error", text: `Could not open Codex desktop: ${String(error)}` });
    return false;
  }
}

/** Synchronous view of already-probed binaries so provider switches never await unnecessarily. */
export function getAvailablePrograms(): ReadonlySet<string> | null {
  return availabilityKnown ? availablePrograms : null;
}

export function probeAvailability(): Promise<Set<string>> {
  if (availabilityProbe) return availabilityProbe;
  if (!TAURI_RUNTIME) {
    availabilityProbe = Promise.resolve(new Set());
    return availabilityProbe;
  }
  availabilityProbe = agentProcProbe([...AGENT_PROGRAMS])
    .then((found) => {
      availablePrograms = new Set(
        found.filter((entry) => entry.path !== null).map((entry) => entry.name),
      );
      availabilityKnown = true;
      return availablePrograms;
    })
    .catch(() => new Set<string>());
  return availabilityProbe;
}

/**
 * Whether the custom UI should claim a launch of `agent`, decided
 * synchronously because a command submit cannot wait.
 *
 * Until the probe lands the answer is yes: a failed spawn falls back to the
 * shell with an explanation, which is a far better outcome than a race in
 * which typing `claude` two seconds after the app opens quietly behaves
 * differently from typing it later.
 */
export function isAvailable(launch: AgentLaunch): boolean {
  if (!availabilityKnown) return true;
  // Explicit paths cannot be known during the startup probe. Let the backend
  // resolve the exact path and fall back to the shell if it no longer exists.
  if (/[\\/]/.test(launch.program) || /\.(?:exe|cmd|bat|ps1)$/i.test(launch.program)) return true;
  return availablePrograms.has(launch.program.toLowerCase());
}

/**
 * Send a prompt the session is ready for. Slash commands get first refusal:
 * an adapter that can run one itself (a model switch over RPC, a local
 * answer) says so, and anything else flows on as a normal prompt for agents
 * that read slash text themselves.
 */
function contextWithoutUserEcho(session: Session): AdapterContext {
  return {
    ...session.context,
    emit: (event) => {
      if (event.type !== "user") session.context.emit(event);
    },
  };
}

/** Preserve completion ownership when a provider-side slash RPC starts work. */
function claimHandledTurn(session: Session): void {
  session.queuePaused = false;
  session.userInitiatedTurn = true;
  session.interactionEpoch += 1;
}

function dispatchNow(session: Session, prompt: AgentPrompt, echoUser = true): void {
  cancelCapacityReply(session);
  // Whatever the last turn's ending was, this one is the user's own request.
  session.interrupted = false;
  const context = echoUser ? session.context : contextWithoutUserEcho(session);
  if (prompt.images.length === 0 && /^\/usage$/i.test(prompt.text.trim())) {
    emit(session, {
      type: "notice",
      tone: "info",
      text: formatSessionUsage(session.state.usage),
    });
    return;
  }
  const imageCommand =
    prompt.images.length > 0 && session.adapter.commandSupportsImages?.(prompt.text) === true;
  if ((prompt.images.length === 0 || imageCommand) && prompt.text.startsWith("/")) {
    const previousModel = session.state.model;
    const result = session.adapter.command?.(prompt.text, context, prompt.images);
    if (result === "handled" || result === "handled-turn") {
      if (result === "handled-turn") claimHandledTurn(session);
      // Codex may report temporary or provider-selected models in ordinary
      // session events. Only a successful user /model command belongs in its
      // durable preference.
      if (session.launch.agent === "codex" && session.state.model !== previousModel) {
        rememberPreferences(session.launch, { model: session.state.model });
      }
      // A plain handled command is only a local answer or setting change. A
      // handled-turn has already claimed the provider-side work above, so its
      // eventual turn-end still earns completion effects.
      return;
    }
  }
  // Everything that reaches `prompt` is a user-opened turn, including slash
  // text the CLI will interpret (`/effort high` on Claude, advertised ACP
  // commands). Announceability still filters pure meta slashes later.
  session.userInitiatedTurn = true;
  session.interactionEpoch += 1;
  session.queuePaused = false;
  session.dispatching = true;
  try {
    session.adapter.prompt(prompt, context);
  } finally {
    session.dispatching = false;
  }
}

function hasNextConfiguration(session: Session): boolean {
  return Boolean(session.state.nextModel || session.state.nextEffort);
}

async function applyConfigurationValue(
  session: Session,
  kind: "model" | "effort",
  value: string,
): Promise<void> {
  const context = contextWithoutUserEcho(session);
  if (session.adapter.configure) {
    const accepted = await session.adapter.configure(kind, value, context);
    if (accepted) return;
  }

  const command = `/${kind} ${value}`;
  const handled = session.adapter.command?.(command, context);
  if (handled === "handled") {
    const applied = kind === "model" ? session.state.model : session.state.effort;
    if (applied === value) return;
    throw new Error(`${session.state.label} could not change ${kind} to ${value}.`);
  }
  if (handled !== "prompt") {
    throw new Error(`${session.state.label} does not support changing ${kind} here.`);
  }

  const succeeded = await new Promise<boolean>((resolve) => {
    session.configurationTurn = { kind, value, succeeded: false, resolve };
    session.adapter.prompt({ text: command, images: [] }, context);
  });
  if (!succeeded) {
    throw new Error(`${session.state.label} could not change ${kind} to ${value}.`);
  }
}

/** Apply staged picker choices, then start the message that owns them. */
function dispatch(session: Session, prompt: AgentPrompt, echoUser = true): void {
  if (!hasNextConfiguration(session)) {
    dispatchNow(session, prompt, echoUser);
    return;
  }

  const model = session.state.nextModel ?? null;
  const effort = session.state.nextEffort ?? null;
  const previousModel = session.state.model;
  const previousEffort = session.state.effort;
  const id = nextQueuedPromptId();
  session.preparing = { id, prompt, echoed: !echoUser, model, effort };
  session.state = {
    ...session.state,
    nextModel: null,
    nextEffort: null,
  };
  session.configuring = true;
  notify(session);

  void (async () => {
    let failedKind: "model" | "effort" | null = null;
    for (const [kind, value] of [
      ["model", model],
      ["effort", effort],
    ] as const) {
      if (!value || session.disposed) continue;
      try {
        await applyConfigurationValue(session, kind, value);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        emit(session, {
          type: "notice",
          tone: "error",
          text: message || `${session.state.label} could not change ${kind}.`,
        });
        failedKind = kind;
        // An effort chosen from the staged model's catalog may not be valid on
        // the old model. Keep the prompt safe instead of applying half of a
        // configuration pair after the model switch was refused.
        break;
      }
    }

    if (session.disposed) return;
    session.configuring = false;
    session.configurationTurn = null;
    if (session.state.status === "exited" || session.state.status === "error") {
      session.preparing = null;
      queuePrompt(session, prompt, !echoUser);
      notify(session);
      return;
    }
    if (failedKind) {
      // Queue events and background catalog refreshes are also idle events.
      // Never retry a rejected configuration in a loop without user input.
      session.queuePaused = true;
      session.configurationBlocked = true;
      // Preserve both the message and every setting that was not applied. A
      // native config command may have updated the header optimistically, so
      // restore the last confirmed value as well as restaging the requested one.
      session.state = {
        ...session.state,
        model: failedKind === "model" ? previousModel : session.state.model,
        effort: failedKind === "model" ? previousEffort : session.state.effort,
        nextModel:
          failedKind === "model" ? session.state.nextModel ?? model : session.state.nextModel,
        nextEffort: effort ? session.state.nextEffort ?? effort : session.state.nextEffort,
      };
      rememberPreferences(session.launch, {
        model: session.state.model,
        effort: session.state.effort,
      });
      // Newer submissions may have arrived during the RPC. Return this
      // prompt to the front, including when it was originally optimistic.
      session.preparing = null;
      session.queued.unshift({ id, prompt, echoed: false });
      session.state = { ...session.state, pending: [{ ...prompt, id }, ...session.state.pending] };
      checkpoint(session);
      notify(session);
      return;
    }
    session.preparing = null;
    dispatchNow(session, prompt, echoUser);
    notify(session);
  })();
}

function emit(session: Session, event: AgentEvent): void {
  const streamKey = streamEventKey(event);
  if (TAURI_RUNTIME && streamKey) {
    session.streamEvents.set(
      streamKey,
      mergeStreamEvent(session.streamEvents.get(streamKey), event),
    );
    if (session.streamFlushHandle === null) {
      // Timers continue while the window is minimized; animation frames do
      // not. This keeps background agents bounded as well as smooth onscreen.
      session.streamFlushHandle = runtimeWindow.setTimeout(() => {
        flushStreamEvents(session);
        notifyNow(session);
      }, STREAM_FLUSH_INTERVAL_MS);
    }
    return;
  }
  flushStreamEvents(session);
  emitNow(session, event);
}

function emitNow(session: Session, event: AgentEvent): void {
  if (session.disposed) return;
  if (event.type === "prompt-failed") {
    session.queuePaused = true;
    session.userInitiatedTurn = false;
    cancelCapacityReply(session);
    if (!session.draft && session.draftImages.length === 0) {
      session.draft = event.prompt.text;
      session.draftImages = [...event.prompt.images];
      session.state = { ...session.state, draftRevision: (session.state.draftRevision ?? 0) + 1 };
    } else {
      // Never overwrite a newer draft or automatically retry uncertain delivery.
      const id = nextQueuedPromptId();
      session.queued.unshift({ id, prompt: event.prompt, echoed: false });
      session.state = applyEvent(session.state, { type: "queue", prompt: { ...event.prompt, id } });
    }
    checkpoint(session);
    notifyNow(session);
    return;
  }
  // Old RPCs can settle after a disconnect. Preserve failed input above, but
  // their synthetic statuses must not release work or replace the reconnect UI.
  if (session.reconnecting && (event.type === "status" || event.type === "turn-end")) return;
  if (session.connectionError && (event.type === "turn-end" ||
      (event.type === "status" && (event.status !== "error" || event.error !== session.connectionError)))) return;
  if (session.protocolWriter.failure && event.type === "status" && event.status !== "error") {
    event = { type: "status", status: "error", error: session.protocolWriter.failure.message };
  }
  if (
    event.type === "side-question" &&
    event.sideQuestion &&
    session.dismissedSideQuestions.has(event.sideQuestion.conversationId ?? event.sideQuestion.id)
  ) {
    return;
  }

  // Providers without protocol authentication need their native login flow.
  const authError =
    event.type === "status" && event.status === "error"
      ? event.error
      : event.type === "notice" && event.tone === "error"
        ? event.text
        : null;
  if (!session.adapter.authenticate && isAuthenticationFailure(authError) && handoffToNativeAuth(session, "login")) return;

  // Claude applies /effort as a tiny protocol turn. Keep that implementation
  // detail out of the UI: no red Stop flicker, no working badge, and no
  // completion sound. A prompt submitted meanwhile waits a few milliseconds
  // and is released as soon as the result frame closes the config turn.
  if (session.configuring) {
    if (event.type === "user") return;
    if (event.type === "status" && event.status === "working") return;
    if (event.type === "notice") event = { ...event, transient: true };
    if (event.type === "session" && session.configurationTurn) {
      const pending = session.configurationTurn;
      const applied = pending.kind === "model" ? event.model : event.effort;
      if (applied === pending.value) pending.succeeded = true;
    }
    if (event.type === "turn-end") {
      const pending = session.configurationTurn;
      session.configurationTurn = null;
      pending?.resolve(pending.succeeded);
      notify(session);
      return;
    }
    if (
      event.type === "status" &&
      (event.status === "exited" || event.status === "error") &&
      session.configurationTurn
    ) {
      const pending = session.configurationTurn;
      session.configurationTurn = null;
      pending.resolve(false);
    }
  }

  if (event.type === "resumed" ||
      (event.type === "status" && (event.status === "error" || event.status === "exited"))) {
    session.recoveryWork = undefined;
  }
  const before = session.state.status;
  const beforeHadActiveSubagents = hasActiveSubagents(session.state.items);
  const next = applyEvent(session.state, event);
  if (next === session.state) return;
  const afterHasActiveSubagents = hasActiveSubagents(next.items);
  if (event.type === "user" || event.type === "transcript" ||
      (event.type === "history-loading" && event.loading) ||
      (event.type === "session" && next.sessionId !== session.state.sessionId) ||
      (event.type === "status" && event.status !== "idle") ||
      (event.type === "authentication" && event.required)) {
    cancelCapacityReply(session);
  }
  if (event.type === "session" && event.models && event.models.length > 0 && next.models.length > 0) {
    cachedModelsByScope.set(preferenceScope(session.launch), next.models);
  }
  if (
    event.type === "session" &&
    (next.model !== session.state.model ||
      next.effort !== session.state.effort ||
      next.accessMode !== session.state.accessMode)
  ) {
    rememberPreferences(session.launch, {
      // Codex's wire state can temporarily name an internal reviewer or a
      // rerouted model. Its preference is recorded only at user selection.
      ...(session.launch.agent !== "codex" ? { model: next.model } : {}),
      // A model-only acknowledgement may arrive before effort metadata.
      // Clear a known level only if the provider actually changed it.
      ...(next.effort || next.effort !== session.state.effort ? { effort: next.effort } : {}),
      accessMode: next.accessMode ?? "default",
    });
  }
  const backgroundChanged = event.type === "runtime-tasks" &&
    hasBackgroundWork(session.state) !== hasBackgroundWork(next);
  if (session.state.draftThreadId && session.state.sessionId && next.sessionId !== session.state.sessionId) {
    next.draftThreadId = undefined;
  }
  session.state = next;
  if (session.pendingTitle && next.sessionId) {
    rememberTitle(next.agent, next.cwd, next.sessionId, session.pendingTitle);
    session.pendingTitle = undefined;
  }
  if (
    backgroundChanged ||
    event.type === "user" ||
    event.type === "turn-end" ||
    event.type === "permission" ||
    event.type === "assistant-delta" ||
    event.type === "assistant-snapshot" ||
    event.type === "tool" ||
    event.type === "side-question" ||
    (event.type === "status" && (event.status === "working" || event.status === "waiting" || event.status === "idle"))
  ) {
    session.lastActivityAt = Date.now();
  }
  scheduleCapacityReply(session, event);

  // A provider replay replaces the conversation, including its composer history.
  // Record incoming user turns too, so resumed sessions and remote prompts are
  // available to Up/Down navigation without leaking prompts from another thread.
  if (event.type === "transcript") {
    session.adapter.adoptTranscript?.(next.items);
    session.promptHistory = [];
    for (const item of next.items) {
      if (item.kind === "user") recordPromptHistory(session, item.text);
    }
  } else if (event.type === "user") {
    recordPromptHistory(session, event.text);
  }

  // A resume waiting on the handshake goes first: a prompt released into the
  // new session must land in the conversation the user asked to continue.
  if (next.status === "idle" && !next.authenticationRequired && session.pendingResume) {
    const wanted = session.pendingResume;
    session.pendingResume = null;
    notify(session);
    void applyResume(session, wanted.id, wanted.title, wanted.silent);
    return;
  }

  // Fresh work starts the completion clock. `waiting` → `working` is the user
  // answering a permission prompt mid-turn, not a new job.
  const startedWork =
    (next.status === "working" &&
      (before === "idle" || before === "starting") &&
      !beforeHadActiveSubagents) ||
    (next.status === "idle" &&
      before === "idle" &&
      !beforeHadActiveSubagents &&
      afterHasActiveSubagents);
  if (startedWork && !next.loadingHistory) {
    // A live provider callback continues the original request, even though
    // the previous foreground reply already consumed its completion receipt.
    // This includes new frames buffered while reattaching to a live CLI.
    // The history guard above excludes replayed conversations.
    if (event.type === "status" && event.continuation) {
      session.userInitiatedTurn = true;
    }
    announceTurnStart(session);
  }

  // A prompt sent before the handshake landed, or while a turn was still
  // running, waits here. Exactly one is released per idle moment: every
  // protocol we speak runs one turn at a time, so pushing the whole backlog
  // would just make the agent reject the rest.
  const releasingQueued =
    next.status === "idle" && !afterHasActiveSubagents && !session.interrupted &&
    !session.queuePaused && !session.dispatching && !session.restoring && !session.configuring &&
    !next.loadingHistory && !next.authenticationRequired &&
    !(next.agent === "codex" && next.fastModePending) && session.queued.length > 0;
  const turnEndState = {
    before,
    after: next.status,
    permission: next.permission !== null,
    releasingQueued,
    interrupted: session.interrupted,
    beforeHadActiveSubagents,
    hasActiveSubagents: afterHasActiveSubagents,
  };
  const ended = !(event.type === "turn-end" && event.historyReplay) && isTurnEnd(turnEndState);
  const turnEnd: TurnAnnounceInput = {
    ...turnEndState,
    userInitiated: session.userInitiatedTurn,
    ...(ended
      ? inspectTurn(next.items)
      : { usedTools: false, userText: null }),
  };
  let deferredToAnnounce: TurnAnnounceInput | null = null;

  if (event.type === "history-loading" && !event.loading && session.deferredTurnEnd) {
    deferredToAnnounce = session.deferredTurnEnd;
    session.deferredTurnEnd = null;
  }

  // Spend the flags that belonged to the turn which just became fully idle
  // before releasing a queued prompt. When the parent pauses while subagents
  // are still active, keep user ownership alive until those subagents settle.
  const enteredFullyIdle =
    next.status === "idle" &&
    !afterHasActiveSubagents &&
    (didStatusEnterIdle(before, next.status) || beforeHadActiveSubagents);
  if (enteredFullyIdle) {
    session.interrupted = false;
    session.userInitiatedTurn = false;
  }

  if (releasingQueued) {
    const queued = session.queued.shift() as {
      id: string;
      prompt: AgentPrompt;
      echoed: boolean;
    };
    if (!queued.echoed) {
      session.state = applyEvent(session.state, { type: "unqueue", id: queued.id });
    }
    dispatch(session, queued.prompt, !queued.echoed);
  }
  // Browser animation frames can stop while the desktop window is minimized.
  // Settled states are also synchronization boundaries for the mobile
  // companion. Permissions also drive unattended approvals, including when
  // the window is hidden, so publish them without waiting for a paint that
  // may never happen until the user restores Duckweed.
  if (
    event.type === "turn-end" ||
    event.type === "permission" ||
    backgroundChanged ||
    (event.type === "status" && event.continuation) ||
    beforeHadActiveSubagents !== afterHasActiveSubagents ||
    (event.type === "status" &&
      (event.status === "idle" ||
        event.status === "waiting" ||
        event.status === "exited" ||
        event.status === "error"))
  ) {
    notifyNow(session);
  } else {
    notify(session);
  }

  // Config slash commands and synthetic idles still end the turn for the
  // protocol — they just do not earn a sound or unread flash.
  if (
    ended &&
    next.loadingHistory &&
    (event.type === "turn-end" || (beforeHadActiveSubagents && !afterHasActiveSubagents)) &&
    isAnnounceableTurn(turnEnd)
  ) {
    // Codex can finish the live resumed turn while transcript pages are still
    // loading. Keep that authoritative end until the synthetic load is over.
    session.deferredTurnEnd = turnEnd;
  } else if (ended && !next.loadingHistory && isAnnounceableTurn(turnEnd)) {
    announceTurnEnd(session);
  }
  if (deferredToAnnounce && isAnnounceableTurn(deferredToAnnounce)) {
    announceTurnEnd(session);
  }
  if (["session", "status", "user", "queue", "unqueue", "resumed", "turn-end"].includes(event.type)) {
    checkpoint(session);
  }
}

const ORPHANED_WORK_OUTPUT =
  "Stopped before reporting back. The process that ran it has ended.";

/**
 * Settle every row the previous agent process left running.
 *
 * Claude runs background agents inside its CLI. A crash, a relaunch, or an
 * app restart that cannot reattach ends that process, and a new one never
 * reports on the old agents. Left alone, those rows read "working" forever.
 */
function settleOrphanedWork(session: Session): void {
  const tasks = session.state.runtimeTasks;
  if (tasks?.some(task => task.kind === "terminal" && task.status === "running")) {
    emit(session, { type: "runtime-tasks", tasks: tasks.map(task =>
      task.kind === "terminal" && task.status === "running" ? { ...task, status: "stopped" } : task) });
  }
  for (const item of session.state.items) {
    if (item.kind !== "tool" || (item.status !== "running" && item.status !== "pending")) continue;
    emit(session, {
      type: "tool",
      callId: item.callId,
      status: "error",
      ...(item.output.trim() ? {} : { output: ORPHANED_WORK_OUTPUT }),
      ...(item.tool === "task"
        ? { subagent: { activity: "Stopped before reporting back", statusUnavailable: false } }
        : {}),
    });
  }
}

/** Settle uncertain input before releasing a connection that cannot recover. */
/** How long a launch may stay silent before memory pressure is checked. */
const SLOW_START_CHECK_MS = 20_000;

/**
 * An exhausted operating system makes agents stall or drop their connection,
 * and no retry inside Duckweed can fix that. Say so instead of leaving a
 * generic failure or an endless spinner.
 */
function explainLowMemory(session: Session): void {
  if (!TAURI_RUNTIME) return;
  void invoke<SystemMemory | null>("system_memory_status").catch(() => null).then((memory) => {
    if (!memory?.low || session.disposed || sessions.get(session.termId) !== session) return;
    const gigabytes = (bytes: number) => (bytes / 1024 ** 3).toFixed(1);
    try {
      emit(session, {
        type: "notice",
        tone: "error",
        text: `This computer is almost out of memory: only ${gigabytes(memory.commitAvailableBytes)} GB of ` +
          `${gigabytes(memory.commitLimitBytes)} GB can still be allocated. Agents stall or disconnect ` +
          "until other programs release memory. Close the heaviest ones, then reopen this conversation.",
      });
    } catch {}
  });
}

// Log only known event names and numeric delivery metadata, never the frame or error text.
function recordIncident(
  session: Session,
  event: "write_probe" | "write_timeout" | "write_closed" | "write_failed" |
    "output_stalled" | "output_reattached" | "output_attach_failed" | "process_missing" | "frame_error",
  details: { ticket?: number; elapsedMs?: number; probe?: number } = {},
): void {
  if (!TAURI_RUNTIME || session.disposed) return;
  void invoke("agent_proc_incident", {
    id: session.termId,
    incident: {
      event, provider: session.state.agent, sessionId: session.state.sessionId,
      sequence: session.frameSequence, ...details,
    },
  }).catch(() => {});
}

function failConnection(session: Session, message: string, preserveCodexWork = false): void {
  session.queuePaused = true;
  session.connectionError = message;
  session.adapter.connectionLost?.(session.context);
  emit(session, { type: "status", status: "error", error: message });
  explainLowMemory(session);
  // Let rejected prompt RPCs preserve their input before adapter disposal.
  const teardown = new Promise<void>((resolve) => setTimeout(resolve, 0)).then(async () => {
    try { await session.adapter.dispose?.(session.context, { preserveWork: preserveCodexWork }); } catch {}
    await agentProcStop(session.termId, preserveCodexWork).catch(() => {});
  });
  teardowns.set(session.termId, teardown);
  void teardown.finally(() => {
    if (teardowns.get(session.termId) === teardown) teardowns.delete(session.termId);
  });
}

/** Restore the same thread without replaying requests whose delivery is uncertain. */
function reconnect(session: Session): boolean {
  if (session.state.agent !== "codex" || session.disposed) return false;
  if (session.reconnecting) return true;
  const now = Date.now();
  const previous = reconnectAttempts.get(session.termId);
  const established = !session.restoring && !session.pendingResume && !session.state.loadingHistory &&
    ["idle", "working", "waiting"].includes(session.state.status);
  // A slow failed handshake must not reset the budget merely by taking time.
  const attempts = previous && (!established || now - previous.startedAt < RECONNECT_WINDOW_MS)
    ? previous : { count: 0, startedAt: now };
  if (attempts.count >= MAX_RECONNECT_ATTEMPTS) return false;
  attempts.count += 1;
  reconnectAttempts.set(session.termId, attempts);
  session.recoveryWork ??= sessionHasActiveWork(session.state);
  session.reconnecting = true;
  cancelCapacityReply(session);
  // Reject pending start/steer requests while the adapter can still preserve
  // their input. Requests already acknowledged by Codex are never replayed.
  session.adapter.connectionLost?.(session.context);
  session.protocolWriter.close();
  session.state = { ...session.state, status: "starting", error: null, permission: null };
  notifyNow(session);
  // Promise rejection handlers and an in-flight configuration get one task to
  // restore input before the checkpoint and old adapter disposal.
  void new Promise<void>((resolve) => setTimeout(resolve, 0)).then(async () => {
    if (session.disposed || sessions.get(session.termId) !== session) return;
    flushStreamEvents(session);
    checkpoint(session);
    const recovery = workspaceRecovery.get(session.termId)?.agent;
    if (!recovery) return;
    const { termId, launch } = session;
    disposeSession(termId, true, true);
    await start(termId, { ...launch, prompt: null, resume: false, resumeId: recovery.sessionId },
      session.state.cwd, recovery, { preserveCodexWork: true });
  });
  return true;
}

/** How often a live session compares its frame cursor with the native one. */
const DELIVERY_CHECK_INTERVAL_MS = 4_000;

/**
 * A fresh channel for every native call. Tauri ends a channel when the Rust
 * side drops it, as `agent_proc_attach` does when no live process remains, and
 * an ended channel silently discards everything later written to its id.
 */
function frameChannel(session: Session): Channel<AgentFrame> {
  const channel = new Channel<AgentFrame>();
  channel.onmessage = (frame) => {
    // Tauri never delivers later messages on a channel whose handler threw.
    try { handleFrame(session, frame); }
    catch (error) { reportFrameFailure(session, error); }
  };
  return channel;
}

function reportFrameFailure(session: Session, error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error);
  console.error("Duckweed could not apply an agent update", error);
  session.stderr.push(`Renderer error: ${detail}`);
  if (session.stderr.length > 50) session.stderr.shift();
  if (session.frameFailureReported) return;
  session.frameFailureReported = true;
  recordIncident(session, "frame_error");
  try {
    emit(session, { type: "notice", tone: "error", text: `Duckweed could not display an agent update: ${detail}` });
  } catch {}
}

function watchDelivery(session: Session): void {
  if (!TAURI_RUNTIME || session.deliveryWatch || session.disposed) return;
  if (!session.adapter.checkpoint || !session.adapter.restore) return;
  session.deliveryWatch = setInterval(() => void verifySessionDelivery(session), DELIVERY_CHECK_INTERVAL_MS);
}

function stopDeliveryWatch(session: Session): void {
  if (session.deliveryWatch) clearInterval(session.deliveryWatch);
  session.deliveryWatch = null;
  if (session.healthWatch) clearInterval(session.healthWatch);
  session.healthWatch = null;
}

/** How often a live session asks the native side whether its process still runs. */
const HEALTH_CHECK_INTERVAL_MS = 4_000;
/**
 * Polls that must agree before the process is declared gone. The exit frame
 * normally arrives within milliseconds, and a stalled channel is replayed by
 * the delivery watch within two of its polls; this only speaks after both.
 */
const HEALTH_MISSES_BEFORE_EXIT = 3;

function watchHealth(session: Session): void {
  if (!TAURI_RUNTIME || session.healthWatch || session.disposed) return;
  session.healthWatch = setInterval(() => void verifySessionHealth(session), HEALTH_CHECK_INTERVAL_MS);
  (session.healthWatch as { unref?: () => void }).unref?.();
}

/**
 * Notice an agent process that ended without its exit ever reaching this
 * session. The exit travels on the same channel as protocol output, so a lost
 * or swallowed frame used to leave the pane looking idle or busy until the
 * next message failed to send.
 */
export async function verifyHealth(termId: string): Promise<void> {
  const session = sessions.get(termId);
  if (session) await verifySessionHealth(session);
}

function healthCheckApplies(session: Session): boolean {
  const status = session.state.status;
  return !session.disposed && sessions.get(session.termId) === session &&
    status !== "exited" && status !== "error" &&
    // No channel yet means the process is still being started or reattached.
    !!session.channel && !session.restoring && !session.reconnecting && !session.reattaching &&
    !session.connectionError && !session.protocolWriter.failure && !session.authHandoff &&
    !teardowns.has(session.termId);
}

async function verifySessionHealth(session: Session): Promise<void> {
  if (session.disposed || sessions.get(session.termId) !== session) {
    stopDeliveryWatch(session);
    return;
  }
  if (!healthCheckApplies(session)) {
    session.healthMisses = 0;
    return;
  }
  const local = session.frameSequence;
  let health;
  // A failed call says nothing about the process.
  try { health = await agentProcHealth(session.termId); } catch { return; }
  if (!healthCheckApplies(session)) {
    session.healthMisses = 0;
    return;
  }
  // Still running, or its last frames (the exit among them) are still landing.
  if ((health && !health.exited) || session.frameSequence !== local) {
    session.healthMisses = 0;
    return;
  }
  session.healthMisses += 1;
  if (session.healthMisses < HEALTH_MISSES_BEFORE_EXIT) return;
  session.healthMisses = 0;
  try {
    recordIncident(session, "process_missing");
    // A shared Codex proxy with no registry entry left can only be replaced.
    handleExit(session, health?.code ?? null, health ? health.reconnect : session.state.agent === "codex");
  } catch (error) {
    reportFrameFailure(session, error);
  }
  if (!healthCheckApplies(session)) return;
  // The ordinary path could not end the session. Do not leave it looking live.
  session.protocolWriter.close();
  session.state = {
    ...session.state,
    status: "error",
    permission: null,
    error: `The ${session.state.label} process is no longer running. Reopen the conversation to continue it.`,
  };
  notifyNow(session);
}

/**
 * Reattach when the native side has produced frames this renderer never saw.
 * A lost large-payload fetch, a failed eval or an ended channel all look the
 * same from here: the agent keeps working while the timeline stays frozen.
 * Two consecutive polls without progress rule out a renderer that is merely busy.
 */
export async function verifyDelivery(termId: string): Promise<void> {
  const session = sessions.get(termId);
  if (session) await verifySessionDelivery(session);
}

async function verifySessionDelivery(session: Session): Promise<void> {
  if (session.disposed || sessions.get(session.termId) !== session) {
    stopDeliveryWatch(session);
    return;
  }
  if (session.reattaching || !session.channel || session.connectionError ||
      Date.now() < session.retryDeliveryAt) return;
  const local = session.frameSequence;
  const remote = await agentProcSequence(session.termId, session.instanceId).catch(() => null);
  if (sessions.get(session.termId) !== session || session.disposed || session.reattaching) return;
  if (remote === null || remote <= local || session.frameSequence !== local) {
    if (session.frameSequence !== local || remote === local) session.deliveryFailures = 0;
    session.deliveryStalledAt = null;
    return;
  }
  if (session.deliveryStalledAt !== local) {
    session.deliveryStalledAt = local;
    return;
  }
  session.deliveryStalledAt = null;
  await reattachDelivery(session);
}

async function reattachDelivery(session: Session): Promise<void> {
  const previous = session.channel;
  const previousHandler = previous?.onmessage;
  // Mute the stalled channel first. Its late frames are replayed in order on
  // the new one, and interleaving both could skip a sequence.
  if (previous) previous.onmessage = () => {};
  const channel = frameChannel(session);
  session.reattaching = true;
  if (!session.deliveryFailures) recordIncident(session, "output_stalled");
  const cursor = session.frameSequence;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    // The attach reply itself can go missing. Replay on the new channel
    // proves delivery, otherwise release the watches to check again.
    const attached = await Promise.race([
      agentProcAttach(session.termId, session.instanceId, cursor, channel),
      new Promise<boolean>((resolve, reject) => {
        deadline = setTimeout(() => {
          if (session.frameSequence > cursor) resolve(true);
          else reject(new Error("The channel did not respond. Duckweed will retry automatically."));
        }, 3 * DELIVERY_CHECK_INTERVAL_MS);
      }),
    ]);
    if (attached) {
      session.channel = channel;
      session.deliveryFailures = 0;
      recordIncident(session, "output_reattached");
    } else if (previous && previousHandler) {
      previous.onmessage = previousHandler;
    }
  } catch (error) {
    channel.onmessage = () => {};
    if (previous && previousHandler) previous.onmessage = previousHandler;
    if (session.disposed || sessions.get(session.termId) !== session) return;
    // A failed channel replacement used to stop both watches forever. Leave
    // health running and try the delivery cursor again with bounded backoff.
    session.deliveryFailures++;
    session.retryDeliveryAt = Date.now() + Math.min(60_000, DELIVERY_CHECK_INTERVAL_MS * 2 ** (session.deliveryFailures - 1));
    if (session.deliveryFailures > 1) return;
    recordIncident(session, "output_attach_failed");
    emit(session, {
      type: "notice",
      tone: "error",
      text: `Lost the live output of ${session.state.label}. ${error instanceof Error ? error.message : String(error)}`,
    });
    notifyNow(session);
  } finally {
    clearTimeout(deadline);
    session.reattaching = false;
  }
}

function handleFrame(session: Session, frame: AgentFrame): void {
  if (session.disposed || session.connectionError) return;
  switch (frame.kind) {
    case "batch": {
      for (const entry of frame.frames) {
        if (session.disposed || session.connectionError) break;
        handleFrame(session, entry);
      }
      return;
    }
    case "sequenced": {
      if (frame.sequence <= session.frameSequence) return;
      session.handlingFrame = true;
      try { handleFrame(session, frame.frame); }
      finally {
        session.handlingFrame = false;
        session.frameSequence = frame.sequence;
        scheduleCheckpoint(session);
      }
      return;
    }
    case "automaticapproval": {
      // The native transport already sent this response. Let the adapter release
      // its request bookkeeping without writing a duplicate or clearing a newer
      // prompt that arrived while the renderer was suspended.
      const current = session.state.permission?.id === frame.permission_id;
      session.adapter.respond(frame.permission_id, frame.option_id, {
        ...session.context,
        send: () => {},
        emit: (event) => {
          if (!current && (event.type === "permission" || event.type === "status")) return;
          session.context.emit(event);
        },
      });
      return;
    }
    case "stdout":
      if (session.protocolWriter.failure || session.reconnecting) return;
      session.adapter.receive(frame.line, session.context);
      return;
    case "stderr":
      session.stderr.push(frame.line);
      if (session.stderr.length > 50) session.stderr.shift();
      if (session.state.agent === "claude" && shadowsClaudeAiLogin(frame.line) &&
          !session.state.items.some((item) => item.kind === "notice" && item.text === CLAUDE_AI_LOGIN_SHADOWED_NOTICE)) {
        emit(session, { type: "notice", tone: "info", text: CLAUDE_AI_LOGIN_SHADOWED_NOTICE });
      }
      return;
    case "exit":
      handleExit(session, frame.code, frame.reconnect === true);
      return;
  }
}

/**
 * The agent process is gone. A session the user closed is disposed before its
 * process ends, so an exit that reaches a live session was not asked for.
 */
function handleExit(session: Session, code: number | null, reconnectRequested: boolean): void {
  if (reconnectRequested && reconnect(session)) return;
  if (session.protocolWriter.failure || session.reconnecting) return;
  session.protocolWriter.close();
  const detail = session.stderr.slice(-6).join("\n").trim();
  if (reconnectRequested && session.state.agent === "codex") {
    failConnection(session,
      `Codex disconnected repeatedly and could not reconnect. Your conversation and unsent messages have been kept.${detail ? `\n${detail}` : ""}`, true);
    return;
  }
  void Promise.resolve(session.adapter.dispose?.(session.context)).catch(() => {});
  if (isAuthenticationFailure(detail) && handoffToNativeAuth(session, "login")) return;
  const status = session.state.status;
  const ready = status !== "starting" && status !== "error";
  const exitCode = code === null ? "" : ` with code ${code}`;
  // Mid-turn, with background work still running, or with a failing exit
  // code: the agent did not finish, it died. Say so instead of "ended".
  const busy = status === "working" || status === "waiting" || hasActiveSubagents(session.state.items) ||
    hasBackgroundWork(session.state);
  if (!ready) {
    // Never got going: the stderr tail is the only explanation there is.
    emit(session, {
      type: "status",
      status: "error",
      error: detail || `${session.state.label} exited${exitCode} before it was ready.`,
    });
  } else if (busy || (code !== null && code !== 0)) {
    emit(session, {
      type: "status",
      status: "error",
      error:
        `The ${session.state.label} process stopped unexpectedly${exitCode}${busy ? " while it was still working" : ""}. ` +
        `Reopen the conversation to continue it.${detail ? `\n${detail}` : ""}`,
    });
  } else {
    emit(session, { type: "status", status: "exited" });
  }
  if (session.adapter.backgroundWorkEndsWithProcess) settleOrphanedWork(session);
  notifyNow(session);
}

export function freshLaunch(termId: string): AgentLaunch | null {
  const session = sessions.get(termId);
  if (!session) return null;
  return freshAgentLaunch({
    ...session.launch,
    ...launchSelection(session),
    accessMode: session.state.accessMode,
    serviceTier: session.state.serviceTier,
  });
}

export interface ThreadLaunchOptions {
  images?: AgentImageAttachment[];
  continuation?: AgentSessionState["continuation"];
  exactSettings?: boolean;
  onPromptAccepted?: (termId: string) => void;
}

/**
 * Replace a terminal's shell command with a live agent session.
 *
 * Resolves to null once the agent is running, or to the reason it could not
 * start. The caller falls back to running the command in the shell — an agent
 * the custom UI cannot drive must never become a command that silently did
 * nothing — and the reason is what stops that fallback from hiding a bug.
 */
export async function start(
  termId: string,
  launch: AgentLaunch,
  cwd: string,
  recovery?: AgentRecovery,
  options: ThreadLaunchOptions & {
    preserveCodexWork?: boolean;
    initialDraft?: string;
    keepOnError?: boolean;
  } = {},
): Promise<string | null> {
  const replacing = sessions.get(termId);
  if (replacing && !replacing.disposed) return null;
  if (!TAURI_RUNTIME) return "the custom agent UI needs the desktop app";
  const pendingTeardown = teardowns.get(termId);
  if (pendingTeardown) await pendingTeardown;
  // A service reconnect reserves its existing surface during teardown. A
  // user's Stop while we await teardown cancels that replacement entirely.
  if (replacing ? sessions.get(termId) !== replacing : sessions.has(termId)) return null;

  if (!options.preserveCodexWork) reconnectAttempts.delete(termId);

  // OpenCode snapshots its model registry during the ACP handshake. Waiting
  // here ensures a launch made during WebView startup sees the refreshed list.
  if (launch.agent === "opencode") await refreshOpenCodeModels();

  // Explicit launch flags win field by field and become the next remembered
  // choice. Everything omitted inherits the last choice for this exact CLI.
  if (!options.exactSettings) rememberPreferences(launch, {
    ...(launch.model ? { model: launch.model } : {}),
    ...(launch.effort ? { effort: launch.effort } : {}),
  });
  if (!recovery && !options.exactSettings) launch = withRememberedPreferences(launch);

  const definition = AGENTS[launch.agent];
  let adapter = createAdapter(launch.agent);
  const presentation = agentPresentation(launch.agent, launch.program);

  // Resolve "continue the latest conversation" before starting the protocol.
  // Codex opens a blank thread during its handshake. Looking up the latest
  // session after that point can select the thread we just created instead of
  // the conversation the user meant to continue. It can also let an opening
  // prompt start on the blank thread before a late resume swaps `threadId`
  // underneath the active turn.
  // Automatic recovery reattaches the existing conversation without a user resume notice.
  const startupResume: Session["pendingResume"] = adapter.resume && launch.resumeId
    ? { id: launch.resumeId, title: "", silent: !!recovery }
    : null;
  const startupResumeLookup =
    adapter.resume && launch.resume && !startupResume
      ? latestSession(launch.agent, cwd)
      : null;

  // Claudex injects a default model when none was typed; surface that before
  // the first turn so the header/picker match the process that actually runs.
  const seedModel =
    launch.model ??
    (isClaudexProgram(launch.program) ? claudexDefaultModel(launch.wrapperArgs) : null);

  let runtimeRoots: Promise<void> = Promise.resolve();
  const protocolWriter = new ProtocolWriter(
    (message, ticket) => agentProcSend(termId, JSON.stringify(message), ticket),
    (error, ticket) => {
      if (session.disposed) return;
      session.queuePaused = true;
      recordIncident(session, error.code === "duckweed_send_timeout" ? "write_timeout" :
        error.code === "duckweed_connection_closed" ? "write_closed" : "write_failed", { ticket });
      // A write deadline means delivery is uncertain, not that the daemon's
      // work failed. Replace only the proxy, just as for a closed pipe.
      const recoverable = error.code === "duckweed_connection_closed" || error.code === "duckweed_send_timeout";
      if (recoverable && reconnect(session)) return;
      failConnection(session, error.message, session.state.agent === "codex");
    },
    undefined,
    // Asked only once a write's reply is overdue. An overdue reply used to end
    // the conversation on its own, which also happened whenever the app itself
    // stalled while the agent and its subagents were still working.
    async (ticket, elapsedMs, probe) => {
      if (probe <= 2 || probe % 6 === 0) recordIncident(session, "write_probe", { ticket, elapsedMs, probe });
      return ((await agentProcHealth(termId))?.written ?? 0) >= ticket;
    },
  );
  const session: Session = {
    termId,
    instanceId: recovery?.runtime?.instanceId ?? crypto.randomUUID(),
    frameSequence: recovery?.runtime?.sequence ?? 0,
    handlingFrame: false,
    channel: null,
    deliveryWatch: null,
    deliveryStalledAt: null,
    deliveryFailures: 0,
    retryDeliveryAt: 0,
    reattaching: false,
    healthWatch: null,
    healthMisses: 0,
    frameFailureReported: false,
    adapter,
    launch,
    stderr: [],
    queued: recovery?.queued.map((entry) => ({ ...entry, echoed: false })) ?? [],
    queuePaused: recovery?.queuePaused === true,
    configurationBlocked: recovery?.configurationBlocked === true,
    protocolWriter,
    reconnecting: false,
    recoveryWork: launch.agent === "codex" && startupResume?.silent ? recovery?.activeWork === true : undefined,
    connectionError: null,
    draft: recovery?.draft ?? options.initialDraft ?? "",
    draftImages: recovery?.images ?? options.images ?? [],
    promptHistory: recovery?.history ?? [],
    pendingResume: startupResume,
    restoring: !!startupResume,
    recovery: recovery ?? null,
    notifyHandle: null,
    streamFlushHandle: null,
    streamEvents: new Map(),
    interrupted: false,
    userInitiatedTurn: false,
    deferredTurnEnd: null,
    configuring: false,
    preparing: null,
    configurationTurn: null,
    interactionEpoch: 0,
    capacityReplyTimer: null,
    exitArmedUntil: 0,
    authHandoff: false,
    dismissedSideQuestions: new Set(),
    lastActivityAt: Date.now(),
    disposed: false,
    state: {
      termId,
      agent: launch.agent,
      program: launch.program,
      label: presentation.label,
      continuation: recovery?.continuation ?? options.continuation,
      mark: presentation.mark,
      accent: presentation.accent,
      status: "starting",
      workStartedAt: null,
      lastWorkedForMs: null,
      cwd,
      model: seedModel,
      effort: launch.effort,
      effortBeforePersistent: launch.agent === "codex" && launch.effort === "persistent"
        ? rememberedBaseEffort(launch) : null,
      serviceTier: recovery?.serviceTier ?? launch.serviceTier ?? null,
      accessMode: launch.accessMode ?? "default",
      // Live model lists from the adapter replace this; seed from the most
      // recent discovered catalog for this CLI (or known fallback aliases) so
      // provider switches show choices immediately while starting.
      models: cachedModelsByScope.get(preferenceScope(launch)) ?? fallbackModels(launch.agent, launch.program),
      sessionId: recovery?.sessionId ?? null,
      // A blank Codex thread gets a different provider id on every cold start.
      // Keep the local identity across recovery, never across a new chat.
      draftThreadId: recovery?.draftThreadId ?? (launch.agent === "codex" && !launch.resumeId && !launch.resume
        ? crypto.randomUUID() : undefined),
      goal: recovery?.goal ?? null,
      items: recovery?.items.map((item) =>
        item.kind === "assistant" || item.kind === "thinking" ? { ...item, streaming: false } : item
      ) ?? [],
      pending: recovery?.queued.map((entry) => ({ ...entry.prompt, id: entry.id })) ?? [],
      permission: null,
      usage: recovery?.usage ?? emptyUsage(),
      error: null,
      // Live advertisements merge over this list as they arrive; the composer
      // never has to wait on the protocol to answer `/`.
      commands: fallbackCommands(launch.agent, launch.program),
      extensions: [],
      extensionsLoaded: false,
      localSkillsLoaded: false,
      extensionsLoading: false,
      extensionsError: null,
      runtimeTasks: [],
      started: !!recovery?.items.length,
      exitArmed: false,
    },
    context: {
      cwd,
      launch,
      modelSelection: () => ({ model: session.state.model, effort: session.state.effort }),
      send: (message) => protocolWriter.send(message),
      cancelPendingSend: (id) => protocolWriter.cancel(id),
      acknowledgeSend: (id) => protocolWriter.acknowledge(id),
      emit: (event) => emit(session, event),
      reconnect: () => reconnect(session),
      openUrl,
      // The native call no longer runs on the UI thread, so keep these in order.
      runtimeProcesses: (pids) => (runtimeRoots = runtimeRoots.catch(() => {})
        .then(() => invoke<void>("agent_proc_set_runtime_roots", { id: termId, pids }))),
      syncAccount: (signedIn) => agentCodexAuthSync(termId, signedIn),
      interruptFallback: () => invoke<void>("agent_codex_interrupt", { id: termId }),
      ...(TAURI_RUNTIME && launch.agent === "claude" ? {
        readClaudeSubagents: (sessionId: string, agentIds: string[]) =>
          invoke<ClaudeSubagentSnapshot[]>("agent_claude_subagents", {
            cwd,
            sessionId,
            agentIds,
            configDir: launch.env.CLAUDE_CONFIG_DIR ?? null,
          }),
      } : {}),
      ...(TAURI_RUNTIME && launch.agent === "antigravity" ? {
        readAntigravitySubagents: (sessionId: string, callIds: string[]) =>
          invoke<AntigravitySubagentUpdate[]>("agent_antigravity_subagents", { sessionId, callIds }),
        readAntigravityActivity: (sessionId: string) =>
          invoke<boolean | null>("agent_antigravity_activity", { sessionId }),
      } : {}),
      files: {
        readText: async (path) => {
          const file = await invoke<{
            content: string;
            binary: boolean;
            too_large: boolean;
          }>("read_workspace_file", { workspace: cwd, path });
          return { content: file.content, binary: file.binary, tooLarge: file.too_large };
        },
        writeText: (path, content) =>
          invoke<void>("write_workspace_file", { workspace: cwd, path, content }),
      },
    },
  };

  const liveRecovery = recovery?.runtime && adapter.restore ? recovery.runtime : null;
  const restoredAdapter = !liveRecovery || adapter.restore!(liveRecovery.adapter);
  // A dormant thread may still have the previous app's runtime checkpoint.
  // Publishing its idle status here would let focus refreshes and prompts
  // reach the native registry before we know whether the process survived.
  if (liveRecovery) session.restoring = true;
  sessions.set(termId, session);
  if (restoredAdapter) checkpoint(session);
  announce(termId);

  // Covers a launch that never returns as well as one that never answers.
  const slowStart = setTimeout(() => {
    if (!session.disposed && session.state.status === "starting") explainLowMemory(session);
  }, SLOW_START_CHECK_MS);
  (slowStart as { unref?: () => void }).unref?.();

  let attached = false;
  try {
    if (liveRecovery) {
      if (!restoredAdapter) throw new Error("Could not restore the live agent checkpoint. Its process has been kept running.");
      const channel = frameChannel(session);
      // Native replay can precede the attach result. Apply those frames to the
      // saved state in order, before releasing any prompts queued during wake.
      const replay: AgentFrame[] = [];
      const receive = channel.onmessage;
      channel.onmessage = (frame) => replay.push(frame);
      attached = await agentProcAttach(termId, session.instanceId, session.frameSequence, channel);
      if (session.disposed || sessions.get(termId) !== session) return null;
      if (attached) {
        session.channel = channel;
        session.state = { ...session.state, ...liveRecovery.state, termId, items: session.state.items, pending: session.state.pending };
        session.userInitiatedTurn = liveRecovery.userInitiatedTurn;
        session.interrupted = liveRecovery.interrupted;
        session.recovery = null;
        channel.onmessage = receive;
        for (const frame of replay) receive(frame);
        session.restoring = false;
        adapter.reattached?.(session.context, session.state.items);
        emit(session, { type: "resumed", sessionId: session.state.sessionId ?? "", title: "", silent: true });
      }
    }
    if (liveRecovery && !attached) {
      // The native app itself restarted, so there is no surviving pipe.
      // Resume from the provider record using fresh protocol bookkeeping.
      adapter = createAdapter(launch.agent);
      session.adapter = adapter;
      session.instanceId = crypto.randomUUID();
      session.frameSequence = 0;
      session.restoring = false;
      session.recovery = null;
      checkpoint(session);
    }
    // Shared-service recovery replaces only the proxy, preserving its work.
    if (!attached && recovery) await agentProcStop(termId, launch.agent === "codex" || options.preserveCodexWork).catch(() => {});
    // Headless Claude ignores Chrome's "Enabled by default"; carry it over
    // without blocking spawn when the setting was already cached.
    let chromeArgs: string[] = [];
    if (!attached && launch.agent === "claude") {
      const cachedChrome = getCachedClaudeChromeDefault();
      const chromeByDefault = cachedChrome ?? await loadClaudeChromeDefault();
      if (cachedChrome !== null) void loadClaudeChromeDefault(true);
      chromeArgs = claudeChromeArgs([...launch.wrapperArgs, ...launch.forwardArgs], chromeByDefault);
    }
    if (session.disposed) return null;
    // Never reuse the attach channel: a declined attach ended it on the native
    // side, so a process started on it would stream into nothing.
    const channel = attached ? null : frameChannel(session);
    if (channel) await agentProcStart(
      termId,
      {
        // Prefer the typed executable so wrappers like `claudex` still set their
        // proxy env before re-execing Claude Code. Canonical binaries remain the
        // fallback when a profile alias was resolved to one.
        program: launch.program,
        renderer_recovery_id: adapter.checkpoint && adapter.restore ? session.instanceId : undefined,
        // Wrapper flags (`claudex --g`) must precede headless protocol args so
        // the wrapper can strip them before handing the rest to Claude.
        args: [
          ...launch.wrapperArgs,
          ...launch.forwardArgs,
          ...definition.headlessArgs,
          ...chromeArgs,
          ...adapter.args(launch),
        ],
        cwd,
        env: agentSpawnEnv(launch.env),
      },
      channel,
    );
    if (channel) session.channel = channel;
  } catch (error) {
    if (sessions.get(termId) !== session) return null;
    // Daemon maintenance can also close the replacement proxy during its
    // HTTP upgrade. It shares the same retry budget as an established pipe.
    if (options.preserveCodexWork &&
        /Could not connect to the shared Codex service|Codex .* timed out/.test(String(error)) && reconnect(session)) return null;
    if (recovery || options.keepOnError) {
      const action = recovery ? "restore" : "start";
      emit(session, { type: "status", status: "error", error: `Could not ${action} agent: ${String(error)}` });
      return null;
    }
    sessions.delete(termId);
    announce(termId);
    return error instanceof Error ? error.message : String(error);
  }

  if (session.disposed || sessions.get(termId) !== session) {
    await agentProcStop(termId).catch(() => {});
    return null;
  }

  // The process can start in parallel with the durable-history read, but the
  // handshake must wait. This keeps the pane reserved in `sessions` while the
  // lookup runs and still guarantees Codex has not created its blank thread.
  if (startupResumeLookup) {
    const found = await startupResumeLookup;
    if (session.disposed || sessions.get(termId) !== session) {
      await agentProcStop(termId).catch(() => {});
      return null;
    }
    if (found) {
      session.pendingResume = { id: found.id, title: found.title, silent: !!recovery };
      session.context.launch = { ...session.context.launch, resumeId: found.id };
    }
  }

  if (!attached) {
    // Rows recovered from a previous process were not streamed by this adapter.
    if (session.state.items.length) {
      // That process is gone, and so is any background work it was running.
      if (adapter.backgroundWorkEndsWithProcess) settleOrphanedWork(session);
      adapter.adoptTranscript?.(session.state.items);
    }
    adapter.start(session.context);
  }
  watchDelivery(session);
  watchHealth(session);

  // Claude only reports model/effort on the first turn's system/init. Until
  // then, seed the header and pickers from the same settings file the real
  // TUI reads (`~/.claude/settings.json`), overridden by launch flags.
  // Claudex deliberately skips that file: plain-Claude model aliases there
  // (opus/sonnet/…) are wrong for the proxy, and the wrapper restores them
  // on exit so a Claudex session must not adopt them as defaults either.
  if (launch.agent === "claude" && !isClaudexProgram(launch.program)) {
    void loadClaudeSettingsDefaults().then((defaults) => {
      if (session.disposed) return;
      const model = launch.model ?? defaults.model;
      const effort = launch.effort ?? defaults.effort;
      if (!model && !effort) return;
      // Don't clobber values the adapter already learned from the wire.
      const nextModel = session.state.model ?? model;
      const nextEffort = session.state.effort ?? effort;
      if (nextModel === session.state.model && nextEffort === session.state.effort) return;
      emit(session, {
        type: "session",
        ...(nextModel ? { model: nextModel } : {}),
        ...(nextEffort ? { effort: nextEffort } : {}),
      });
    });
  }

  if (launch.prompt && submit(termId, launch.prompt)) options.onPromptAccepted?.(termId);
  return null;
}

type FollowupDelivery = "default" | "alternate";

function queuePrompt(session: Session, prompt: AgentPrompt, echoed = false): string {
  const id = nextQueuedPromptId();
  session.queued.push({ id, prompt, echoed });
  if (!echoed) {
    emit(session, {
      type: "queue",
      prompt: { id, text: prompt.text, images: [...prompt.images] },
    });
  }
  return id;
}

function restoreAfterFailedSteer(session: Session, prompt: AgentPrompt): void {
  if (session.disposed) return;
  if (session.adapter.steer) {
    emit(session, {
      type: "notice",
      tone: "error",
      text: "The active turn could not be steered. The message was kept for the next turn.",
    });
  }
  if (session.state.status === "idle") {
    dispatch(session, prompt);
  } else if (session.state.status !== "exited" && session.state.status !== "error") {
    queuePrompt(session, prompt);
  }
}

function steerPrompt(session: Session, prompt: AgentPrompt): void {
  session.queuePaused = false;
  if (!session.adapter.steer) {
    restoreAfterFailedSteer(session, prompt);
    return;
  }
  // A rejoined background turn was not opened by dispatchNow. Once the user
  // steers it, its eventual completion is user-owned and must still announce.
  session.interrupted = false;
  session.userInitiatedTurn = true;
  session.interactionEpoch += 1;
  void Promise.resolve(session.adapter.steer(prompt, session.context))
    .then((accepted) => {
      if (!accepted) restoreAfterFailedSteer(session, prompt);
    })
    .catch(() => restoreAfterFailedSteer(session, prompt));
}

export function submit(
  termId: string,
  text: string,
  images: AgentImageAttachment[] = [],
  delivery: FollowupDelivery = "default",
  options: { preserveDraft?: boolean } = {},
): boolean {
  const session = sessions.get(termId);
  if (!session || session.disposed) return false;
  if (session.state.status === "exited" || session.state.status === "error") return false;
  const trimmed = text.trim();
  if (!trimmed && images.length === 0) return false;
  cancelCapacityReply(session);
  session.lastActivityAt = Date.now();
  const authCommand = images.length === 0 ? /^\/(login|logout)(?:\s+(--device-auth))?$/i.exec(trimmed) : null;
  if (authCommand && session.adapter.authenticate) {
    if (session.state.status !== "idle" || session.configuring || session.state.loadingHistory) {
      emit(session, { type: "notice", tone: "error", text: "Stop the current turn before changing the Codex account." });
      return false;
    }
    const action = authCommand[1].toLowerCase() as AgentAuthAction;
    recordPromptHistory(session, trimmed);
    if (!options.preserveDraft) session.draft = "";
    void session.adapter.authenticate(action, session.context, Boolean(authCommand[2]))
      .then((supported) => { if (!supported && !session.disposed) handoffToNativeAuth(session, action); });
    return true;
  }
  if (session.state.authenticationRequired) {
    const text = "Codex is signed out. Use /login or sign in from the Codex CLI to continue.";
    if (!session.state.items.some((item) => item.kind === "notice" && item.text === text)) {
      emit(session, { type: "notice", tone: "info", text });
    }
    return false;
  }
  const extensions = session.state.extensions ?? [];
  const parts: NonNullable<AgentPrompt["parts"]> = [];
  const selectedExtensions = new Set<string>();
  if (trimmed) parts.push({ type: "text", text: trimmed });
  for (const image of images) parts.push({ type: "image", image });
  for (const extension of extensions) {
    if (!extension.callable) continue;
    if (extension.kind === "skill" && !extension.local) continue;
    const prefix = extension.kind === "skill" ? "$" : extension.kind === "app" ? "@" : null;
    if (!prefix) continue;
    const token = `${prefix}${extension.name}`;
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (!new RegExp(`(^|\\s)${escaped}(?=\\s|$)`, "i").test(trimmed)) continue;
    const partKey = `${extension.kind}:${extension.name.toLowerCase()}`;
    if (selectedExtensions.has(partKey)) continue;
    selectedExtensions.add(partKey);
    if (extension.kind === "skill") {
      parts.push({ type: "skill", id: extension.id, name: extension.name, path: extension.path });
    } else {
      parts.push({ type: "app", id: extension.id, name: extension.name, uri: extension.uri });
    }
  }
  const prompt: AgentPrompt = { text: trimmed, images: [...images], parts };
  if (session.exitArmedUntil > 0) {
    session.exitArmedUntil = 0;
    emit(session, { type: "exit-armed", armed: false });
  }
  if (!options.preserveDraft) {
    session.draft = "";
    session.draftImages = [];
  }
  // Record before usage/queue/steer paths so ↑ can recall it like a shell command.
  recordPromptHistory(session, trimmed);
  if (images.length === 0 && /^\/logout$/i.test(trimmed)) {
    handoffToNativeAuth(session, "logout");
    return true;
  }
  if (images.length === 0 && /^\/usage$/i.test(trimmed)) {
    emit(session, {
      type: "notice",
      tone: "info",
      text: formatSessionUsage(session.state.usage),
    });
    return true;
  }
  // Every branch below accepts the prompt, so this is the user's message.
  if (trimmed && isFirstPrompt(session)) announceFirstPrompt(session, trimmed);
  // Keep new input separate from the old turn until its replay has finished.
  // Codex embeds the tier in turn/start. Wait for both /fast writes so a
  // quick Enter cannot send with the old tier or overwrite a staged effort.
  if (pendingRuntime(session) || session.configuring || (session.configurationBlocked && session.queued.length) ||
      (session.state.agent === "codex" && session.state.fastModePending)) {
    queuePrompt(session, prompt);
    return true;
  }
  if (
    (images.length === 0 || session.adapter.commandSupportsImages?.(trimmed) === true) &&
    session.state.status !== "idle" &&
    session.state.status !== "starting" &&
    session.adapter.commandAvailableDuringTurn?.(trimmed)
  ) {
    const result = session.adapter.command?.(trimmed, session.context, images);
    if (result === "handled-turn") claimHandledTurn(session);
    if (result === "handled" || result === "handled-turn") {
      // Control-plane commands such as `/goal pause` must take effect while the
      // provider is working. Sending them through the normal follow-up queue can
      // strand them behind the automatic continuation they are meant to stop.
      return true;
    }
  }
  if (session.state.status === "starting") {
    // Show the opening prompt immediately. The handshake still owns when it
    // can actually be sent, but the adapter's later echo is suppressed so the
    // optimistic bubble becomes the real turn instead of being duplicated.
    queuePrompt(session, prompt, true);
    emit(session, { type: "user", text: trimmed, images });
    return true;
  }
  if (session.state.status !== "idle") {
    const requestedMode =
      delivery === "alternate"
        ? followupMode === "queue"
          ? "steer"
          : "queue"
        : followupMode;
    if (requestedMode === "steer" && !hasNextConfiguration(session)) {
      steerPrompt(session, prompt);
      return true;
    }
    // A turn is already running. Hold the follow-up and show it holding, so
    // the pane never looks like it swallowed a prompt.
    queuePrompt(session, prompt);
    return true;
  }
  dispatch(session, prompt);
  return true;
}

/**
 * Send a message from the side chat panel. It continues the open side
 * conversation and never touches the main composer's draft or history.
 */
export function submitSide(
  termId: string,
  text: string,
  images: AgentImageAttachment[] = [],
): boolean {
  const session = sessions.get(termId);
  if (!session?.channel || session.disposed) return false;
  if (session.state.status === "exited" || session.state.status === "error") return false;
  const trimmed = text.trim();
  if (!trimmed && images.length === 0) return false;
  const command = `${session.state.sideConversation?.command ?? "/side"} ${trimmed}`;
  if (
    session.state.status !== "idle" &&
    session.adapter.commandAvailableDuringTurn?.(command) !== true
  ) {
    // Codex cannot fork while a resumed thread is still hydrating.
    emit(session, {
      type: "notice",
      tone: "error",
      text: "The side chat is not available yet. Try again in a moment.",
      transient: true,
    });
    return false;
  }
  const result = session.adapter.command?.(command, session.context, images);
  return result === "handled" || result === "handled-turn";
}

/** Control a persisted goal without consuming the composer's unsent draft. */
export function controlGoal(termId: string, action: "resume" | "pause"): void {
  const session = sessions.get(termId);
  if (!session || session.disposed || session.configuring ||
      session.state.agent !== "codex" || !session.state.goal ||
      session.state.goal.status === "complete" || session.state.loadingHistory ||
      ["starting", "exited", "error"].includes(session.state.status)) return;
  const result = session.adapter.command?.(`/goal ${action}`, session.context);
  if (result === "handled-turn") claimHandledTurn(session);
}

/** Whether the current provider exposes same-turn steering. */
export function canSteer(termId: string): boolean {
  const session = sessions.get(termId);
  return Boolean(session && !session.disposed && session.adapter.steer);
}

/** Whether this provider exposes addressable child threads. */
export function canPromptSubagent(termId: string): boolean {
  const session = sessions.get(termId);
  return Boolean(session && !session.disposed && session.adapter.promptSubagent);
}

/** Refresh model choices in place, including while a turn is running. */
export function refreshModels(termId: string): void {
  const session = sessions.get(termId);
  if (!session?.channel || !session.adapter.refreshModels || session.disposed || session.reconnecting ||
      session.state.authenticationRequired || session.state.status === "starting" ||
      session.state.status === "exited" || session.state.status === "error") return;
  const now = Date.now();
  if (session.lastModelRequest !== undefined && now >= session.lastModelRequest &&
      now - session.lastModelRequest < 15_000) return;
  session.lastModelRequest = now;
  session.adapter.refreshModels(session.context);
}

/** Ask the live provider for its current extension inventory. */
export async function refreshExtensions(termId: string): Promise<boolean> {
  const session = sessions.get(termId);
  if (!session || session.disposed) return false;
  emit(session, { type: "extensions", loading: true, error: null });
  try {
    const [providerExtensions, localSkills] = await Promise.all([
      session.adapter.refreshExtensions?.(session.context) ?? [],
      discoverLocalSkills(session.state.agent, session.state.cwd),
    ]);
    emit(session, {
      type: "extensions",
      extensions: [
        ...providerExtensions.filter((extension) => !extension.local),
        ...localSkills,
      ],
      loading: false,
      error: null,
      extensionsLoaded: true,
      localSkillsLoaded: true,
    });
    return true;
  } catch (error) {
    emit(session, {
      type: "extensions",
      loading: false,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/** Scan only filesystem-backed skills for the `$` picker. */
export async function refreshSkills(termId: string): Promise<boolean> {
  const session = sessions.get(termId);
  if (!session || session.disposed) return false;
  emit(session, { type: "extensions", loading: true, error: null });
  try {
    const localSkills = await discoverLocalSkills(session.state.agent, session.state.cwd);
    emit(session, {
      type: "extensions",
      extensions: [
        ...(session.state.extensions ?? []).filter((extension) => !extension.local),
        ...localSkills,
      ],
      loading: false,
      error: null,
      extensionsLoaded: session.state.extensionsLoaded,
      localSkillsLoaded: true,
    });
    return true;
  } catch (error) {
    emit(session, {
      type: "extensions",
      loading: false,
      error: error instanceof Error ? error.message : String(error),
      extensionsLoaded: session.state.extensionsLoaded,
      localSkillsLoaded: true,
    });
    return false;
  }
}

/** Ask the live provider for background tasks, terminals and worktrees. */
export async function refreshTasks(termId: string): Promise<boolean> {
  const session = sessions.get(termId);
  if (!session || session.disposed || !session.adapter.refreshTasks) return false;
  try {
    const tasks = await session.adapter.refreshTasks(session.context);
    emit(session, { type: "runtime-tasks", tasks });
    return true;
  } catch {
    return false;
  }
}

export async function stopTask(termId: string, taskId: string): Promise<boolean> {
  const session = sessions.get(termId);
  if (!session || session.disposed || !session.adapter.stopTask) return false;
  try {
    const stopped = await session.adapter.stopTask(taskId, session.context);
    if (stopped) await refreshTasks(termId);
    return stopped;
  } catch {
    return false;
  }
}

/** Resolve and load one provider-owned child transcript for focused inspection. */
export async function inspectSubagent(
  termId: string,
  callId: string,
  threadId: string | null,
): Promise<boolean> {
  const session = sessions.get(termId);
  if (!session || session.disposed || !session.adapter.inspectSubagent) return false;
  try {
    return await session.adapter.inspectSubagent(callId, threadId, session.context);
  } catch {
    return false;
  }
}

/** Deliver text to one child without adding it to the parent conversation. */
export async function promptSubagent(
  termId: string,
  threadId: string,
  text: string,
): Promise<boolean> {
  const session = sessions.get(termId);
  const clean = text.trim();
  if (!session || session.disposed || !clean || !session.adapter.promptSubagent) return false;
  const previousInterrupted = session.interrupted;
  const previousUserInitiated = session.userInitiatedTurn;
  session.interrupted = false;
  session.userInitiatedTurn = true;
  try {
    const accepted = await session.adapter.promptSubagent(
      threadId,
      { text: clean, images: [] },
      session.context,
    );
    if (!accepted && !session.disposed) {
      session.interrupted = previousInterrupted;
      session.userInitiatedTurn = previousUserInitiated;
    }
    return accepted;
  } catch {
    if (!session.disposed) {
      session.interrupted = previousInterrupted;
      session.userInitiatedTurn = previousUserInitiated;
    }
    return false;
  }
}

/** A model change is not consent to send. Retry only on an explicit user action. */
export function canRetryQueued(termId: string, id: string): boolean {
  const session = sessions.get(termId);
  return !!session && !session.disposed && session.configurationBlocked && !session.configuring &&
    !session.restoring && !session.reconnecting && session.queued[0]?.id === id &&
    session.state.status === "idle" && !session.state.authenticationRequired &&
    !session.state.loadingHistory && !hasActiveSubagents(session.state.items);
}

function removeQueued(session: Session, index: number) {
  const [entry] = session.queued.splice(index, 1);
  if (!session.queued.length) session.configurationBlocked = false;
  emit(session, { type: "unqueue", id: entry.id });
  return entry;
}

/** Remove one waiting follow-up without affecting the turn in flight. */
export function cancelQueued(termId: string, id: string): void {
  const session = sessions.get(termId);
  if (!session || session.disposed) return;
  const index = session.queued.findIndex((queued) => queued.id === id && !queued.echoed);
  if (index < 0) return;
  removeQueued(session, index);
}

/** Pull the newest queued follow-up back into the composer for editing. */
export function editLastQueued(termId: string): AgentPrompt | null {
  const session = sessions.get(termId);
  if (!session || session.disposed) return null;
  for (let index = session.queued.length - 1; index >= 0; index -= 1) {
    const queued = session.queued[index];
    if (queued.echoed) continue;
    removeQueued(session, index);
    return {
      text: queued.prompt.text,
      images: [...queued.prompt.images],
    };
  }
  return null;
}

/** Send one queued follow-up into the active turn, keeping it queued on failure. */
export function sendQueuedNow(termId: string, id: string): void {
  const session = sessions.get(termId);
  if (!session || session.disposed) return;
  if (canRetryQueued(termId, id)) {
    const entry = removeQueued(session, 0);
    session.configurationBlocked = false;
    dispatch(session, entry.prompt, !entry.echoed);
    notify(session);
    return;
  }
  if (!session.adapter.steer || session.configurationBlocked) return;
  // A staged model or effort belongs to the next turn. Sending a queued
  // follow-up now steers the turn already in flight, so it must keep using
  // that turn's active settings and leave the staged choices untouched.
  if (session.configuring) return;
  if (session.state.status !== "working" && session.state.status !== "waiting") return;
  const index = session.queued.findIndex((queued) => queued.id === id && !queued.echoed);
  if (index < 0) return;
  const [queued] = session.queued.splice(index, 1);
  emit(session, { type: "unqueue", id });
  steerPrompt(session, queued.prompt);
}

/** Apply a mode from either composer without submitting or replacing its draft. */
export function configureMode(termId: string, kind: "fast" | "persistent", enabled: boolean): boolean {
  const session = sessions.get(termId);
  if (!session || session.disposed) return false;
  const modes = agentModes(session.state);
  if (modes[kind] === null) return false;
  if (modes[kind] === enabled) return true;
  if (kind === "persistent") {
    if (modes.persistentDisabled || !modes.previous) return false;
    configure(termId, "effort", enabled ? "persistent" : modes.previous);
  } else {
    if (modes.fastDisabled || session.configuring) return false;
    // Slash-only ACP agents may only implement the argument-free toggle.
    const context = contextWithoutUserEcho(session);
    context.modelSelection = () => launchSelection(session);
    const result = session.adapter.command?.("/fast", context);
    if (result === "prompt") session.adapter.prompt({ text: "/fast", images: [] }, context);
    else if (result !== "handled") return false;
  }
  return true;
}

/**
 * Apply a composer dropdown choice without turning implementation syntax such
 * as `/effort high` into a user chat bubble.
 */
export function configure(
  termId: string,
  kind: "model" | "effort" | "access",
  value: string,
): void {
  const session = sessions.get(termId);
  if (!session || session.disposed || !value.trim()) return;
  cancelCapacityReply(session);

  if (kind === "access") {
    if (session.state.status !== "idle" || session.configuring) {
      emit(session, {
        type: "notice",
        tone: "error",
        text: `Wait for the current ${session.state.label} turn to finish before changing access.`,
      });
      return;
    }
    const context = contextWithoutUserEcho(session);
    const mode = value.trim() as AgentAccessMode;
    if (!["default", "read-only", "workspace", "auto", "full-access"].includes(mode)) return;
    const configured = session.adapter.configureAccess?.(mode, context);
    if (configured === undefined || configured === false) {
      emit(session, {
        type: "notice",
        tone: "error",
        text: `${session.state.label} does not expose a session-wide access level here.`,
      });
      return;
    }
    if (configured instanceof Promise) {
      void configured.catch(() => {
        emit(session, {
          type: "notice",
          tone: "error",
          text: `${session.state.label} could not change its access level.`,
        });
      });
    }
    return;
  }

  const clean = value.trim();
  // Picker choices are defaults for future sessions even though applying them
  // to this live process is staged until the next turn. Persist at selection
  // time so closing the app, including an automatic shutdown after the current
  // turn, cannot bring the previous choice back.
  if (kind === "model") {
    session.state = {
      ...session.state,
      nextModel: clean === session.state.model ? null : clean,
      effortBeforePersistent: null,
      nextEffort: null,
    };
    rememberPreferences(session.launch, {
      model: clean,
      // A provider can still be discovering the current level. Absence
      // of a report must not erase a saved preference.
      ...(session.state.effort ? { effort: launchSelection(session).effort } : {}),
    });
  } else {
    rememberConfigurationChoice(session.launch, kind, clean);
    session.state = {
      ...session.state,
      effortBeforePersistent: clean === "persistent" ? agentModes(session.state).previous : clean,
      nextEffort: !session.state.nextModel && clean === session.state.effort ? null : clean,
    };
  }
  notify(session);
}

/**
 * Hand a stored conversation to a running agent, in whatever way it accepts
 * one. Emits the transcript marker only once the agent has taken it.
 */
async function applyResume(session: Session, sessionId: string, title: string, silent = false): Promise<void> {
  cancelCapacityReply(session);
  // Rejoining can recover a live turn. Keep ownership for its eventual
  // completion. Adapters identify ends that only settle stored history.
  session.interrupted = false;
  session.userInitiatedTurn = true;
  session.restoring = true;
  if (session.state.draftThreadId && session.state.sessionId !== sessionId) {
    session.state = { ...session.state, draftThreadId: undefined };
  }
  session.pendingTitle = undefined;
  session.launch = { ...session.launch, resumeId: sessionId };
  const failed = () => {
    if (session.disposed || session.reconnecting) return;
    session.userInitiatedTurn = false;
    if (session.recovery) {
      session.state = { ...session.state, items: session.recovery.items, sessionId };
    }
    emit(session, {
      type: "status", status: "error",
      error: "Could not restore the saved conversation. Your draft and schedule have been kept.",
    });
  };
  let attempt;
  try {
    attempt = session.adapter.resume?.(sessionId, session.context, { allowFork: !silent });
  } catch {
    failed();
    return;
  }
  if (attempt === false || attempt === undefined) {
    session.userInitiatedTurn = false;
    // An ACP agent that never advertised `loadSession`, and no CLI flag to fall
    // back on in its headless mode. Saying so beats a picker that does nothing.
    emit(session, {
      type: "notice",
      tone: "error",
      text: `${session.state.label} cannot resume a session from the custom UI.`,
    });
    failed();
    return;
  }
  if (await Promise.resolve(attempt).catch(() => false)) {
    // Provider replay clears the visible queue. Retain every remaining prompt,
    // including follow-ups waiting for a live resumed turn to finish.
    session.state = { ...session.state, pending: session.queued.filter((entry) => !entry.echoed)
      .map((entry) => ({ ...entry.prompt, id: entry.id })) };
    session.restoring = false;
    session.recovery = null;
    emit(session, { type: "resumed", sessionId, title, silent });
  } else failed();
}

/**
 * Continue a past conversation in this pane.
 *
 * Two shapes, decided by the adapter: Codex and the ACP agents swap threads
 * over their protocol, so the process (and everything it has already learned)
 * survives. Claude has no such method — its resume is a launch flag — so the
 * CLI is relaunched with `--resume <id>` and the pane starts a fresh
 * transcript against the same conversation.
 *
 * Resolves to null on success, or the reason it could not happen.
 */
export async function resume(
  termId: string,
  sessionId: string,
  title = "",
): Promise<string | null> {
  const session = sessions.get(termId);
  if (!session || session.disposed) return "this pane has no agent session";
  if (!sessionId) return "no session was chosen";

  // Swapping the conversation under a running turn would strand it — the
  // agent would go on working against a thread nothing is listening to.
  if (session.state.status === "working" || session.state.status === "waiting") {
    emit(session, {
      type: "notice",
      tone: "error",
      text: "Stop the current turn before resuming another session.",
    });
    return null;
  }

  if (session.adapter.resume) {
    if (session.state.status === "starting" || session.state.authenticationRequired) {
      // Not ready to be told anything yet; the handshake picks this up.
      session.pendingResume = { id: sessionId, title };
      return null;
    }
    await applyResume(session, sessionId, title);
    return null;
  }

  // Relaunch path (Claude). Everything typed at launch is kept except the
  // opening prompt, which already ran in the session being replaced.
  const { launch } = session;
  const cwd = session.state.cwd;
  // Claude resumes model context but stream-json does not replay old messages.
  // Read its durable transcript before the process is replaced so the selected
  // conversation can be restored as soon as the new harness exists.
  const transcript = await sessionTranscript(session.state.agent, cwd, sessionId).catch(
    () => [],
  );
  // Awaited, not fired and forgotten: the backend refuses a second process
  // under the same pane id, so the old one has to be gone first. Nothing is
  // announced in between either — a pane that blinked back to its shell and
  // then to the agent would read as a crash.
  session.disposed = true;
  stopDeliveryWatch(session);
  session.protocolWriter.close();
  cancelCapacityReply(session);
  sessions.delete(termId);
  await teardowns.get(termId);
  if (TAURI_RUNTIME) {
    await session.adapter.dispose?.(session.context);
    if (session.adapter.endsOnStdinClose) {
      await agentProcCloseStdin(termId).catch(() => {});
    }
    await agentProcStop(termId).catch(() => {});
  }
  const failure = await start(
    termId,
    { ...launch, prompt: null, resume: false, resumeId: sessionId },
    cwd,
  );
  if (failure) {
    announce(termId);
    return failure;
  }
  const restarted = sessions.get(termId);
  if (restarted) {
    if (transcript.length) emit(restarted, { type: "transcript", items: transcript });
    emit(restarted, { type: "resumed", sessionId, title });
  }
  return null;
}

/**
 * Replace the current conversation with a blank one in the same pane.
 *
 * Relaunching is the one operation every supported protocol agrees on. It
 * also guarantees that provider-side context is gone, instead of only
 * clearing Duckweed's visible transcript while the agent still remembers it.
 * The launch settings are retained, but resume flags and the original opening
 * prompt are deliberately removed.
 */
export async function newChat(termId: string): Promise<string | null> {
  const session = sessions.get(termId);
  if (!session || session.disposed) return "this pane has no agent session";

  if (
    session.state.status === "starting" ||
    session.state.status === "working" ||
    session.state.status === "waiting" ||
    session.configuring
  ) {
    emit(session, {
      type: "notice",
      tone: "error",
      text:
        session.state.status === "starting" || session.configuring
          ? "Wait for the agent to become ready before starting a new chat."
          : "Stop the current turn before starting a new chat.",
    });
    return null;
  }

  const { launch } = session;
  const cwd = session.state.cwd;
  session.disposed = true;
  stopDeliveryWatch(session);
  session.protocolWriter.close();
  cancelCapacityReply(session);
  sessions.delete(termId);
  await teardowns.get(termId);
  if (TAURI_RUNTIME) {
    await session.adapter.dispose?.(session.context);
    if (session.adapter.endsOnStdinClose) {
      await agentProcCloseStdin(termId).catch(() => {});
    }
    await agentProcStop(termId).catch(() => {});
  }

  const failure = await start(
    termId,
    { ...launch, prompt: null, resume: false, resumeId: null },
    cwd,
  );
  if (failure) announce(termId);
  return failure;
}

export function interrupt(termId: string): void {
  const session = sessions.get(termId);
  if (!session?.channel || session.disposed) return;
  cancelCapacityReply(session);
  session.interrupted = true;
  session.queuePaused = true;
  checkpoint(session);
  session.adapter.interrupt(session.context);
}

/**
 * Close the side chat without changing the main conversation. The next `/side`
 * or `/btw` starts a fresh side conversation.
 */
export function dismissSideQuestion(termId: string): void {
  const session = sessions.get(termId);
  if (!session || session.disposed) return;
  const conversationId =
    session.state.sideConversation?.id ??
    session.state.sideQuestion?.conversationId ??
    session.state.sideQuestion?.id;
  if (!conversationId) return;
  session.adapter.closeSide?.(session.context);
  session.dismissedSideQuestions.add(conversationId);
  if (session.dismissedSideQuestions.size > 32) {
    const oldest = session.dismissedSideQuestions.values().next().value;
    if (oldest) session.dismissedSideQuestions.delete(oldest);
  }
  emit(session, { type: "side-question", sideQuestion: null });
}

/** Every custom agent UI requires a second Ctrl+C to confirm exit. */
export function requestExit(termId: string): "armed" | "close" | "none" {
  const session = sessions.get(termId);
  if (!session || session.disposed) return "none";

  const now = Date.now();
  if (session.exitArmedUntil >= now) {
    session.exitArmedUntil = 0;
    return "close";
  }

  session.exitArmedUntil = now + 1800;
  emit(session, { type: "exit-armed", armed: true });
  runtimeWindow.setTimeout(() => {
    if (session.disposed || session.exitArmedUntil > Date.now()) return;
    session.exitArmedUntil = 0;
    emit(session, { type: "exit-armed", armed: false });
  }, 1900);
  return "armed";
}

export function respond(termId: string, permissionId: string, optionId: string): void {
  const session = sessions.get(termId);
  if (!session?.channel || session.disposed) return;
  session.lastActivityAt = Date.now();
  session.adapter.respond(permissionId, optionId, session.context);
}

/** Send the user's reply to a question the agent asked. */
export function answer(
  termId: string,
  permissionId: string,
  answers: AgentQuestionAnswer[],
): void {
  const session = sessions.get(termId);
  if (!session?.channel || session.disposed) return;
  session.lastActivityAt = Date.now();
  session.adapter.answer?.(permissionId, answers, session.context);
}

/**
 * Suspend an idle agent session to free its native process and memory while
 * keeping its transcript, draft, and resume id in recovery for on-demand wake.
 */
export function hibernate(termId: string): boolean {
  if (!canHibernate(termId)) return false;
  const session = sessions.get(termId);
  if (!session) return false;

  flushStreamEvents(session);
  const recoveryTimer = recoveryTimers.get(termId);
  if (recoveryTimer) clearTimeout(recoveryTimer);
  recoveryTimers.delete(termId);

  // Never resume a provisional id that never had a user turn persisted on disk.
  const hasConversation =
    session.state.items.some((item) => item.kind === "user") ||
    Boolean(session.launch.resumeId);
  const sessionId = hasConversation ? (session.state.sessionId ?? session.launch.resumeId) : null;

  // Save a clean, process-free snapshot (no `runtime` checkpoint) so reopening
  // resumes cleanly instead of trying to attach to a stopped pipe.
  workspaceRecovery.update(termId, {
    agent: {
      launch: {
        ...session.launch,
        prompt: null,
        resume: false,
        resumeId: sessionId,
        ...(session.configurationBlocked
          ? { model: session.state.model, effort: session.state.effort }
          : launchSelection(session)),
        accessMode: session.state.accessMode,
        serviceTier: session.state.serviceTier,
      },
      cwd: session.state.cwd,
      sessionId,
      draftThreadId: session.state.draftThreadId,
      draft: session.draft,
      continuation: session.state.continuation,
      images: session.draftImages,
      history: session.promptHistory,
      queued: [],
      queuePaused: session.queuePaused,
      configurationBlocked: session.configurationBlocked,
      items: session.state.items,
      usage: session.state.usage,
      goal: session.state.goal,
      serviceTier: session.state.serviceTier,
    },
  });

  cancelCapacityReply(session);
  session.disposed = true;
  stopDeliveryWatch(session);
  session.protocolWriter.close();
  reconnectAttempts.delete(termId);
  sessions.delete(termId);
  clearPendingPaneNotify(session);

  if (TAURI_RUNTIME) {
    const teardown = Promise.resolve(teardowns.get(termId)).then(async () => {
      try { await session.adapter.dispose?.(session.context, { preserveWork: false }); } catch {}
      if (session.adapter.endsOnStdinClose) await agentProcCloseStdin(termId).catch(() => {});
      await agentProcStop(termId, false).catch(() => {});
    });
    teardowns.set(termId, teardown);
    void teardown.finally(() => {
      if (teardowns.get(termId) === teardown) teardowns.delete(termId);
    });
  }

  announce(termId);
  return true;
}

/** End the session and hand the pane back to its terminal. */
export function stop(termId: string): void {
  reconnectAttempts.delete(termId);
  disposeSession(termId);
}

function disposeSession(termId: string, keepSurface = false, preserveCodexWork = false): void {
  const session = sessions.get(termId);
  if (!session) return;
  if (session.disposed) {
    if (!keepSurface) {
      sessions.delete(termId);
      workspaceRecovery.update(termId, { agent: null });
      notifyNow(session);
    }
    return;
  }
  cancelCapacityReply(session);
  session.disposed = true;
  stopDeliveryWatch(session);
  session.protocolWriter.close();
  const recoveryTimer = recoveryTimers.get(termId);
  if (recoveryTimer) clearTimeout(recoveryTimer);
  recoveryTimers.delete(termId);
  if (keepSurface) {
    session.state = { ...session.state, status: "starting", error: null };
  } else {
    workspaceRecovery.update(termId, { agent: null });
    sessions.delete(termId);
  }
  if (TAURI_RUNTIME) {
    // Agents that end on EOF get the chance to shut down cleanly; the kill
    // that follows is the backstop for the ones that do not.
    const teardown = Promise.resolve(teardowns.get(termId)).then(async () => {
      try { await session.adapter.dispose?.(session.context, { preserveWork: preserveCodexWork }); } catch {}
      if (session.adapter.endsOnStdinClose) await agentProcCloseStdin(termId).catch(() => {});
      await agentProcStop(termId, preserveCodexWork).catch(() => {});
    });
    teardowns.set(termId, teardown);
    void teardown.finally(() => { if (teardowns.get(termId) === teardown) teardowns.delete(termId); });
  }
  notifyNow(session);
}

export function stopAll(): void {
  cachedModelsByScope.clear();
  for (const termId of [...sessions.keys()]) stop(termId);
}
