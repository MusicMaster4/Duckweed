import { recentProjectPaths } from "./recentProjects";
import { readTabGroup } from "./tabGroups";
import { uid } from "./layout";
import { newTermId, type InputMode } from "./terminals";
import type { LayoutNode, Tab, TabGroup } from "./types";
import { localStorageKey, readStoredValue, saveDurably } from "./durableStorage";
import type { AgentFollowupMode } from "./agents/types";
import { agentUiPreferences, type AgentUiPreferences } from "./agents/uiPreferences";
import { codexCapacityReplySettings, type CodexCapacityReplySettings } from "./agents/capacityReply";

import { automaticApprovalSetting, type AutomaticApproval } from "./agents/automaticApproval";
import { inboxReviewMinutes } from "./inbox";
import { DEFAULT_SLEEP_IDLE_THREADS, sleepIdleMinutes } from "./threadSleep";
import { unusedThreadDays } from "./unusedThreads";

const KEY = "duckweed:state:v1";
export const DEFAULT_TOOLS_WIDTH = 260;

export interface PersistedTab {
  activeLeaf?: string;
  /**
   * The tab's id, kept across restarts so per-tab data — checklists today —
   * finds its tab again. Absent in saves written before this existed; boot
   * mints a fresh one then, which loses nothing that was ever stored.
   */
  id?: string;
  title: string;
  root: LayoutNode;
  /** Folder this tab works in — projects belong to tabs, not to the window. */
  project: string | null;
  pinned?: boolean;
  group?: TabGroup | null;
  /** Tab accent color id, or null/absent for default. */
  color?: string | null;
  /** Tab icon id, or null/absent for the default folder. */
  icon?: string | null;
}

export interface Persisted {
  version: 1;
  savedAt?: number;
  /** Last folder opened anywhere, used only to seed the folder picker. */
  project: string | null;
  recents: string[];
  fontSize: number;
  shell: string | null;
  /** Colourise output that arrives with no ANSI colour of its own. */
  highlight: boolean;
  /**
   * Mark finished background processes: rose outline on the pane and a
   * completion dot on the tab until the user reviews it.
   */
  completionHighlights: boolean;
  /** Play the bundled cue whenever a process or persistent agent finishes. */
  completionSoundEnabled: boolean;
  /** Tint the workspace frame and status bar with the active tab's colour. */
  tintWorkspaceWithTabColor: boolean;
  /**
   * Choose which recognised coding-agent CLIs use Duckweed's interface instead
   * of their terminal UI on new launches.
   */
  customAgentUi: AgentUiPreferences;
  /** Default delivery for messages submitted while an agent turn is active. */
  agentFollowupMode: AgentFollowupMode;
  /**
   * After sending a message in an agent thread, minimize it and open the next
   * Inbox thread. When off, the sent thread stays selected.
   */
  advanceAfterSend: boolean;
  /** Minutes a read thread stays in the Inbox after you leave it. */
  inboxReviewMinutes: number;
  /** Show threads waiting on background work in the Inbox instead of Running. */
  backgroundWaitInInbox: boolean;
  /** Close idle threads after `unusedThreadDays` days without use. */
  closeUnusedThreads: boolean;
  unusedThreadDays: number;
  /** Suspend idle background agent threads that are not running or in Inbox. */
  sleepIdleThreads: boolean;
  sleepIdleMinutes: number;
  /**
   * Send the start of each new thread's first message to OpenRouter and use
   * the answer as the thread name. Needs a saved OpenRouter key.
   */
  autoNameThreads: boolean;
  codexCapacityReply: CodexCapacityReplySettings;
  /**
   * Approve agent permission requests while the daily usage lockout is active.
   * This is opt-in because unattended approvals can cause destructive changes.
   */
  autoApproveLockedRequests: boolean;
  automaticApproval: AutomaticApproval;
  /** Warp-style command editor, or a conventional raw terminal. */
  inputMode: InputMode;
  /**
   * Ask before closing a pane, tab, or the window when a process is still
   * running. Users can turn this off from the dialog ("Don't show this again")
   * or from Settings.
   */
  confirmCloseRunning: boolean;
  /** After an unexpected exit, offer to continue the interrupted threads. */
  askResumeInterrupted: boolean;
  /** Left tool dock: whether it is showing, and how wide it was left. */
  toolsOpen: boolean;
  toolsWidth: number;
  /** Workspace arrangement; recoverable agent state is stored by terminal id. */
  tabs: PersistedTab[];
  activeTabIndex: number;
}

