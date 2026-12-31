import { completionTargets, scheduleDestination, validRepeat } from "./scheduledSend";
import { localStorageKey, readStoredValue, releaseStoredValue, saveRecoveryDurably } from "./durableStorage";
import type { AgentLaunch } from "./agents/launch";
import { AGENT_IDS } from "./agents/catalog";
import type { AgentImageAttachment, AgentItem, AgentPrompt, AgentSessionState } from "./agents/types";
import type { ScheduledSend, TimedSend } from "./scheduledSend";

export const RECOVERY_KEY = "duckweed:workspace-recovery:v1";

export interface AgentRecovery {
  runtime?: {
    instanceId: string;
    sequence: number;
    adapter: unknown;
    userInitiatedTurn: boolean;
    interrupted: boolean;
    state: Omit<AgentSessionState, "items" | "pending">;
  };
  launch: AgentLaunch;
  cwd: string;
  sessionId: string | null;
  draftThreadId?: string;
  draft: string;
  continuation?: AgentSessionState["continuation"];
  images: AgentImageAttachment[];
  history: string[];
  queued: Array<{ id: string; prompt: AgentPrompt; echoed: boolean }>;
  queuePaused?: boolean;
  configurationBlocked?: boolean;
  items: AgentItem[];
  usage: AgentSessionState["usage"];
  goal?: AgentSessionState["goal"];
  serviceTier?: string | null;
  /** True while the session had in-flight turns, subagents, goals, or background tasks. */
  activeWork?: boolean;
}

export interface PaneRecovery {
  cwd?: string;
  shell?: string | null;
  title?: string;
  draft?: string;
  history?: string[];
  agent?: AgentRecovery | null;
  timed?: TimedSend | null;
  timedMessages?: TimedSend[];
  scheduled?: ScheduledSend | null;
  /** Last activity before Duckweed closed unexpectedly during this thread's work. */
  interruptedAt?: number | null;
}

interface RecoveryState {
  version: 1;
  savedAt: number;
  panes: Record<string, PaneRecovery>;
}

function validAgent(agent: AgentRecovery | null | undefined): agent is AgentRecovery {
  const launch = agent?.launch;
  return !!agent && !!launch && AGENT_IDS.includes(launch.agent) &&
    typeof launch.program === "string" && typeof agent.cwd === "string" &&
    !!launch.env && typeof launch.env === "object" &&
    [launch.args, launch.wrapperArgs, launch.forwardArgs, agent.history].every((rows) =>
      Array.isArray(rows) && rows.every((row) => typeof row === "string")) &&
    Array.isArray(agent.items) && agent.items.every((item) => item && typeof item.kind === "string") &&
    Array.isArray(agent.queued) && agent.queued.every((entry) => entry &&
      typeof entry.id === "string" && typeof entry.prompt?.text === "string" && Array.isArray(entry.prompt.images)) &&
    Array.isArray(agent.images) && typeof agent.draft === "string" && !!agent.usage;
}

function validImages(images: AgentImageAttachment[]) {
  return Array.isArray(images) && images.every(image => image && typeof image.id === "string" &&
    typeof image.name === "string" && typeof image.dataUrl === "string" &&
    ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(image.mimeType));
}

function validTimed(send: TimedSend) {
  return send && Number.isFinite(send.at) && (send.text === undefined || typeof send.text === "string") &&
    validRepeat(send) && (send.images === undefined || validImages(send.images));
}

function validTargets(send: ScheduledSend) {
  const targets = completionTargets(send);
  return Array.isArray(targets) && targets.length > 0 &&
    targets.every(target => typeof target?.targetTermId === "string" && target.targetTermId &&
      typeof target.targetLabel === "string") &&
    new Set(targets.map(target => target.targetTermId)).size === targets.length &&
    (!send.triggered || targets.length === 1);
}

// Only an explicitly empty history is evidence that a shell was unused.
function parseShellHistory(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  if (!value.length) return [];
  const commands = value.filter(entry => typeof entry === "string");
  return commands.length ? commands : undefined;
}

