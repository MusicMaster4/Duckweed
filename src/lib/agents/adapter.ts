import type { ProcessSnapshot } from "../ipc";
import type { AgentEvent } from "./events";
import type { AgentLaunch } from "./launch";
import type {
  AgentAccessMode,
  AgentImageAttachment,
  AgentItem,
  AgentPrompt,
  AgentQuestionAnswer,
  AgentExtension,
  AgentRuntimeTask,
  AgentSessionState,
} from "./types";

/** How a provider adapter handled text beginning with `/`. */
export type AgentCommandResult =
  /** The adapter answered or applied the command without starting user-facing work. */
  | "handled"
  /** The adapter handled the command and started or resumed user-facing work itself. */
  | "handled-turn"
  /** Send the slash text through the provider's ordinary prompt path. */
  | "prompt";

export interface AntigravitySubagentUpdate {
  callId: string;
  threadId: string;
  status: "pending" | "running" | "done" | "error";
  interruptedByRestart?: boolean;
  toolName: string | null;
  output: string | null;
}

/** Claude Code's durable record of one background agent. */
export interface ClaudeSubagentSnapshot {
  agentId: string;
  /** Either the sidecar or the agent transcript exists. */
  found: boolean;
  /** The sidecar parsed. A crash can leave it empty or zeroed. */
  metaReadable: boolean;
  /** Set when a run ends, cleared when the agent is revived. */
  finished: boolean;
  stoppedByUser: boolean;
  /** Newest modification time of the agent's files, in ms. */
  updatedAt: number;
  /** The transcript ends in a final answer rather than a tool call or request. */
  transcriptEnded: boolean;
  finalText: string | null;
}

/** What an adapter is given to do its job. */
export interface AdapterContext {
  /** Folder the agent was launched in. */
  cwd: string;
  /** What the user typed, already parsed. */
  launch: AgentLaunch;
  /** Current selection, including settings loaded before the first turn. */
  modelSelection?: () => Pick<AgentSessionState, "model" | "effort">;
  /** Write one protocol message to the agent's stdin. */
  send: (message: unknown) => void | Promise<void>;
  /** Remove an RPC that has not reached the native transport yet. */
  cancelPendingSend?: (id: string | number) => boolean;
  /** Provider replies can confirm delivery independently of the native IPC callback. */
  acknowledgeSend?: (id: string | number) => void;
  /** Report something the UI should show. */
  emit: (event: AgentEvent) => void;
  /** Retry a lost transport while preserving the provider-owned conversation. */
  reconnect?: () => boolean;
  /** Open a provider-managed sign-in URL in the system browser. */
  openUrl?: (url: string) => Promise<void>;
  /** Provider-owned processes may live under a shared daemon instead of our transport. */
  runtimeProcesses?: (pids: number[]) => Promise<void>;
  /** Interrupt owned Codex work through native control if the UI transport is unresponsive. */
  interruptFallback?: () => Promise<void>;
  /** Reload an idle local service after credentials changed through a CLI command. */
  syncAccount?: (signedIn: boolean) => Promise<"unchanged" | "deferred" | "restarted">;
  /** Read child status associated with the given Antigravity ACP tool calls. */
  readAntigravitySubagents?: (sessionId: string, callIds: string[]) => Promise<AntigravitySubagentUpdate[]>;
  /** Read Claude Code's on-disk state for background agents of a session. */
  readClaudeSubagents?: (sessionId: string, agentIds: string[]) => Promise<ClaudeSubagentSnapshot[]>;
  /** Read whether the native Antigravity conversation is still active. */
  readAntigravityActivity?: (sessionId: string) => Promise<boolean | null>;
  /**
   * Workspace-scoped file service advertised to protocols such as ACP.
   * Implementations must enforce canonical containment after following
   * filesystem links, not merely trust the adapter's normalized path.
   */
  files?: {
    readText: (path: string) => Promise<{ content: string; binary: boolean; tooLarge: boolean }>;
    writeText: (path: string, content: string) => Promise<void>;
  };
}