function isLayout(node: unknown): node is LayoutNode {
  if (!node || typeof node !== "object") return false;
  const n = node as Record<string, unknown>;
  if (n.kind === "leaf") return true;
  if (n.kind === "split") {
    return (
      (n.dir === "row" || n.dir === "col") &&
      Array.isArray(n.children) &&
      n.children.length > 0 &&
      n.children.every(isLayout)
    );
  }
  return false;
}

/** Keep pane identities so drafts, agent sessions and schedules find their owner. */
export function rehydrate(node: LayoutNode): LayoutNode {
  if (node.kind === "leaf") {
    // Shells do not survive a restart, but where the user filed them does.
    return {
      kind: "leaf",
      id: typeof node.id === "string" && node.id ? node.id : uid("p"),
      term: typeof node.term === "string" && node.term ? node.term : newTermId(),
      pinned: node.pinned === true ? true : undefined,
    };
  }
  const children = node.children.map(rehydrate);
  const sizes =
    Array.isArray(node.sizes) && node.sizes.length === children.length
      ? node.sizes
      : children.map(() => 1 / children.length);
  return { kind: "split", id: uid("s"), dir: node.dir, children, sizes };
}

export function load(): Persisted | null {
  try {
    const raw = readStoredValue(KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Persisted;
    if (parsed.version !== 1) return null;
    const project = typeof parsed.project === "string" ? parsed.project : null;
    const tabs = (parsed.tabs ?? [])
      .filter((t) => isLayout(t.root))
      // Written before projects moved onto tabs: every tab was in the one
      // window-wide project, so that is where they all belong now.
      .map((t) => ({
        ...t,
        id: typeof t.id === "string" && t.id ? t.id : undefined,
        project: typeof t.project === "string" || t.project === null ? t.project : project,
        pinned: t.pinned === true,
        color: typeof t.color === "string" ? t.color : null,
        group: t.pinned ? null : readTabGroup(t.group),
        icon: typeof t.icon === "string" ? t.icon : null,
      }));
    return {
      version: 1,
      project,
      recents: Array.isArray(parsed.recents) ? recentProjectPaths(parsed.recents) : [],
      fontSize: typeof parsed.fontSize === "number" ? parsed.fontSize : 13.5,
      shell: typeof parsed.shell === "string" ? parsed.shell : null,
      highlight: typeof parsed.highlight === "boolean" ? parsed.highlight : true,
      completionHighlights:
        typeof parsed.completionHighlights === "boolean" ? parsed.completionHighlights : true,
      completionSoundEnabled:
        typeof parsed.completionSoundEnabled === "boolean" ? parsed.completionSoundEnabled : true,
      // Opt in so existing windows keep their current neutral background.
      tintWorkspaceWithTabColor:
        typeof parsed.tintWorkspaceWithTabColor === "boolean"
          ? parsed.tintWorkspaceWithTabColor
          : false,
      // Older saves used one boolean for all harnesses.
      customAgentUi: agentUiPreferences(parsed.customAgentUi),
      agentFollowupMode: parsed.agentFollowupMode === "steer" ? "steer" : "queue",
      // Default on: older saves keep the move-to-next-thread behavior.
      advanceAfterSend: parsed.advanceAfterSend !== false,
      inboxReviewMinutes: inboxReviewMinutes(parsed.inboxReviewMinutes),
      backgroundWaitInInbox: parsed.backgroundWaitInInbox === true,
      closeUnusedThreads: parsed.closeUnusedThreads !== false,
      unusedThreadDays: unusedThreadDays(parsed.unusedThreadDays),
      sleepIdleThreads:
        typeof parsed.sleepIdleThreads === "boolean"
          ? parsed.sleepIdleThreads
          : DEFAULT_SLEEP_IDLE_THREADS,
      sleepIdleMinutes: sleepIdleMinutes(parsed.sleepIdleMinutes),
      // Never start sending prompts to a third party without an explicit choice.
      autoNameThreads: parsed.autoNameThreads === true,
      codexCapacityReply: codexCapacityReplySettings(parsed.codexCapacityReply),
      // Never infer consent from an older save.
      autoApproveLockedRequests: parsed.autoApproveLockedRequests === true,
      automaticApproval: automaticApprovalSetting(parsed.automaticApproval),
      inputMode: parsed.inputMode === "raw" ? "raw" : "editor",
      // Default on so a missing field from older saves still asks before killing work.
      confirmCloseRunning:
        typeof parsed.confirmCloseRunning === "boolean" ? parsed.confirmCloseRunning : true,
      askResumeInterrupted: parsed.askResumeInterrupted !== false,
      toolsOpen: parsed.toolsOpen === true,
      toolsWidth: typeof parsed.toolsWidth === "number" ? parsed.toolsWidth : DEFAULT_TOOLS_WIDTH,
      tabs,
      activeTabIndex: typeof parsed.activeTabIndex === "number" ? parsed.activeTabIndex : 0,
    };
  } catch {
    return null;
  }
}

export function save(state: {
  project: string | null;
  recents: string[];
  fontSize: number;
  shell: string | null;
  highlight: boolean;
  completionHighlights: boolean;
  completionSoundEnabled: boolean;
  tintWorkspaceWithTabColor: boolean;
  customAgentUi: AgentUiPreferences;
  agentFollowupMode: AgentFollowupMode;
  advanceAfterSend: boolean;
  inboxReviewMinutes: number;
  backgroundWaitInInbox: boolean;
  closeUnusedThreads: boolean;
  unusedThreadDays: number;
  sleepIdleThreads: boolean;
  sleepIdleMinutes: number;
  autoNameThreads: boolean;
  codexCapacityReply: CodexCapacityReplySettings;
  autoApproveLockedRequests: boolean;
  automaticApproval: AutomaticApproval;
  inputMode: InputMode;
  confirmCloseRunning: boolean;
  askResumeInterrupted: boolean;
  toolsOpen: boolean;
  toolsWidth: number;
  tabs: Tab[];
  activeTabId: string;
}): void {
  try {
    const payload: Persisted = {
      version: 1,
      savedAt: Date.now(),
      project: state.project,
      recents: recentProjectPaths(state.recents),
      fontSize: state.fontSize,
      shell: state.shell,
      highlight: state.highlight,
      completionHighlights: state.completionHighlights,
      completionSoundEnabled: state.completionSoundEnabled,
      tintWorkspaceWithTabColor: state.tintWorkspaceWithTabColor,
      customAgentUi: state.customAgentUi,
      agentFollowupMode: state.agentFollowupMode,
      advanceAfterSend: state.advanceAfterSend,
      inboxReviewMinutes: inboxReviewMinutes(state.inboxReviewMinutes),
      backgroundWaitInInbox: state.backgroundWaitInInbox,
      closeUnusedThreads: state.closeUnusedThreads,
      unusedThreadDays: unusedThreadDays(state.unusedThreadDays),
      sleepIdleThreads: state.sleepIdleThreads,
      sleepIdleMinutes: sleepIdleMinutes(state.sleepIdleMinutes),
      autoNameThreads: state.autoNameThreads,
      codexCapacityReply: state.codexCapacityReply,
      autoApproveLockedRequests: state.autoApproveLockedRequests,
      automaticApproval: automaticApprovalSetting(state.automaticApproval),
      inputMode: state.inputMode,
      confirmCloseRunning: state.confirmCloseRunning,
      askResumeInterrupted: state.askResumeInterrupted,
      toolsOpen: state.toolsOpen,
      toolsWidth: state.toolsWidth,
      tabs: state.tabs.map((t) => ({
        id: t.id,
        title: t.title,
        root: t.root,
        activeLeaf: t.activeLeaf,
        project: t.project?.path ?? null,
        pinned: t.pinned === true ? true : undefined,
        color: t.color ?? null,
        icon: t.icon ?? null,
        group: t.group ?? null,
      })),
      activeTabIndex: Math.max(
        0,
        state.tabs.findIndex((t) => t.id === state.activeTabId),
      ),
    };
    const raw = JSON.stringify(payload);
    try { localStorage.setItem(localStorageKey(KEY), raw); }
    catch (error) { console.error("failed to save local workspace", error); }
    saveDurably(KEY, raw);
  } catch {
    // Storage can be unavailable (private mode, quota); layout persistence is
    // a convenience, never a requirement.
  }
}

export function pushRecent(recents: string[], path: string): string[] {
  return recentProjectPaths([path, ...recents]);
}