export function parseRecovery(raw: string | null): RecoveryState {
  const empty: RecoveryState = { version: 1, savedAt: 0, panes: {} };
  try {
    const value = JSON.parse(raw ?? "null");
    if (value?.version !== 1 || !value.panes || typeof value.panes !== "object" || Array.isArray(value.panes)) return empty;
    const panes: Record<string, PaneRecovery> = {};
    for (const [id, candidate] of Object.entries(value.panes)) {
      if (!candidate || typeof candidate !== "object") continue;
      const pane = candidate as PaneRecovery;
      const agent = validAgent(pane.agent) ? pane.agent : null;
      // Older schedules predate destination tracking. Recover their recipient
      // before restoring the agent, so a failed launch never redirects a prompt.
      function bind<T extends TimedSend | ScheduledSend>(send: T): T {
        if (send.destination !== undefined || !agent) return send;
        return { ...send, destination: scheduleDestination({
          agent: agent.launch.agent, sessionId: agent.sessionId ?? null,
        }) };
      }
      const scheduled = pane.scheduled;
      const payload = scheduled?.payload;
      panes[id] = {
        cwd: typeof pane.cwd === "string" ? pane.cwd : undefined,
        shell: typeof pane.shell === "string" ? pane.shell : null,
        title: typeof pane.title === "string" ? pane.title : undefined,
        draft: typeof pane.draft === "string" ? pane.draft : undefined,
        history: parseShellHistory(pane.history),
        timedMessages: Array.isArray(pane.timedMessages) ? pane.timedMessages
          .filter(send => validTimed(send) && typeof send.id === "string").map(bind) : [],
        timed: pane.timed && validTimed(pane.timed) ? bind(pane.timed) : null,
        scheduled: scheduled && typeof scheduled === "object" && validTargets(scheduled) &&
          (scheduled.triggered === undefined || typeof scheduled.triggered === "boolean") &&
          (payload === undefined || (payload && typeof payload.text === "string" && validImages(payload.images)))
          ? bind(scheduled) : null,
        interruptedAt: agent && Number.isFinite(pane.interruptedAt) ? pane.interruptedAt : null,
        agent,
      };
    }
    return { version: 1, savedAt: Number.isFinite(value.savedAt) ? value.savedAt : 0, panes };
  } catch {
    return empty;
  }
}

export const RECOVERY_SAVE_INTERVAL_MS = 250;
export const RECOVERY_SAVE_MAX_INTERVAL_MS = 10_000;

/**
 * Every checkpoint serializes the panes that changed and copies them through
 * IPC and onto disk. A long transcript makes that megabytes, and repeating it
 * four times a second while its agent streams exhausts the renderer's memory.
 * Space checkpoints in proportion to their size instead; native replay covers
 * the gap.
 */
export function recoverySaveDelay(changedLength: number): number {
  return Math.min(RECOVERY_SAVE_MAX_INTERVAL_MS, Math.max(RECOVERY_SAVE_INTERVAL_MS, Math.ceil(changedLength / 2048)));
}

/**
 * One checkpoint. Serializing is lazy: a workspace holds over a hundred
 * megabytes of transcripts, and a checkpoint that touched one pane must not
 * build, send or write the rest.
 */
export interface RecoverySnapshot {
  savedAt: number;
  /** Every pane, in order. */
  ids: string[];
  /** Panes that differ from the previous checkpoint. */
  changed: string[];
  /** JSON of one pane. */
  json(id: string): string;
  /** The whole document. Costs the size of the workspace. */
  raw(): string;
  /** Upper bound for the length of `raw()`, known without building it. */
  size: number;
}

/** Larger snapshots cannot fit the WebView quota and only live in app-data. */
export const RECOVERY_LOCAL_STORAGE_MAX_LENGTH = 1_000_000;

type ScheduleSave = (save: () => void, delayMs: number) => () => void;

const scheduleSave: ScheduleSave = (save, delayMs) => {
  const timer = setTimeout(save, delayMs);
  return () => clearTimeout(timer);
};

/**
 * Updates are immediately readable, including for unmounted panes. Batch disk
 * checkpoints across all sessions so typing never serializes every transcript.
 * The timer is not reset by edits, so continuous output still reaches disk.
 */