/**
 * One protocol, translated.
 *
 * Adapters own their protocol's bookkeeping — request ids, session ids,
 * half-finished tool calls — and nothing else. They never see React, the
 * store, or the terminal they replaced.
 */
export interface AgentAdapter {
  /**
   * Arguments to append to the agent's headless invocation, derived from what
   * the user typed (`--model`, `--continue`, …). Agents that carry those in
   * their protocol instead return nothing here.
   */
  args: (launch: AgentLaunch) => string[];
  /** The process is up: send whatever handshake the protocol needs. */
  start: (ctx: AdapterContext) => void;
  /** Serializable protocol bookkeeping for reattaching a surviving process. */
  checkpoint?: () => unknown;
  restore?: (checkpoint: unknown) => boolean;
  /**
   * Learn the calls in a transcript this adapter did not stream itself, such as
   * history restored after a relaunch, so later frames can update those rows.
   */
  adoptTranscript?: (items: AgentItem[]) => void;
  /**
   * A surviving process was reattached from a checkpoint. `items` are the
   * restored rows, which can include rows left by an even older process.
   */
  reattached?: (ctx: AdapterContext, items: AgentItem[]) => void;
  /** One line from the agent's stdout. */
  receive: (line: string, ctx: AdapterContext) => void;
  /** The user submitted text and optional images. */
  prompt: (prompt: AgentPrompt, ctx: AdapterContext) => void;
  /**
   * Add input to the turn already in flight. Resolves false when the provider
   * rejects same-turn steering, so the session can safely put the prompt back
   * in its queue.
   */
  steer?: (prompt: AgentPrompt, ctx: AdapterContext) => Promise<boolean> | boolean;
  /** Send a message directly to a provider-owned child thread. */
  promptSubagent?: (
    threadId: string,
    prompt: AgentPrompt,
    ctx: AdapterContext,
  ) => Promise<boolean> | boolean;
  /** Resolve and hydrate a provider-owned child before its focused UI opens. */
  inspectSubagent?: (
    callId: string,
    threadId: string | null,
    ctx: AdapterContext,
  ) => Promise<boolean> | boolean;
  /**
   * The user submitted text starting with `/`. Returning `"handled"` means
   * the adapter ran a local-only command; `"handled-turn"` means its RPC also
   * started or resumed user-facing work; `"prompt"` sends the text on as a
   * normal message, which is how agents that interpret slash text themselves
   * (Claude, ACP) receive their commands.
   */
  command?: (
    text: string,
    ctx: AdapterContext,
    images?: AgentImageAttachment[],
  ) => AgentCommandResult;
  /** Whether this slash command can consume attached images instead of becoming a normal prompt. */
  commandSupportsImages?: (text: string) => boolean;
  /**
   * Apply model or reasoning configuration and resolve only after the provider
   * has accepted it. Sessions use this before dispatching the next message so
   * an active turn is never changed underneath itself. Return false to use the
   * provider's native slash-command fallback for that setting.
   */
  configure?: (
    kind: "model" | "effort",
    value: string,
    ctx: AdapterContext,
  ) => Promise<boolean> | boolean;
  /**
   * Whether a local command may bypass the follow-up queue while a turn is
   * running. This is reserved for control-plane operations such as Codex
   * `/goal pause`: queueing the command would make it impossible to stop the
   * automatic continuation it is meant to control.
   */
  commandAvailableDuringTurn?: (text: string) => boolean;
  /**
   * The user closed the side chat opened by `/side` or `/btw`. The next side
   * command must start a fresh conversation, and provider resources held for
   * follow-ups can be released.
   */
  closeSide?: (ctx: AdapterContext) => void;
  /**
   * Apply a session-wide access level. `default` must remove Duckweed's
   * overrides so the agent's own configuration remains authoritative.
   */
  configureAccess?: (
    mode: AgentAccessMode,
    ctx: AdapterContext,
  ) => Promise<boolean> | boolean;
  /**
   * Continue a past conversation, in-protocol.
   *
   * Codex (`thread/resume`) and ACP agents that advertise `loadSession`
   * (`session/load`) can swap conversations without restarting. A fulfilled
   * promise reports whether the protocol accepted the requested session.
   * Returning `false`, or leaving this out as Claude does, means the running
   * adapter cannot resume through its protocol. Automatic recovery disables
   * forking so a slow connection cannot silently replace the original thread.
   */
  resume?: (
    sessionId: string,
    ctx: AdapterContext,
    options?: { allowFork?: boolean },
  ) => Promise<boolean> | false;
  /** Whether a new process for this adapter can natively restore the current conversation. */
  canResume?: () => boolean;
  /** The user asked the current turn to stop. */
  interrupt: (ctx: AdapterContext) => void;
  /** The user answered a permission prompt. */
  respond: (permissionId: string, optionId: string, ctx: AdapterContext) => void;
  /**
   * The user answered a question the agent asked. Only adapters that implement
   * this may emit a `question` permission: without it the card would collect an
   * answer with nowhere to send it.
   */
  answer?: (
    permissionId: string,
    answers: AgentQuestionAnswer[],
    ctx: AdapterContext,
  ) => void;
  /** Refresh the selectable model catalog without starting a conversation turn. */
  refreshModels?: (ctx: AdapterContext) => void;
  /** Actual local thread id for desktop links, which can differ from the session id. */
  desktopThreadId?: () => string | null;
  /** Refresh provider-owned skills, apps, plugins, MCP servers and hooks. */
  refreshExtensions?: (ctx: AdapterContext) => Promise<AgentExtension[]> | AgentExtension[];
  /** Fresh daemon-side check before stopping a session for idle suspension. */
  hasBackgroundTerminals?: (ctx: AdapterContext) => Promise<boolean>;
  /** Reconcile local commands with the provider's task reports. */
  observeProcesses?: (state: AgentSessionState, snapshot: ProcessSnapshot, ctx: AdapterContext) => void;
  /** Refresh provider-owned background terminals, tasks and worktrees. */
  refreshTasks?: (ctx: AdapterContext) => Promise<AgentRuntimeTask[]> | AgentRuntimeTask[];
  /** Stop one provider-owned long-running task when the protocol supports it. */
  stopTask?: (taskId: string, ctx: AdapterContext) => Promise<boolean> | boolean;
  /** Authenticate without replacing the custom UI with a shell. */
  authenticate?: (action: "login" | "logout", ctx: AdapterContext, device?: boolean) => Promise<boolean>;
  /** Reject unconfirmed requests so their input can be preserved before reconnection. */
  connectionLost?: (ctx: AdapterContext) => void;
  /** Release subscriptions and cancel timers before the transport is stopped. */
  dispose?: (ctx: AdapterContext, options?: { preserveWork?: boolean }) => void | Promise<void>;
  /**
   * Background work runs inside the agent process. When that process is gone,
   * rows it left running can never report back and must be settled.
   */
  backgroundWorkEndsWithProcess?: boolean;
  /**
   * The session is closing. Adapters that end on stdin EOF rather than a kill
   * say so, and the session closes their stdin first.
   */
  endsOnStdinClose?: boolean;
}

/** Return the exact original image source, never its display-only thumbnail. */
export function imagePayloadDataUrl(image: AgentImageAttachment): string {
  return image.dataUrl;
}

/** Strip the original data-URL header for protocols that carry MIME separately. */
export function imagePayloadBase64(image: AgentImageAttachment): string {
  const dataUrl = imagePayloadDataUrl(image);
  const comma = dataUrl.indexOf(",");
  return comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
}

/** Parse a protocol line, ignoring anything that is not JSON we can read. */
export function parseJson(line: string): Record<string, unknown> | null {
  if (!line.startsWith("{")) return null;
  try {
    const value = JSON.parse(line) as unknown;
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    // Agents interleave human-readable logs with protocol lines; a line we
    // cannot parse is almost always one of those, not a broken session.
    return null;
  }
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** Collapse a value to one display line: a command, a path, a short summary. */
export function oneLine(text: string, limit = 160): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1)}…`;
}