export function createRecoveryStore(
  read: () => string | null,
  write: (snapshot: RecoverySnapshot) => void,
  schedule: ScheduleSave = scheduleSave,
) {
  let state: RecoveryState | null = null;
  let frozen = false;
  let dirty = false;
  let cancelSave: (() => void) | null = null;
  let changedLength = 0;
  // What the stored document measured, then the panes serialized since.
  let restoredLength = 0;
  const lengths = new Map<string, number>();
  const changed = new Set<string>();
  // Recovery patches replace pane snapshots. Reuse JSON for untouched panes
  // instead of walking their histories and image attachments on every save.
  const serialized = new Map<string, { pane: PaneRecovery; json: string }>();
  const load = () => {
    if (!state) {
      const raw = read();
      restoredLength = raw?.length ?? 0;
      state = parseRecovery(raw);
    }
    return state;
  };
  const json = (id: string): string => {
    const pane = load().panes[id];
    let cached = serialized.get(id);
    if (cached?.pane !== pane) {
      cached = { pane, json: JSON.stringify(pane) };
      serialized.set(id, cached);
      lengths.set(id, cached.json.length);
    }
    return cached.json;
  };
  const flush = () => {
    cancelSave?.();
    cancelSave = null;
    if (!dirty) return;
    const current = load();
    const savedAt = current.savedAt = Math.max(Date.now(), current.savedAt + 1);
    const ids = Object.keys(current.panes);
    const touched = ids.filter((id) => changed.has(id));
    changed.clear();
    changedLength = 0;
    for (const id of touched) changedLength += json(id).length;
    let size = restoredLength + 64;
    for (const id of ids) size += (lengths.get(id) ?? 0) + id.length + 4;
    write({
      savedAt,
      ids,
      changed: touched,
      json,
      raw: () => `{"version":1,"savedAt":${savedAt},"panes":{${
        ids.map((id) => `${JSON.stringify(id)}:${json(id)}`).join(",")}}}`,
      size,
    });
    dirty = false;
  };
  const persist = () => {
    dirty = true;
    cancelSave ??= schedule(flush, recoverySaveDelay(changedLength));
  };
  const update = (id: string, patch: Partial<PaneRecovery>) => {
    if (frozen) return;
    const previous = load().panes[id];
    if (previous && Object.entries(patch).every(([key, value]) =>
      previous[key as keyof PaneRecovery] === value)) return;
    load().panes[id] = { ...previous, ...patch };
    changed.add(id);
    persist();
  };
  return {
    get(id: string): PaneRecovery | undefined { return load().panes[id]; },
    entries(): Array<[string, PaneRecovery]> { return Object.entries(load().panes); },
    update,
    /**
     * Update and write at once. Large workspaces space checkpoints up to ten
     * seconds apart, and a reload or an update install ends the page before a
     * later checkpoint can land. Schedules are rare, deliberate edits that the
     * user expects to outlive either one.
     */
    commit(id: string, patch: Partial<PaneRecovery>) {
      update(id, patch);
      flush();
    },
    prune(ids: string[]) {
      if (frozen) return;
      const keep = new Set(ids);
      let removed = false;
      for (const id of Object.keys(load().panes)) {
        if (!keep.has(id)) {
          delete load().panes[id];
          serialized.delete(id);
          lengths.delete(id);
          removed = true;
        }
      }
      for (const [id, pane] of Object.entries(load().panes)) {
        if (pane.scheduled && completionTargets(pane.scheduled).some(target => !keep.has(target.targetTermId))) {
          load().panes[id] = { ...pane, scheduled: null };
          changed.add(id);
          removed = true;
        }
      }
      if (removed) persist();
    },
    remove(id: string) {
      if (frozen) return;
      let removed = Object.hasOwn(load().panes, id);
      delete load().panes[id];
      serialized.delete(id);
      lengths.delete(id);
      for (const [paneId, pane] of Object.entries(load().panes)) {
        if (pane.scheduled && completionTargets(pane.scheduled).some(target => target.targetTermId === id)) {
          load().panes[paneId] = { ...pane, scheduled: null };
          changed.add(paneId);
          removed = true;
        }
      }
      if (removed) persist();
    },
    flush,
    freeze() {
      flush();
      frozen = true;
    },
  };
}

export const workspaceRecovery = createRecoveryStore(
  () => {
    const raw = readStoredValue(RECOVERY_KEY);
    // A restored document over the WebView quota is held in memory until it is
    // read. Once parsed, that copy would stay for the life of the page.
    releaseStoredValue(RECOVERY_KEY);
    return raw;
  },
  (snapshot) => {
    try {
      const storage = globalThis.window?.localStorage ?? globalThis.localStorage;
      // A doomed write still copies the whole snapshot before the quota
      // rejects it. Drop the stale local copy so it cannot outvote app-data.
      const local = localStorageKey(RECOVERY_KEY);
      if (snapshot.size > RECOVERY_LOCAL_STORAGE_MAX_LENGTH) storage.removeItem(local);
      else storage.setItem(local, snapshot.raw());
    } catch (error) { console.error("failed to save local workspace recovery", error); }
    // Images can exceed the WebView quota. Still save the native copy.
    saveRecoveryDurably(snapshot);
  },
);
