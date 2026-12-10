import { startMobilePromptSync } from "./lib/mobilePromptSync";
import { mobileAgentExperience, mobileExperienceOlderItems } from "./lib/mobileExperience";
import * as mobileAgentHistory from "./lib/agents/history";
import { mobileSlashCommands } from "./lib/mobileWorkspace";
import { arrangeTabGroups, assignTabGroup, updateTabGroup } from "./lib/tabGroups";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from "react";
import { flushSync } from "react-dom";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { exit } from "@tauri-apps/plugin-process";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";

import { ChangesPanel } from "./components/ChangesPanel";
import { CommandPalette, type PaletteAction } from "./components/CommandPalette";
import { FileEditor } from "./components/FileEditor";
import {
  PaneTree,
  type PaneLayoutMotion,
  type PaneTreeShared,
} from "./components/PaneTree";
import { PowerWatchBanner } from "./components/PowerWatchBanner";
import { StatusBar } from "./components/StatusBar";
import { TabStrip } from "./components/TabStrip";
import { TitleBar } from "./components/TitleBar";
import { SettingsMenu } from "./components/SettingsMenu";
import {
  ToolsPanel,
  TOOLS_MAX_WIDTH,
  TOOLS_MIN_WIDTH,
  type SectionId as ToolsSectionId,
} from "./components/ToolsPanel";
import { ZoomRail } from "./components/ZoomRail";
import { ConfirmCloseDialog } from "./components/ConfirmCloseDialog";
import { DailyLimitLockout } from "./components/DailyLimitLockout";
import { UpdateDialog } from "./components/UpdateDialog";
import { useDragPane, type DragState } from "./hooks/useDragPane";
import { useGitChanges } from "./hooks/useGitChanges";
import { useUpdater } from "./hooks/useUpdater";
import { useDailyUsage } from "./hooks/useDailyUsage";
import * as bus from "./lib/bus";
import * as checklist from "./lib/checklist";
import * as powerWatch from "./lib/powerWatch";
import type { BusyEntry } from "./lib/powerWatch";
import { agentHasUnfinishedWork } from "./lib/agents/activity";
import { hasActiveSubagents } from "./lib/agents/subagents";
import { AGENTS, AGENT_IDS } from "./lib/agents/catalog";
import * as agentSessions from "./lib/agents/session";
import type { AgentId, AgentImageAttachment } from "./lib/agents/types";
import { agentUiPreferences } from "./lib/agents/uiPreferences";
import { codexCapacityReplySettings } from "./lib/agents/capacityReply";
import {
  automaticApprovalSetting,
  hasPendingAutomaticApproval,
  startAutomaticApprovals,
} from "./lib/agents/automaticApproval";
import { handleUnattendedPermission } from "./lib/agents/autoApproval";
import {
  confirmCloseRunning,
  isConfirmCloseRunningEnabled,
  setConfirmCloseRunningEnabled,
  subscribeConfirmClosePref,
} from "./lib/confirmClose";
import {
  acknowledgeCompletion,
  shouldAcknowledgeMobileCompletion,
  shouldFlashCompletionReview,
  type CompletionFlash,
} from "./lib/completionHighlights";
import {
  chooseCompletionCue,
  playCompletionSound,
  preloadCompletionSound,
} from "./lib/completionSound";
import * as commandHistory from "./lib/commandHistory";
import { clearGreetings } from "./lib/greetings";
import * as suggestFeedback from "./lib/suggestFeedback";
import { observeDesktopActivity } from "./lib/desktopActivity";
import {
  frontendReady,
  agentAutomaticApproval,
  listShells,
  mobileAckCommand,
  mobileCancelCompletion,
  mobileCancelSelectedCompletions,
  mobileCancelTerminalCompletions,
  mobilePollCommands,
  mobileScheduleCompletion,
  mobileSendExperienceHistory,
  mobileSendWorkspace,
  mobileStatus,
  portsList,
  powerAction,
  projectInfo,
  shellIntegrationSet,
  shellIntegrationStatus,
  takeLaunchIntent,
  watchProject,
  type AppPort,
  type LaunchIntent,
  type MobileScheduledCompletionDelivery,
  type ShellIntegrationStatus,
} from "./lib/ipc";
import { cKeyAction, isFullscreenHotkey } from "./lib/platform";
import {
  balance,
  findLeaf,
  insertBeside,
  leaf,
  leaves,
  nextLeaf,
  preferredLeaf,
  removeLeaf,
  removeLeafFromSplit,
  setSizes,
  swapLeaves,
  touchPaneMru,
  uid,
} from "./lib/layout";
import {
  captureLayout,
  getDefaultLayout,
  instantiateLayout,
  type LayoutDraft,
  type LayoutTemplate,
} from "./lib/layouts";
import { tabColorHex } from "./lib/tabColors";
import {
  moveTerminalToSlot,
  toggleLeafPin,
  zoomRailEntries,
  type ZoomRailEntry,
} from "./lib/zoomRail";
import { toggleFullscreen } from "./lib/window";
import { DEFAULT_TOOLS_WIDTH, load, pushRecent, rehydrate, save } from "./lib/persist";
import { flushDurableStorage } from "./lib/durableStorage";
import { workspaceRecovery } from "./lib/workspaceRecovery";
import { deliverDueMessageQueues } from "./lib/scheduledSend";
import {
  shouldPlayCompletionSound,
  isSessionExited,
  shouldSignalCompletion,
  type ProcessState,
} from "./lib/processActivity";
import { setCompletionTaskbarBadge } from "./lib/taskbarCompletion";
import type { AgentTarget, ScheduledSend, SubmitDelivery, TimedSend } from "./lib/scheduledSend";
import { mobileCompletionDelay } from "./lib/mobileCompletion";
import {
  fitMobileWorkspaceSnapshot,
  MOBILE_WORKSPACE_CONVERSATION_BUDGET_BYTES,
  MOBILE_WORKSPACE_SNAPSHOT_BUDGET_BYTES,
  mobileAgentActivity,
  mobileTerminalStatus,
  mobileUsageLimits,
  truncateUtf8,
  truncateUtf8Tail,
  utf8ByteLength,
} from "./lib/mobileWorkspace";
import {
  adjustSettingsIndexOnAppend,
  adjustSettingsIndexOnClose,
  applyStripReorder,
} from "./lib/tabReorder";
import * as terminals from "./lib/terminals";
import {
  cachedUsage,
  loadSettings as loadUsageSettings,
  prefetchUsage,
} from "./lib/usage";
import type {
  EditorReveal,
  LeafNode,
  ProjectInfo,
  ProjectSearchTarget,
  ShellInfo,
  SplitNode,
  Tab,
} from "./lib/types";

interface SpawnOpts {
  cwd: string | null;
  shell: string | null;
  command: string | null;
}

interface OpenFileState {
  path: string;
  reveal: EditorReveal | null;
}

const DEFAULT_FONT_SIZE = 13.5;
const QUICK_MOTION_MS = 140;
const PANE_MOTION_MS = 180;
const TAURI_RUNTIME = "__TAURI_INTERNALS__" in window;

function findSplit(root: Tab["root"], splitId: string): SplitNode | null {
  if (root.kind === "leaf") return null;
  if (root.id === splitId) return root;
  for (const child of root.children) {
    const found = findSplit(child, splitId);
    if (found) return found;
  }
  return null;
}

function findLeafOwner(
  root: Tab["root"],
  leafId: string,
): { split: SplitNode; index: number; cellId: string } | null {
  if (root.kind === "leaf") return null;
  const index = root.children.findIndex((child) => findLeaf(child, leafId));
  if (index < 0) return null;
  const found = findLeafOwner(root.children[index], leafId);
  if (found) return found;
  if (root.children.length > 1) {
    return { split: root, index, cellId: root.children[index].id };
  }
  return null;
}

async function confirmUpdateWithRunningProcesses(): Promise<boolean> {
  const hasRunningProcesses = await terminals.anyHasCloseBlockingWork(
    terminals.allSessionIds(),
  );
  if (!hasRunningProcesses) return true;
  return confirmCloseRunning({
    title: "Install update?",
    message:
      "Some terminals still have running processes. If you update now, their progress will be lost.",
    confirmLabel: "Update anyway",
  });
}

function basename(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

function hasSendablePayload(text: string, images: readonly AgentImageAttachment[]): boolean {
  return text.trim().length > 0 || images.length > 0;
}

/**
 * Stand-in for a restored tab's project until `project_info` answers. The folder
 * name is all the chrome needs to draw, and the branch arrives a tick later.
 */
function provisionalProject(path: string): ProjectInfo {
  return { path, name: basename(path), branch: null, is_git: false };
}

/** True for a title nobody chose, so pointing the tab at a folder may rename it. */
function isAutoTitle(tab: Tab): boolean {
  return /^Terminal \d+$/.test(tab.title) || tab.title === tab.project?.name;
}

function boot() {
  const saved = load();
  const startupSpawns = new Map<string, SpawnOpts>();
  if (saved && saved.tabs.length > 0) {
    const tabs: Tab[] = saved.tabs.map((entry, i) => {
      const root = rehydrate(entry.root);
      return {
        // Keep the saved id: per-tab checklists are filed under it.
        id: entry.id ?? uid("tab"),
        title: entry.title || `Terminal ${i + 1}`,
        root,
        activeLeaf: leaves(root).find((node) => node.id === entry.activeLeaf)?.id ?? leaves(root)[0].id,
        zoomedLeaf: leaves(root).find((node) => node.id === entry.zoomedLeaf)?.id ?? null,
        project: entry.project ? provisionalProject(entry.project) : null,
        pinned: entry.pinned === true,
        color: entry.color ?? null,
        icon: entry.icon ?? null,
        group: entry.group ?? null,
      };
    });
    const index = Math.min(Math.max(0, saved.activeTabIndex), tabs.length - 1);
    const startupLayout = getDefaultLayout();
    const startupTab = tabs[index];
    // A template can seed a legacy layout-only save, but must never replace
    // recoverable panes, drafts or schedules.
    if (startupLayout && startupTab.project &&
        !leaves(startupTab.root).some((node) => workspaceRecovery.get(node.term))) {
      const root = instantiateLayout(startupLayout.root, (command) => {
        const term = terminals.newTermId();
        startupSpawns.set(term, {
          cwd: startupTab.project?.path ?? null,
          shell: saved.shell,
          command: command.trim() || null,
        });
        return leaf(term);
      });
      tabs[index] = { ...startupTab, root, activeLeaf: leaves(root)[0].id, zoomedLeaf: null };
    }
    return {
      tabs,
      activeTabId: tabs[index].id,
      lastProject: saved.project,
      recents: saved.recents,
      fontSize: saved.fontSize,
      shell: saved.shell,
      highlight: saved.highlight,
      completionHighlights: saved.completionHighlights,
      completionSoundEnabled: saved.completionSoundEnabled,
      tintWorkspaceWithTabColor: saved.tintWorkspaceWithTabColor,
      customAgentUi: saved.customAgentUi,
      agentFollowupMode: saved.agentFollowupMode,
      codexCapacityReply: saved.codexCapacityReply,
      autoApproveLockedRequests: saved.autoApproveLockedRequests,
      automaticApproval: saved.automaticApproval,
      inputMode: saved.inputMode,
      confirmCloseRunning: saved.confirmCloseRunning,
      toolsOpen: saved.toolsOpen,
      toolsWidth: saved.toolsWidth,
      startupSpawns,
    };
  }
  const term = terminals.newTermId();
  const root = leaf(term);
  const tab: Tab = {
    id: uid("tab"),
    title: "Terminal 1",
    root,
    activeLeaf: root.id,
    zoomedLeaf: null,
    project: null,
  };
  return {
    tabs: [tab],
    activeTabId: tab.id,
    lastProject: null as string | null,
    recents: [] as string[],
    fontSize: DEFAULT_FONT_SIZE,
    shell: null as string | null,
    highlight: true,
    completionHighlights: true,
    completionSoundEnabled: true,
    tintWorkspaceWithTabColor: false,
    customAgentUi: agentUiPreferences(),
    agentFollowupMode: "queue" as const,
    codexCapacityReply: codexCapacityReplySettings(),
    autoApproveLockedRequests: false,
    automaticApproval: automaticApprovalSetting(),
    inputMode: "editor" as terminals.InputMode,
    confirmCloseRunning: true,
    toolsOpen: false,
    toolsWidth: DEFAULT_TOOLS_WIDTH,
    startupSpawns,
  };
}

/** Stable empty set so hiding completion marks does not churn PaneTree memos. */
const NO_UNREAD_TERMS: ReadonlySet<string> = new Set();
/** Stable empty map used while focused completion flashes are hidden. */
const NO_COMPLETION_FLASHES: ReadonlyMap<string, CompletionFlash> = new Map();

/**
 * True for a field the user is typing into. xterm's hidden helper textarea is
 * not one of those — it is how the terminal itself receives keys.
 */
function isTextField(target: EventTarget | null): boolean {
  if (target instanceof HTMLInputElement) return true;
  return target instanceof HTMLTextAreaElement && !target.classList.contains("xterm-helper-textarea");
}

export default function App() {
  const initial = useMemo(boot, []);
  const dailyUsage = useDailyUsage();
  const dailyLocked = dailyUsage.locked;
  const dailyLockedRef = useRef(dailyLocked);
  dailyLockedRef.current = dailyLocked;
  // A persisted lockout must not attach terminals or run default-layout
  // commands. Once the lock clears, keep existing panes mounted across future
  // lockouts so work that was already running can settle safely.
  const workbenchStartedRef = useRef(!dailyLocked);
  if (!dailyLocked) workbenchStartedRef.current = true;
  const [lockoutBusy, setLockoutBusy] = useState<BusyEntry[]>([]);
  const backgroundExitRequestedRef = useRef(false);

  const [tabs, setTabs] = useState<Tab[]>(initial.tabs);
  const [activeTabId, setActiveTabId] = useState(initial.activeTabId);
  const [recents, setRecents] = useState<string[]>(initial.recents);
  const [shells, setShells] = useState<ShellInfo[]>([]);
  const [shell, setShell] = useState<string | null>(initial.shell);
  const [fontSize, setFontSize] = useState(initial.fontSize);
  const [highlight, setHighlight] = useState(initial.highlight);
  const [completionHighlights, setCompletionHighlights] = useState(initial.completionHighlights);
  const [completionSoundEnabled, setCompletionSoundEnabled] = useState(
    initial.completionSoundEnabled,
  );
  const [tintWorkspaceWithTabColor, setTintWorkspaceWithTabColor] = useState(
    initial.tintWorkspaceWithTabColor,
  );
  const [customAgentUi, setCustomAgentUi] = useState(initial.customAgentUi);
  const [agentFollowupMode, setAgentFollowupMode] = useState(initial.agentFollowupMode);
  const [codexCapacityReply, setCodexCapacityReply] = useState(initial.codexCapacityReply);
  const [autoApproveLockedRequests, setAutoApproveLockedRequests] = useState(
    initial.autoApproveLockedRequests,
  );
  const [automaticApproval, setAutomaticApproval] = useState(initial.automaticApproval);
  const automaticApprovalRef = useRef(automaticApproval);
  automaticApprovalRef.current = automaticApproval;
  const [inputMode, setInputMode] = useState(initial.inputMode);
  const [confirmCloseRunningPref, setConfirmCloseRunningPref] = useState(() => {
    // Honour the saved preference before any close handler can run.
    setConfirmCloseRunningEnabled(initial.confirmCloseRunning);
    return initial.confirmCloseRunning;
  });
  /** null = not Windows / unknown; settings hides the rows until we know. */
  const [explorerIntegration, setExplorerIntegration] = useState<ShellIntegrationStatus | null>(
    null,
  );
  const [booted, setBooted] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [settingsTabOpen, setSettingsTabOpen] = useState(false);
  const [settingsActive, setSettingsActive] = useState(false);
  /** Where Settings sits among strip items (0..tabs.length). */
  const [settingsTabIndex, setSettingsTabIndex] = useState(0);
  const [changesOpen, setChangesOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(initial.toolsOpen);
  const [toolsMounted, setToolsMounted] = useState(initial.toolsOpen);
  const [sharedPortActive, setSharedPortActive] = useState(false);
  const powerScheduleActive = useSyncExternalStore(
    powerWatch.subscribe,
    () => {
      const phase = powerWatch.getState().phase;
      return phase === "armed" || phase === "countdown";
    },
    () => false,
  );
  /** Keeps the fullscreen switcher on screen while it slides shut. */
  const [zoomRailMounted, setZoomRailMounted] = useState(false);
  const [paneMotion, setPaneMotion] = useState<PaneLayoutMotion | null>(null);
  const paneMotionRef = useRef<PaneLayoutMotion | null>(null);
  const paneMotionFinishRef = useRef<(() => string | null) | null>(null);
  const paneTransitionSequence = useRef(0);
  const paneMotionFrames = useRef<[number, number]>([0, 0]);
  const paneMotionTimer = useRef(0);
  /** Kept here because the dock unmounts while Settings is up: the tool the
      user left open has to be the one waiting when they switch back. */
  const [toolsSection, setToolsSection] = useState<ToolsSectionId>("files");
  const [exitedTermIds, setExitedTermIds] = useState<Set<string>>(() => new Set());
  const [unreadTermIds, setUnreadTermIds] = useState<Set<string>>(() => new Set());
  // Selected panes do not get a desktop unread outline. Once their idle grace
  // period really expires, keep the matching phone alert unread until local
  // activity or a mobile read receipt acknowledges it.
  const [mobileAlertTermIds, setMobileAlertTermIds] = useState<Set<string>>(() => new Set());
  const [completionFlashes, setCompletionFlashes] = useState<Map<string, CompletionFlash>>(
    () => new Map(),
  );
  const [workingAgentTermIds, setWorkingAgentTermIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [highlightedAgentTermId, setHighlightedAgentTermId] = useState<string | null>(null);
  const [openAgentCount, setOpenAgentCount] = useState(0);
  const [scheduledSends, setScheduledSends] = useState<Map<string, ScheduledSend>>(
    () => new Map(initial.tabs.flatMap((tab) => leaves(tab.root).flatMap((node) => {
      const send = workspaceRecovery.get(node.term)?.scheduled;
      const targetExists = initial.tabs.some((owner) => leaves(owner.root).some((pane) => pane.term === send?.targetTermId));
      return send && targetExists ? [[node.term, send] as const] : [];
    }))),
  );
  const [timedSends, setTimedSends] = useState<Map<string, TimedSend[]>>(
    () => new Map(initial.tabs.flatMap((tab) => leaves(tab.root).flatMap((node) => {
      const pane = workspaceRecovery.get(node.term);
      const messages = pane?.timedMessages?.length ? pane.timedMessages : pane?.timed ? [{ ...pane.timed, id: crypto.randomUUID() }] : [];
      return messages.length ? [[node.term, messages] as const] : [];
    }))),
  );
  const unreadTermIdsRef = useRef(unreadTermIds);
  unreadTermIdsRef.current = unreadTermIds;
  const mobileAlertTermIdsRef = useRef(mobileAlertTermIds);
  mobileAlertTermIdsRef.current = mobileAlertTermIds;
  const readCompletionSeqsRef = useRef(new Map<string, number>());
  const completionFlashesRef = useRef(completionFlashes);
  completionFlashesRef.current = completionFlashes;
  const [toolsWidth, setToolsWidth] = useState(
    Math.min(TOOLS_MAX_WIDTH, Math.max(TOOLS_MIN_WIDTH, initial.toolsWidth)),
  );
  /**
   * Popup file editor path. Held here (not inside the tools panel) so Ctrl+Tab,
   * hiding the explorer, or opening settings cannot unmount a dirty buffer.
   */
  const [openFile, setOpenFile] = useState<OpenFileState | null>(null);
  const updater = useUpdater({ beforeInstall: confirmUpdateWithRunningProcesses });

  // Handlers read state through refs so keyboard shortcuts and pointer drags
  // never act on a stale snapshot.
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const activeTabIdRef = useRef(activeTabId);
  activeTabIdRef.current = activeTabId;
  const settingsActiveRef = useRef(settingsActive);
  settingsActiveRef.current = settingsActive;
  const settingsTabOpenRef = useRef(settingsTabOpen);
  settingsTabOpenRef.current = settingsTabOpen;
  const settingsTabIndexRef = useRef(settingsTabIndex);
  settingsTabIndexRef.current = settingsTabIndex;
  const shellRef = useRef(shell);
  shellRef.current = shell;
  const completionSoundEnabledRef = useRef(completionSoundEnabled);
  completionSoundEnabledRef.current = completionSoundEnabled;
  const completionHighlightsRef = useRef(completionHighlights);
  completionHighlightsRef.current = completionHighlights;
  const completionFlashSeq = useRef(0);
  const completionFlashTimers = useRef(new Map<string, number>());
  const pendingMobileCompletions = useRef(new Map<string, {
    termId: string;
    selected: boolean;
  }>());
  const lastDesktopInteractionAt = useRef<number | null>(null);
  const scheduledSendsRef = useRef(scheduledSends);
  scheduledSendsRef.current = scheduledSends;
  const timedSendsRef = useRef(timedSends);
  timedSendsRef.current = timedSends;
  /** Dirty flag for the lifted file editor (file switches confirm through this). */
  const editorDirtyRef = useRef(false);
  const processState = useRef(new Map<string, ProcessState>());
  const mobileWorkspaceSnapshotRef = useRef("");
  const mobileHasPairedRef = useRef(false);
  const mobileAllGzipRef = useRef(false);
  const mobileFocusedTerminalsRef = useRef(new Map<string, string>());
  const mobileSentHistoryRef = useRef(new Map<string, string>());
  const pendingMobileInputsRef = useRef(
    new Map<string, Array<{
      text: string;
      images: import("./lib/ipc").MobileRemoteCommand["images"];
    }>>(),
  );
  const mobileHistoryRef = useRef(new Map<string, { rows: import("./lib/ipc").AgentSessionSummary[]; error: string | null; requestId: string }>());
  /** Last folder opened in any tab — only ever used to seed the folder picker. */
  const lastProject = useRef<string | null>(initial.lastProject);

  /** Spawn parameters for terminals that have not been created yet. */
  const spawnOpts = useRef(new Map<string, SpawnOpts>(initial.startupSpawns));

  const activeTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0];
  const activeChecklistScope = activeTab?.id ?? null;
  const readActiveChecklistItems = useCallback(
    () => (activeChecklistScope ? checklist.openCount(activeChecklistScope) : 0),
    [activeChecklistScope],
  );
  const openChecklistItems = useSyncExternalStore(
    checklist.subscribe,
    readActiveChecklistItems,
    readActiveChecklistItems,
  );
  const project = activeTab?.project ?? null;
  const toolStats = useMemo(
    () => ({
      tabs: tabs.length,
      panes: tabs.reduce((count, tab) => count + leaves(tab.root).length, 0),
      projects: new Set(
        tabs.map((tab) => tab.project?.path).filter((path): path is string => Boolean(path)),
      ).size,
    }),
    [tabs],
  );
  const searchProjects = useMemo<ProjectSearchTarget[]>(() => {
    const unique = new Map<string, ProjectSearchTarget>();
    for (const tab of tabs) {
      if (tab.project && !unique.has(tab.project.path)) {
        unique.set(tab.project.path, { path: tab.project.path, name: tab.project.name });
      }
    }
    return [...unique.values()];
  }, [tabs]);
  const portOwnerNames = useMemo(() => {
    const names = new Map<string, string>();
    if (!activeTab) return names;
    const panes = leaves(activeTab.root);
    panes.forEach((node, index) => {
      names.set(
        node.term,
        panes.length > 1 ? `${activeTab.title}, pane ${index + 1}` : activeTab.title,
      );
    });
    return names;
  }, [activeTab]);
  const changes = useGitChanges(project);

  const currentTab = useCallback(
    () => tabsRef.current.find((t) => t.id === activeTabIdRef.current) ?? tabsRef.current[0] ?? null,
    [],
  );

  const syncTaskbarCompletionBadge = useCallback(() => {
    if (document.hasFocus() || !completionHighlightsRef.current) {
      setCompletionTaskbarBadge(false);
      return;
    }
    if (unreadTermIdsRef.current.size > 0 || completionFlashesRef.current.size > 0) {
      // Do not clear this just because a transient pane flash expires. Once the
      // user leaves with a completion visible, the taskbar marker stays until
      // the window is focused again.
      setCompletionTaskbarBadge(true);
    }
  }, []);

  /** Most-recent pane focus per tab, used when the active pane is closed. */
  const paneMruRef = useRef(new Map<string, string[]>());

  const rememberPaneFocus = useCallback(
    (tabId: string, nextActive: string, root: Tab["root"], previousActive?: string) => {
      const prev = paneMruRef.current.get(tabId) ?? [];
      paneMruRef.current.set(tabId, touchPaneMru(prev, nextActive, root, previousActive));
    },
    [],
  );

  const updateTab = useCallback(
    (tabId: string, fn: (tab: Tab) => Tab) => {
      setTabs((prev) =>
        prev.map((t) => {
          if (t.id !== tabId) return t;
          const next = fn(t);
          if (next.activeLeaf !== t.activeLeaf) {
            rememberPaneFocus(tabId, next.activeLeaf, next.root, t.activeLeaf);
          } else if (next.root !== t.root) {
            // Drop closed leaves from the history without changing focus order.
            rememberPaneFocus(tabId, next.activeLeaf, next.root);
          }
          return next;
        }),
      );
    },
    [rememberPaneFocus],
  );

  const setMobileAlertUnread = useCallback((termId: string, unread: boolean) => {
    setMobileAlertTermIds((previous) => {
      if (previous.has(termId) === unread) return previous;
      const next = new Set(previous);
      if (unread) next.add(termId);
      else next.delete(termId);
      mobileAlertTermIdsRef.current = next;
      return next;
    });
  }, []);

  const cancelPendingMobileCompletionsForTerm = useCallback((termId: string) => {
    let hadPending = false;
    for (const [key, completion] of pendingMobileCompletions.current) {
      if (completion.termId !== termId) continue;
      pendingMobileCompletions.current.delete(key);
      hadPending = true;
    }
    if (hadPending) {
      void mobileCancelTerminalCompletions(termId).catch((error) => {
        console.error("cancel mobile completion notification", error);
      });
    }
  }, []);

  const cancelPendingSelectedMobileCompletions = useCallback(() => {
    let hadPending = false;
    for (const [key, completion] of pendingMobileCompletions.current) {
      if (!completion.selected) continue;
      const seq = terminals.getMeta(completion.termId)?.completionSeq;
      if (seq !== undefined) readCompletionSeqsRef.current.set(completion.termId, seq);
      pendingMobileCompletions.current.delete(key);
      hadPending = true;
    }
    if (hadPending) {
      void mobileCancelSelectedCompletions().catch((error) => {
        console.error("cancel selected mobile completion notification", error);
      });
      window.dispatchEvent(new Event("duckweed:mobile-read"));
    }
  }, []);

  const acknowledgeTerm = useCallback((termId: string) => {
    const completionSeq = terminals.getMeta(termId)?.completionSeq;
    if (completionSeq !== undefined) readCompletionSeqsRef.current.set(termId, completionSeq);
    cancelPendingMobileCompletionsForTerm(termId);
    setMobileAlertUnread(termId, false);
    setUnreadTermIds((prev) => {
      const next = acknowledgeCompletion(prev, termId);
      if (next === prev) return prev;
      unreadTermIdsRef.current = next;
      return next;
    });
    window.dispatchEvent(new Event("duckweed:mobile-read"));
  }, [cancelPendingMobileCompletionsForTerm, setMobileAlertUnread]);

  const acknowledgeTermFromMobile = useCallback((termId: string, completionSeq: number | null) => {
    const meta = terminals.getMeta(termId);
    // A delayed receipt for an older notification must not clear a newer
    // completion that arrived before the desktop drained the relay queue.
    if (!shouldAcknowledgeMobileCompletion(meta?.completionSeq ?? null, completionSeq)) return;
    const unread = unreadTermIdsRef.current;
    if (!unread.has(termId) && !mobileAlertTermIdsRef.current.has(termId)) return;
    const clearsLastBackgroundBadge = unread.size === 1 && completionFlashesRef.current.size === 0;
    acknowledgeTerm(termId);
    if (clearsLastBackgroundBadge) setCompletionTaskbarBadge(false);
  }, [acknowledgeTerm]);

  const flashCompletion = useCallback((termId: string, kind: CompletionFlash["kind"]) => {
    const previousTimer = completionFlashTimers.current.get(termId);
    if (previousTimer !== undefined) window.clearTimeout(previousTimer);

    const flash = { key: ++completionFlashSeq.current, kind };
    setCompletionFlashes((previous) => {
      const next = new Map(previous);
      next.set(termId, flash);
      return next;
    });

    completionFlashTimers.current.set(
      termId,
      window.setTimeout(() => {
        completionFlashTimers.current.delete(termId);
        setCompletionFlashes((previous) => {
          if (!previous.has(termId)) return previous;
          const next = new Map(previous);
          next.delete(termId);
          return next;
        });
      }, 1500),
    );
  }, []);

  /** Active leaf of the active tab. */
  const isSelectedTerm = useCallback((termId: string): boolean => {
    const tab = tabsRef.current.find((candidate) =>
      leaves(candidate.root).some((node) => node.term === termId),
    );
    if (!tab || tab.id !== activeTabIdRef.current) return false;
    return findLeaf(tab.root, tab.activeLeaf)?.term === termId;
  }, []);

  useEffect(() => {
    return observeDesktopActivity(window, () => document.hasFocus(), () => {
      lastDesktopInteractionAt.current = Date.now();
      cancelPendingSelectedMobileCompletions();
      for (const termId of mobileAlertTermIdsRef.current) {
        const seq = terminals.getMeta(termId)?.completionSeq;
        if (seq !== undefined) readCompletionSeqsRef.current.set(termId, seq);
      }
      setMobileAlertTermIds((previous) => {
        if (previous.size === 0) return previous;
        const next = new Set<string>();
        mobileAlertTermIdsRef.current = next;
        return next;
      });
    });
  }, [cancelPendingSelectedMobileCompletions]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listen<MobileScheduledCompletionDelivery>(
      "mobile:completion-delivered",
      ({ payload }) => {
        const wasPending = pendingMobileCompletions.current.delete(payload.key);
        if (payload.result.failed > 0) {
          console.error("mobile completion notification", payload.result.errors.join("; "));
        }
        if (
          !wasPending ||
          !payload.selected ||
          payload.result.sent === 0 ||
          !terminals.getMeta(payload.terminalId) ||
          (lastDesktopInteractionAt.current !== null &&
            lastDesktopInteractionAt.current >= payload.completedAt)
        ) return;
        setMobileAlertUnread(payload.terminalId, true);
      },
    ).then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [setMobileAlertUnread]);

  /** Selected pane while the user is actually looking at the window (flash vs unread). */
  const isFocusedTerm = useCallback(
    (termId: string): boolean => {
      if (!document.hasFocus() || settingsActiveRef.current) return false;
      return isSelectedTerm(termId);
    },
    [isSelectedTerm],
  );

  // Window focus dismisses the taskbar badge immediately.
  useEffect(() => {
    window.addEventListener("focus", syncTaskbarCompletionBadge);
    window.addEventListener("blur", syncTaskbarCompletionBadge);
    return () => {
      window.removeEventListener("focus", syncTaskbarCompletionBadge);
      window.removeEventListener("blur", syncTaskbarCompletionBadge);
      setCompletionTaskbarBadge(false);
    };
  }, [syncTaskbarCompletionBadge]);

  const reviewSelectedCompletion = useCallback(() => {
    if (settingsActiveRef.current) return;
    const tab = currentTab();
    const term = tab ? (findLeaf(tab.root, tab.activeLeaf)?.term ?? null) : null;
    if (!shouldFlashCompletionReview(unreadTermIdsRef.current, term, true)) return;
    if (completionHighlightsRef.current && term) flashCompletion(term, "review");
    if (term) acknowledgeTerm(term);
  }, [acknowledgeTerm, currentTab, flashCompletion]);

  useEffect(() => {
    let reviewTimer: number | null = null;

    const cancelPendingReview = () => {
      if (reviewTimer === null) return;
      window.clearTimeout(reviewTimer);
      reviewTimer = null;
    };
    const onFocus = () => {
      cancelPendingReview();
      // A taskbar or keyboard restore has no pointer event in the document.
      // Defer one tick so a click directly into the window can cancel this and
      // let the pane under the pointer be the only completion that is reviewed.
      reviewTimer = window.setTimeout(() => {
        reviewTimer = null;
        reviewSelectedCompletion();
      }, 0);
    };

    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", cancelPendingReview);
    window.addEventListener("pointerdown", cancelPendingReview, true);
    return () => {
      cancelPendingReview();
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", cancelPendingReview);
      window.removeEventListener("pointerdown", cancelPendingReview, true);
    };
  }, [reviewSelectedCompletion]);

  useEffect(() => {
    syncTaskbarCompletionBadge();
  }, [
    completionFlashes,
    completionHighlights,
    syncTaskbarCompletionBadge,
    unreadTermIds,
  ]);

  /** cwd a new pane should start in: follow the focused shell, then the tab's project. */
  const inheritCwd = useCallback((): string | null => {
    const tab = currentTab();
    if (!tab) return null;
    const active = findLeaf(tab.root, tab.activeLeaf);
    const meta = active ? terminals.getMeta(active.term) : null;
    if (meta?.cwd) return meta.cwd;
    return tab.project?.path ?? null;
  }, [currentTab]);

  const createTerm = useCallback(
    (opts?: Partial<SpawnOpts> & { termId?: string | null }) => {
      const requested = opts?.termId?.trim() ?? "";
      const validRequested = /^[A-Za-z0-9_-]{4,64}$/.test(requested)
        && !terminals.getMeta(requested)
        && !spawnOpts.current.has(requested)
        && !tabsRef.current.some((tab) => leaves(tab.root).some((node) => node.term === requested));
      const term = validRequested ? requested : terminals.newTermId();
      spawnOpts.current.set(term, {
        cwd: opts?.cwd !== undefined ? opts.cwd : inheritCwd(),
        shell: opts?.shell !== undefined ? opts.shell : shellRef.current,
        command: opts?.command !== undefined ? opts.command?.trim() || null : null,
      });
      return term;
    },
    [inheritCwd],
  );

  const spawnFor = useCallback((term: string): SpawnOpts => {
    const recorded = spawnOpts.current.get(term);
    if (recorded) return recorded;
    // A pane restored from disk records nothing, so its folder is the one
    // belonging to the tab it was restored into — not whichever tab is active.
    const owner = tabsRef.current.find((t) => leaves(t.root).some((n) => n.term === term));
    return { cwd: owner?.project?.path ?? null, shell: shellRef.current, command: null };
  }, []);

  const releaseTerm = useCallback((term: string) => {
    terminals.dispose(term);
    workspaceRecovery.remove(term);
    if (timedSendsRef.current.has(term)) {
      const nextTimedSends = new Map(timedSendsRef.current);
      nextTimedSends.delete(term);
      timedSendsRef.current = nextTimedSends;
      setTimedSends(nextTimedSends);
    }
    spawnOpts.current.delete(term);
    pendingMobileInputsRef.current.delete(term);
    processState.current.delete(term);
    setExitedTermIds((previous) => acknowledgeCompletion(previous, term));
    const previousSchedules = scheduledSendsRef.current;
    const nextSchedules = new Map(previousSchedules);
    for (const [sourceTermId, scheduled] of previousSchedules) {
      if (sourceTermId !== term && scheduled.targetTermId !== term) continue;
      nextSchedules.delete(sourceTermId);
    }
    if (nextSchedules.size !== previousSchedules.size) {
      scheduledSendsRef.current = nextSchedules;
      setScheduledSends(nextSchedules);
    }
    const flashTimer = completionFlashTimers.current.get(term);
    if (flashTimer !== undefined) {
      window.clearTimeout(flashTimer);
      completionFlashTimers.current.delete(term);
    }
    setCompletionFlashes((previous) => {
      if (!previous.has(term)) return previous;
      const next = new Map(previous);
      next.delete(term);
      return next;
    });
    acknowledgeTerm(term);
    clearGreetings(term);
  }, [acknowledgeTerm]);

  const termIds = useMemo(
    () => tabs.flatMap((tab) => leaves(tab.root).map((node) => node.term)),
    [tabs],
  );
  const termIdsKey = termIds.join("\0");

  const scheduleSend = useCallback((termId: string, target: AgentTarget) => {
    if (termId === target.termId) return;
    const targetLabel = `${target.label} · ${target.detail}`;
    const current = scheduledSendsRef.current.get(termId);
    if (current?.targetTermId === target.termId && current.targetLabel === targetLabel) return;
    const next = new Map(scheduledSendsRef.current);
    next.set(termId, { targetTermId: target.termId, targetLabel });
    workspaceRecovery.update(termId, { scheduled: next.get(termId) });
    scheduledSendsRef.current = next;
    setScheduledSends(next);
  }, []);

  const cancelSchedule = useCallback((termId: string) => {
    if (!scheduledSendsRef.current.has(termId)) return;
    const next = new Map(scheduledSendsRef.current);
    next.delete(termId);
    workspaceRecovery.update(termId, { scheduled: null });
    scheduledSendsRef.current = next;
    setScheduledSends(next);
  }, []);

  const scheduleTimedSend = useCallback((termId: string, send: TimedSend, original?: TimedSend): boolean => {
    if (!Number.isFinite(send.at) || send.at <= Date.now()) return false;
    const pending = [...(timedSendsRef.current.get(termId) ?? [])];
    const index = original ? pending.indexOf(original) : pending.length;
    if (index < 0) return false;

    const images = original?.images ?? send.images;
    const hasCustomMessage = Boolean(send.text?.trim()) || Boolean(images?.length);
    pending[index] = {
      ...original,
      ...send,
      id: original?.id ?? crypto.randomUUID(),
      text: hasCustomMessage ? (send.text ?? "") : undefined,
      images: hasCustomMessage ? images : undefined,
    };
    pending.sort((a, b) => a.at - b.at);

    const next = new Map(timedSendsRef.current);
    next.set(termId, pending);
    workspaceRecovery.update(termId, { timed: null, timedMessages: pending });
    timedSendsRef.current = next;
    setTimedSends(next);
    return true;
  }, []);

  const cancelTimedSend = useCallback((termId: string, messageId?: string) => {
    if (!timedSendsRef.current.has(termId)) return;
    const next = new Map(timedSendsRef.current);
    const pending = messageId ? next.get(termId)!.filter(send => send.id !== messageId) : [];
    if (pending.length) next.set(termId, pending);
    else next.delete(termId);
    workspaceRecovery.update(termId, { timed: null, timedMessages: pending });
    timedSendsRef.current = next;
    setTimedSends(next);
  }, []);

  const sendDraftNow = useCallback(
    (
      termId: string,
      text: string,
      images: AgentImageAttachment[],
      delivery: SubmitDelivery = "default",
      preserveDraft = false,
    ): boolean => {
      const agent = agentSessions.get(termId);
      if (agent) {
        if (agent.status === "exited" || agent.status === "error") return false;
        if (!agentSessions.submit(termId, text, images, delivery, { preserveDraft })) return false;
        agentSessions.flushRecovery();
        if (!preserveDraft) bus.emit("term:clear-draft", { termId });
        return true;
      }

      const meta = terminals.getMeta(termId);
      if (!meta || meta.exited || images.length > 0 || !text.trim()) return false;
      if (!preserveDraft) terminals.setDraft(termId, "");
      if (meta.agent) {
        terminals.submitTerminalInput(termId, text);
      } else if (meta.busy) {
        terminals.writeRaw(termId, `${text}\r`);
      } else {
        const draft = preserveDraft ? terminals.getDraft(termId) : "";
        terminals.submitCommand(termId, text);
        if (preserveDraft) terminals.setDraft(termId, draft);
      }
      if (!preserveDraft) bus.emit("term:clear-draft", { termId });
      return true;
    },
    [],
  );

  useEffect(() => {
    if (timedSends.size === 0) return;
    let timer = 0;
    const checkDue = () => {
      const previous = timedSendsRef.current;
      const next = deliverDueMessageQueues(previous, Date.now(), (termId, send) => {
        if (dailyLockedRef.current || !terminals.readyForScheduledSend(termId)) return false;
        const agent = agentSessions.get(termId);
        const text = send.text ?? (agent ? agentSessions.getDraft(termId) : terminals.getDraft(termId));
        const images = send.text !== undefined ? send.images ?? [] : agent ? agentSessions.getDraftImages(termId) : [];
        return hasSendablePayload(text, images) && sendDraftNow(termId, text, images, "default", send.text !== undefined);
      });
      if ([...previous].some(([id, messages]) => next.get(id) !== messages)) {
        for (const termId of previous.keys()) {
          workspaceRecovery.update(termId, { timed: null, timedMessages: next.get(termId) ?? [] });
        }
        timedSendsRef.current = next;
        setTimedSends(next);
      }
      const nextAt = Math.min(...[...timedSendsRef.current.values()].flatMap((messages) => messages.map(send => send.at)));
      window.clearTimeout(timer);
      if (Number.isFinite(nextAt)) {
        timer = window.setTimeout(checkDue, Math.max(250, Math.min(nextAt - Date.now(), 30_000)));
      }
    };
    checkDue();
    window.addEventListener("focus", checkDue);
    document.addEventListener("visibilitychange", checkDue);
    const offSyncTick = TAURI_RUNTIME ? listen("mobile:sync-tick", checkDue) : null;
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", checkDue);
      document.removeEventListener("visibilitychange", checkDue);
      void offSyncTick?.then(off => off());
    };
  }, [timedSends, sendDraftNow]);

  const completeScheduledSendsForTarget = useCallback(
    (targetTermId: string) => {
      const targetAgent = agentSessions.get(targetTermId);
      const targetStillWorking = targetAgent
        ? agentHasUnfinishedWork(targetAgent.status, targetAgent.items)
        : terminals.hasPendingAgentTurn(targetTermId);
      if (targetStillWorking) return;

      const waiting = [...scheduledSendsRef.current].filter(
        ([, scheduled]) => scheduled.targetTermId === targetTermId,
      );
      for (const [sourceTermId, scheduled] of waiting) {
        if (!scheduled.triggered) {
          const next = new Map(scheduledSendsRef.current);
          next.set(sourceTermId, { ...scheduled, triggered: true });
          workspaceRecovery.update(sourceTermId, { scheduled: next.get(sourceTermId) });
          scheduledSendsRef.current = next;
          setScheduledSends(next);
        }
        if (!terminals.readyForScheduledSend(sourceTermId)) continue;
        const sourceAgent = agentSessions.get(sourceTermId);
        const text = sourceAgent
          ? agentSessions.getDraft(sourceTermId)
          : terminals.getDraft(sourceTermId);
        const images = sourceAgent ? agentSessions.getDraftImages(sourceTermId) : [];
        if (!hasSendablePayload(text, images) || !sendDraftNow(sourceTermId, text, images)) continue;
        const next = new Map(scheduledSendsRef.current);
        next.delete(sourceTermId);
        workspaceRecovery.update(sourceTermId, { scheduled: null });
        scheduledSendsRef.current = next;
        setScheduledSends(next);
      }
    },
    [sendDraftNow],
  );

  useEffect(() => {
    if (![...scheduledSends.values()].some((send) => send.triggered)) return;
    const retry = () => {
      if (dailyLockedRef.current) return;
      for (const send of scheduledSendsRef.current.values()) {
        if (send.triggered) completeScheduledSendsForTarget(send.targetTermId);
      }
    };
    const timer = window.setInterval(retry, 500);
    retry();
    return () => window.clearInterval(timer);
  }, [scheduledSends, completeScheduledSendsForTarget]);

  const beforeScheduledSubmit = useCallback(
    (
      termId: string,
      text: string,
      images: AgentImageAttachment[],
      delivery: SubmitDelivery,
    ): boolean => {
      const scheduled = scheduledSendsRef.current.get(termId);
      if (!scheduled || !hasSendablePayload(text, images)) return false;

      void confirmCloseRunning({
        title: "Send scheduled message now?",
        message: `This terminal is scheduled to send when ${scheduled.targetLabel} finishes. Send the message now instead?`,
        confirmLabel: "Send now",
      }).then((ok) => {
        if (!ok) return;
        const current = scheduledSendsRef.current.get(termId);
        if (
          !current ||
          current.targetTermId !== scheduled.targetTermId ||
          current.targetLabel !== scheduled.targetLabel
        ) {
          return;
        }
        cancelSchedule(termId);
        sendDraftNow(termId, text, images, delivery);
      });
      return true;
    },
    [cancelSchedule, sendDraftNow],
  );

  useEffect(() => {
    if (TAURI_RUNTIME) return startMobilePromptSync();
  }, []);

  // Keep a compact remote workspace on paired phones. Structured agents send
  // conversation rows; ordinary shells and raw agent TUIs send a bounded tail
  // of their painted terminal grid.
  useEffect(() => {
    if (!TAURI_RUNTIME) return;
    let timer = 0;
    let stopped = false;
    let publishing = false;
    let publishQueued = false;
    let urgentPublishQueued = false;
    let publishDelay = 140;
    const usageDays = loadUsageSettings().days;
    let usageLimits = mobileUsageLimits(cachedUsage(usageDays)?.quotas ?? []);
    let hasPairedDevice = mobileHasPairedRef.current;

    const flushPendingMobileInputs = (termId: string) => {
      const queued = pendingMobileInputsRef.current.get(termId);
      if (!queued || queued.length === 0) return;
      const meta = terminals.getMeta(termId);
      if (!meta || meta.exited) return;
      const session = agentSessions.get(termId);
      pendingMobileInputsRef.current.delete(termId);
      for (const entry of queued) {
        if (session) {
          agentSessions.submit(termId, entry.text, entry.images);
        } else if (entry.text) {
          terminals.submitTerminalInput(termId, entry.text);
        }
      }
    };

    for (const termId of termIds) flushPendingMobileInputs(termId);

    const publish = (urgent = false) => {
      // An unpaired desktop has no recipient for this expensive projection.
      if (stopped || !hasPairedDevice) return;
      if (timer) window.clearTimeout(timer);
      timer = 0;
      if (publishing) {
        publishQueued = true;
        urgentPublishQueued ||= urgent;
        return;
      }
      const focusedTerms = new Set(mobileFocusedTerminalsRef.current.values());
      const allGzip = mobileAllGzipRef.current;
      const snapshotBudget = allGzip ? 640_000 : MOBILE_WORKSPACE_SNAPSHOT_BUDGET_BYTES;
      let remainingConversationBytes = MOBILE_WORKSPACE_CONVERSATION_BUDGET_BYTES;
      const focusedExperienceByTerm = new Map<string, {
        session: NonNullable<ReturnType<typeof agentSessions.get>>;
        experience: ReturnType<typeof mobileAgentExperience>;
      }>();

      const snapshot = {
        usageLimits,
        projects: tabsRef.current.map((tab) => ({
          id: tab.id,
          name: tab.title,
          path: tab.project?.path ?? "",
          branch: tab.project?.branch ?? null,
          color: tabColorHex(tab.color) ?? tabColorHex(tab.group?.color),
          terminals: leaves(tab.root).flatMap((node) => {
            const meta = terminals.getMeta(node.term);
            if (!meta) return [];
            const session = agentSessions.get(node.term);
            const isFocused = focusedTerms.has(node.term);
            const status = mobileTerminalStatus({
              exited: meta.exited,
              agent: meta.agent,
              busy: meta.busy,
              pendingAgentTurn: terminals.hasPendingAgentTurn(node.term),
              structuredStatus:
                session?.status === "idle" && hasActiveSubagents(session.items)
                  ? "working"
                  : (session?.status ?? null),
            });
            const rawAgent = meta.agent
              ? meta.agent.charAt(0).toUpperCase() + meta.agent.slice(1)
              : null;
            const conversationSource: Array<{
              id: string;
              sentAt: number;
              role: "user" | "assistant";
              rawText: string;
              streaming?: boolean;
            }> = [];
            for (const item of session?.items ?? []) {
              if (item.kind === "user") {
                conversationSource.push({
                  id: item.id,
                  sentAt: item.at,
                  role: "user",
                  rawText: item.text,
                });
              } else if (item.kind === "assistant") {
                conversationSource.push({
                  id: item.id,
                  sentAt: item.at,
                  role: "assistant",
                  rawText: item.text,
                  streaming: item.streaming,
                });
              }
            }
            // Unfocused structured panes only need a compact preview + latest
            // assistant completion for unread/list cards; full history lives in `experience`.
            const maxConversationText = isFocused || !session ? 4_000 : 600;
            const recentConversation = isFocused || !session
              ? conversationSource.slice(-6)
              : conversationSource.slice(-2);
            const conversation = recentConversation.map((item) => {
              const rawText = item.rawText.trim();
              const text = truncateUtf8(
                rawText,
                Math.min(maxConversationText, remainingConversationBytes),
              );
              remainingConversationBytes = Math.max(
                0,
                remainingConversationBytes - utf8ByteLength(text),
              );
              return {
                id: item.id,
                sentAt: item.sentAt,
                role: item.role,
                text,
                streaming: item.streaming || undefined,
              };
            }).filter((item) => item.text.length > 0);
            const experienceBudget = isFocused
              ? (allGzip ? 320_000 : 125_000)
              : 6_000;
            const experience = session
              ? mobileAgentExperience(session, isFocused, experienceBudget)
              : undefined;
            if (session && experience && isFocused) {
              focusedExperienceByTerm.set(node.term, { session, experience });
            }
            return [{
              id: node.term,
              title: meta.title || session?.label || meta.shellLabel || "Terminal",
              shell: meta.shellLabel || "Terminal",
              agent: session?.label ?? rawAgent,
              model: session?.model ?? null,
              status,
              mode: session ? "conversation" as const : "terminal" as const,
              terminalColumns: meta.cols,
              terminalRows: meta.rows,
              terminalOutput: !session
                ? truncateUtf8Tail(terminals.dumpBufferPlainForMobile(node.term), isFocused ? 16_000 : 4_000)
                : undefined,
              unreadOnDesktop:
                unreadTermIdsRef.current.has(node.term) ||
                mobileAlertTermIdsRef.current.has(node.term),
              completionSeq: meta.completionSeq,
              readCompletionSeq: readCompletionSeqsRef.current.get(node.term) ?? null,
              experience,
              history: mobileHistoryRef.current.get(node.term)?.rows,
              historyError: mobileHistoryRef.current.get(node.term)?.error,
              historyRequestId: mobileHistoryRef.current.get(node.term)?.requestId,
              scheduled: timedSendsRef.current.has(node.term) ? { at: timedSendsRef.current.get(node.term)![0].at }
                : scheduledSendsRef.current.has(node.term) ? { targetLabel: scheduledSendsRef.current.get(node.term)!.targetLabel } : null,
              // Only serialize full slash-command/model catalogs for the focused tab.
              commands: isFocused
                ? mobileSlashCommands(session ? { ...session, model: session.nextModel ?? session.model, effort: session.nextEffort ?? session.effort } : null)
                : [],
              activity: isFocused || !experience ? mobileAgentActivity(session?.items ?? [], isFocused ? 12 : 20) : [],
              conversation,
              permission: session?.permission
                ? {
                    id: session.permission.id,
                    kind: session.permission.kind ?? "approval",
                    title: session.permission.title.slice(0, 240),
                    detail: session.permission.detail?.slice(0, 4_000) ?? null,
                    command: session.permission.command?.slice(0, 8_000) ?? null,
                    options: session.permission.options.map((option) => ({
                      id: option.id,
                      label: option.label.slice(0, 120),
                      kind: option.kind,
                    })),
                    questions: (session.permission.questions ?? []).slice(0, 3).map((question) => ({
                      id: question.id.slice(0, 160),
                      header: question.header.slice(0, 120),
                      question: question.question.slice(0, 1_000),
                      multiSelect: question.multiSelect,
                      options: question.options.slice(0, 12).map((option) => ({
                        id: option.id.slice(0, 160),
                        label: option.label.slice(0, 240),
                        description: option.description.slice(0, 1_000),
                        preview: option.preview?.slice(0, 4_000) ?? null,
                      })),
                    })),
                  }
                : null,
            }];
          }),
        })),
      };
      const boundedSnapshot = fitMobileWorkspaceSnapshot(snapshot, snapshotBudget);
      const serialized = JSON.stringify(boundedSnapshot);
      const sendMissingFocusedHistory = () => {
        for (const [deviceId, focusedTermId] of mobileFocusedTerminalsRef.current) {
          const entry = focusedExperienceByTerm.get(focusedTermId);
          if (!entry) continue;
          const startIndex = entry.experience.startIndex ?? 0;
          if (startIndex <= 0) continue;
          const historyKey = `${deviceId}:${focusedTermId}`;
          const marker = `${entry.experience.conversationEpoch}:${startIndex}`;
          if (mobileSentHistoryRef.current.get(historyKey) === marker) continue;
          const olderItems = mobileExperienceOlderItems(entry.session, startIndex);
          if (olderItems.length === 0) continue;
          mobileSentHistoryRef.current.set(historyKey, marker);
          void mobileSendExperienceHistory({
            deviceId,
            terminalId: focusedTermId,
            sessionId: entry.session.sessionId,
            conversationEpoch: entry.experience.conversationEpoch,
            items: olderItems,
          }).then((result) => {
            if (result.failed > 0 && mobileSentHistoryRef.current.get(historyKey) === marker) {
              mobileSentHistoryRef.current.delete(historyKey);
            }
          }).catch(() => {
            if (mobileSentHistoryRef.current.get(historyKey) === marker) {
              mobileSentHistoryRef.current.delete(historyKey);
            }
          });
        }
      };

      if (serialized === mobileWorkspaceSnapshotRef.current) {
        sendMissingFocusedHistory();
        return;
      }
      mobileWorkspaceSnapshotRef.current = serialized;
      publishing = true;
      void mobileSendWorkspace(boundedSnapshot).then((result) => {
        if (result.failed > 0) throw new Error(result.errors.join("; "));
        sendMissingFocusedHistory();
      }).catch((error) => {
        if (mobileWorkspaceSnapshotRef.current === serialized) {
          mobileWorkspaceSnapshotRef.current = "";
        }
        if (!stopped) {
          console.error("mobile workspace sync", error);
          publishQueued = true;
          publishDelay = 5_000;
        } else {
          // A failed request can outlive the React effect that started it. Ask
          // the current effect to retry instead of leaving its dedupe marker
          // permanently suppressing this snapshot.
          window.dispatchEvent(new Event("duckweed:mobile-sync-retry"));
        }
      }).finally(() => {
        publishing = false;
        if (!stopped && publishQueued) {
          const delay = publishDelay;
          const queuedUrgently = urgentPublishQueued;
          publishQueued = false;
          urgentPublishQueued = false;
          publishDelay = 140;
          if (queuedUrgently) {
            queueMicrotask(() => publish(true));
          } else {
            schedule(delay);
          }
        }
      });
    };

    const schedule = (delay = 140) => {
      if (stopped || !hasPairedDevice) return;
      if (publishing) {
        publishQueued = true;
        publishDelay = Math.max(publishDelay, delay);
        return;
      }
      if (timer) return;
      timer = window.setTimeout(publish, delay);
    };
    const refreshUsageLimits = (maxAgeMs = 60_000) => {
      void prefetchUsage(usageDays, maxAgeMs).then((snapshot) => {
        if (stopped) return;
        usageLimits = mobileUsageLimits(snapshot.quotas);
        schedule();
      }).catch((error) => {
        if (!stopped) console.error("mobile usage limits sync", error);
      });
    };
    const offAgents = agentSessions.subscribeAll(() => {
      for (const termId of pendingMobileInputsRef.current.keys()) {
        flushPendingMobileInputs(termId);
      }
      schedule(120);
    });
    const offTerminals = termIds.map((termId) => terminals.subscribeSession(termId, () => {
      flushPendingMobileInputs(termId);
      schedule(140);
    }));
    const offTerminalOutput = termIds.map((termId) =>
      terminals.subscribeOutput(termId, () => {
        // PTYs can repaint dozens of times per second. Coalesce slightly tighter
        // when the phone is actively viewing this terminal.
        const focused = [...mobileFocusedTerminalsRef.current.values()].includes(termId);
        schedule(focused ? 250 : 600);
      }),
    );
    const paired = () => {
      mobileWorkspaceSnapshotRef.current = "";
      mobileHasPairedRef.current = true;
      hasPairedDevice = true;
      refreshUsageLimits();
      publish(true);
    };
    const workspaceRefreshed = () => {
      mobileWorkspaceSnapshotRef.current = "";
      mobileHasPairedRef.current = true;
      hasPairedDevice = true;
      publish(true);
    };
    const refreshed = () => {
      mobileWorkspaceSnapshotRef.current = "";
      mobileHasPairedRef.current = true;
      hasPairedDevice = true;
      refreshUsageLimits(0);
      publish(true);
    };
    const retry = () => schedule(1_000);
    const read = () => publish(true);
    window.addEventListener("duckweed:mobile-read", read);
    window.addEventListener("duckweed:mobile-paired", paired);
    window.addEventListener("duckweed:mobile-refresh", refreshed);
    window.addEventListener("duckweed:mobile-workspace-refresh", workspaceRefreshed);
    window.addEventListener("duckweed:mobile-sync-retry", retry);
    // Turn completion is a data synchronization boundary. Send the settled
    // state directly from the protocol event, even when browser timers and
    // animation frames are paused by a minimized desktop window.
    const offTurnEnds = agentSessions.subscribeTurnEnd(() => publish(true));
    const syncTick = listen("mobile:sync-tick", () => {
      if (stopped) return;
      // Native ticks are emitted only for a currently paired workspace, which
      // also catches phones paired from another desktop window or process.
      if (!hasPairedDevice) paired();
      if (timer || publishQueued) publish(true);
    });
    const deviceChanges = listen<boolean>("mobile:devices-changed", ({ payload }) => {
      if (stopped) return;
      if (payload) {
        if (!hasPairedDevice) paired();
      } else {
        mobileHasPairedRef.current = false;
        mobileAllGzipRef.current = false;
        mobileSentHistoryRef.current.clear();
        hasPairedDevice = false;
        if (timer) window.clearTimeout(timer);
        timer = 0;
        publishQueued = false;
        urgentPublishQueued = false;
        mobileWorkspaceSnapshotRef.current = "";
      }
    });
    // Keep phone meters on the same live provider reading as the desktop Usage
    // panel, not the snapshot from when the pairing was first opened.
    const usagePoll = window.setInterval(() => {
      if (hasPairedDevice) refreshUsageLimits(0);
    }, 60_000);
    void mobileStatus().then((status) => {
      if (stopped || status.devices.length === 0) return;
      mobileHasPairedRef.current = true;
      mobileAllGzipRef.current = status.devices.every((device) => Boolean(device.supportsGzip));
      hasPairedDevice = true;
      refreshUsageLimits();
      schedule(50);
    }).catch((error) => {
      if (!stopped) console.error("mobile usage limits status", error);
    });
    if (hasPairedDevice) publish(true);
    return () => {
      stopped = true;
      if (timer) window.clearTimeout(timer);
      window.clearInterval(usagePoll);
      window.removeEventListener("duckweed:mobile-paired", paired);
      window.removeEventListener("duckweed:mobile-refresh", refreshed);
      window.removeEventListener("duckweed:mobile-workspace-refresh", workspaceRefreshed);
      window.removeEventListener("duckweed:mobile-sync-retry", retry);
      window.removeEventListener("duckweed:mobile-read", read);
      offTurnEnds();
      void syncTick.then((off) => off());
      void deviceChanges.then((off) => off());
      offAgents();
      offTerminals.forEach((off) => off());
      offTerminalOutput.forEach((off) => off());
    };
  }, [termIdsKey]);

  useEffect(() => {
    window.dispatchEvent(new Event("duckweed:mobile-read"));
  }, [tabs, unreadTermIds, mobileAlertTermIds, scheduledSends, timedSends]);

  // The relay cannot open an inbound connection through a user's router, so
  // the desktop checks the small encrypted command queue while Duckweed runs.
  useEffect(() => {
    if (!TAURI_RUNTIME) return;
    let stopped = false;
    let polling = false;
    const handling = new Set<string>();
    const applied = new Set<string>();

    const poll = async () => {
      if (stopped || polling) return;
      polling = true;
      try {
        const commands = await mobilePollCommands();
        if (commands.some((command) => command.supportsGzip) && !mobileAllGzipRef.current) {
          void mobileStatus().then((status) => {
            if (!stopped && status.devices.length > 0) {
              mobileAllGzipRef.current = status.devices.every((device) => Boolean(device.supportsGzip));
            }
          }).catch(() => undefined);
        }
        const toAck: Array<{ deviceId: string; commandId: string; key: string }> = [];
        let triggerWorkspaceRefresh = false;
        let triggerFullRefresh = false;
        for (const command of commands) {
          const key = `${command.deviceId}:${command.commandId}`;
          if (handling.has(key)) continue;
          handling.add(key);
          try {
            if (!applied.has(key)) {
              if (command.kind === "refresh") {
                if (command.terminalId) {
                  mobileFocusedTerminalsRef.current.set(command.deviceId, command.terminalId);
                  mobileSentHistoryRef.current.delete(`${command.deviceId}:${command.terminalId}`);
                  triggerWorkspaceRefresh = true;
                } else {
                  mobileFocusedTerminalsRef.current.delete(command.deviceId);
                  triggerFullRefresh = true;
                }
              } else if (command.kind === "agent_control" && command.terminalId) {
                const session = agentSessions.get(command.terminalId);
                if (session) {
                  const action = command.action;
                  if (action === "interrupt") agentSessions.interrupt(command.terminalId);
                  else if (action === "new_chat" && session.status === "idle") await agentSessions.newChat(command.terminalId);
                  else if (action === "model" || action === "effort") {
                    const choices = mobileSlashCommands({ ...session, model: session.nextModel ?? session.model }).find(row => row.name === `/${action}`)?.options ?? [];
                    if (choices.some(choice => choice.value === command.value)) agentSessions.configure(command.terminalId, action, command.value!);
                  } else if (action === "history") {
                    try {
                      const rows = await mobileAgentHistory.list(session.agent, session.cwd);
                      mobileHistoryRef.current.set(command.terminalId, { rows: rows.slice(0, 60).map(row => ({ ...row, title: truncateUtf8(row.title, 240), path: "" })), error: null, requestId: command.commandId });
                    } catch (error) {
                      mobileHistoryRef.current.set(command.terminalId, { rows: [], error: String(error), requestId: command.commandId });
                    }
                  } else if (action === "resume" && command.value && session.status === "idle") {
                    const rows = await mobileAgentHistory.list(session.agent, session.cwd);
                    const selected = rows.find(row => row.id === command.value);
                    if (selected) {
                      mobileSentHistoryRef.current.delete(`${command.deviceId}:${command.terminalId}`);
                      await agentSessions.resume(command.terminalId, selected.id, selected.title);
                    }
                  } else if (action === "cancel_schedule") {
                    cancelSchedule(command.terminalId);
                    cancelTimedSend(command.terminalId);
                  } else if (action === "schedule" && (command.text?.trim() || command.images.length > 0)) {
                    const timed = command.scheduledAt && command.scheduledAt > Date.now() && command.scheduledAt < Date.now() + 31 * 86_400_000;
                    const triggered = command.targetTerminalId && command.targetTerminalId !== command.terminalId && terminals.getMeta(command.targetTerminalId);
                    if (timed || triggered) {
                      cancelSchedule(command.terminalId);
                      if (!timed) cancelTimedSend(command.terminalId);
                      if (timed) scheduleTimedSend(command.terminalId, { at: command.scheduledAt!, text: command.text ?? "", images: command.images });
                      else if (command.targetTerminalId) {
                        // Completion-triggered schedules send the live composer draft.
                        // Timed messages keep their payload only in timedMessages.
                        agentSessions.setDraft(command.terminalId, command.text ?? "");
                        agentSessions.setDraftImages(command.terminalId, command.images);
                        const target = agentSessions.get(command.targetTerminalId);
                        scheduleSend(command.terminalId, { termId: command.targetTerminalId, label: target?.label ?? "Terminal", detail: target?.cwd ?? "" });
                      }
                      agentSessions.flushRecovery();
                    }
                  }
                }
                triggerWorkspaceRefresh = true;
              } else if (command.kind === "create_terminal" && command.projectId) {
                window.dispatchEvent(new CustomEvent("duckweed:mobile-create-terminal", {
                  detail: {
                    projectId: command.projectId,
                    command: command.text ?? command.agent ?? "",
                    terminalId: command.terminalId ?? null,
                    deviceId: command.deviceId,
                  },
                }));
                triggerWorkspaceRefresh = true;
              } else if (command.kind === "close_terminal" && command.terminalId) {
                window.dispatchEvent(new CustomEvent("duckweed:mobile-close-terminal", {
                  detail: { terminalId: command.terminalId },
                }));
                triggerWorkspaceRefresh = true;
              } else if (command.kind === "read" && command.terminalId) {
                acknowledgeTermFromMobile(command.terminalId, command.completionSeq);
              } else if (
                command.kind === "approval" &&
                command.terminalId &&
                command.permissionId &&
                command.optionId
              ) {
                const permission = agentSessions.get(command.terminalId)?.permission;
                if (
                  permission?.id === command.permissionId &&
                  permission.kind !== "question" &&
                  permission.options.some((option) => option.id === command.optionId)
                ) {
                  agentSessions.respond(command.terminalId, command.permissionId, command.optionId);
                  triggerWorkspaceRefresh = true;
                }
              } else if (
                command.kind === "question" &&
                command.terminalId &&
                command.permissionId
              ) {
                const permission = agentSessions.get(command.terminalId)?.permission;
                if (permission?.id === command.permissionId && permission.kind === "question") {
                  if (command.answers.length === 0) {
                    const reject = permission.options.find((option) => option.kind === "reject");
                    agentSessions.respond(
                      command.terminalId,
                      command.permissionId,
                      reject?.id ?? "deny",
                    );
                    triggerWorkspaceRefresh = true;
                  } else {
                    const asked = new Map(
                      (permission.questions ?? []).map((question) => [question.id, question]),
                    );
                    const uniqueIds = new Set(command.answers.map((answer) => answer.questionId));
                    const valid = uniqueIds.size === asked.size && command.answers.length === asked.size &&
                      command.answers.every((answer) => {
                        const question = asked.get(answer.questionId);
                        if (!question) return false;
                        const labels = new Set(question.options.map((option) => option.label));
                        return (question.multiSelect || answer.labels.length <= 1) &&
                          new Set(answer.labels).size === answer.labels.length &&
                          answer.labels.every((label) => labels.has(label)) &&
                          (answer.labels.length > 0 || Boolean(answer.custom?.trim()));
                      });
                    if (valid) {
                      agentSessions.answer(command.terminalId, command.permissionId, command.answers);
                      triggerWorkspaceRefresh = true;
                    }
                  }
                }
              } else if (
                command.kind === "input" &&
                command.terminalId &&
                (command.text || command.images.length > 0)
              ) {
                const meta = terminals.getMeta(command.terminalId);
                if (meta && !meta.exited) {
                  const session = agentSessions.get(command.terminalId);
                  if (session) {
                    agentSessions.submit(command.terminalId, command.text ?? "", command.images);
                  } else if (command.text) {
                    terminals.submitTerminalInput(command.terminalId, command.text);
                  }
                  triggerWorkspaceRefresh = true;
                } else if (
                  spawnOpts.current.has(command.terminalId) ||
                  tabsRef.current.some((tab) => leaves(tab.root).some((node) => node.term === command.terminalId))
                ) {
                  // A message sent right after opening a new terminal can arrive
                  // before React mounts the new pane. Queue it until mount completes.
                  const existing = pendingMobileInputsRef.current.get(command.terminalId) ?? [];
                  existing.push({ text: command.text ?? "", images: command.images });
                  pendingMobileInputsRef.current.set(command.terminalId, existing);
                  triggerWorkspaceRefresh = true;
                }
              }
              applied.add(key);
            }
            toAck.push({ deviceId: command.deviceId, commandId: command.commandId, key });
          } catch (error) {
            handling.delete(key);
            throw error;
          }
        }
        if (triggerFullRefresh) {
          window.dispatchEvent(new Event("duckweed:mobile-refresh"));
        } else if (triggerWorkspaceRefresh) {
          window.dispatchEvent(new Event("duckweed:mobile-workspace-refresh"));
        }
        if (toAck.length > 0) {
          await Promise.allSettled(
            toAck.map(async ({ deviceId, commandId, key }) => {
              try {
                await mobileAckCommand(deviceId, commandId);
                applied.delete(key);
              } finally {
                handling.delete(key);
              }
            }),
          );
        }
      } catch (error) {
        if (!stopped) console.error("mobile command sync", error);
      } finally {
        polling = false;
      }
    };

    const syncTick = listen("mobile:sync-tick", () => { void poll(); });
    void poll();
    return () => {
      stopped = true;
      void syncTick.then((off) => off());
    };
  }, []);

  // Agent sessions can stay open after a turn finishes, so the tab activity
  // indicator follows outstanding work rather than the lifetime of the CLI.
  // Structured sessions announce their status directly; raw terminal agents
  // use the turn credits maintained by the terminal registry.
  useEffect(() => {
    const syncWorkingAgents = () => {
      const openCount = termIds.filter((termId) => {
        const meta = terminals.getMeta(termId);
        return agentSessions.isActive(termId) || meta?.agent != null || meta?.agentUi != null;
      }).length;
      const next = new Set(
        termIds.filter((termId) => {
          const agent = agentSessions.get(termId);
          if (agent) return agentHasUnfinishedWork(agent.status, agent.items);
          return terminals.hasPendingAgentTurn(termId);
        }),
      );
      setWorkingAgentTermIds((previous) => {
        if (
          previous.size === next.size &&
          [...previous].every((termId) => next.has(termId))
        ) {
          return previous;
        }
        return next;
      });
      setOpenAgentCount((previous) => (previous === openCount ? previous : openCount));
    };

    syncWorkingAgents();
    const unsubscribeAgents = agentSessions.subscribeAll(syncWorkingAgents);
    const unsubscribeTerms = termIds.map((termId) =>
      terminals.subscribeSession(termId, syncWorkingAgents),
    );
    return () => {
      unsubscribeAgents();
      for (const unsubscribe of unsubscribeTerms) unsubscribe();
    };
    // Tab metadata changes must not rebuild activity subscriptions.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [termIdsKey]);

  // Background tabs remain subscribed to the app-wide PTY busy monitor so a
  // running -> idle transition can leave a durable "not reviewed yet" marker.
  useEffect(() => {
    const readState = (termId: string) => {
      const meta = terminals.getMeta(termId);
      if (!meta) {
        processState.current.delete(termId);
        acknowledgeTerm(termId);
        return;
      }

      const previous = processState.current.get(termId);
      const agentState = agentSessions.get(termId);
      const current = {
        busy: meta.busy,
        exited: isSessionExited(meta.exited, agentState?.status),
        completionSeq: meta.completionSeq,
        completionStartedAt: meta.completionStartedAt,
        agent: meta.agent,
        agentUi: meta.agentUi !== null,
        processStartedAt: meta.processStartedAt,
      };
      processState.current.set(termId, current);
      if (previous?.exited !== current.exited) {
        setExitedTermIds((previousIds) => {
          const next = new Set(previousIds);
          if (current.exited) next.add(termId);
          else next.delete(termId);
          return next;
        });
      }
      if (!previous) return;

      if (current.completionSeq > previous.completionSeq) {
        completeScheduledSendsForTarget(termId);
      }

      const sessionExited = !previous.exited && current.exited;
      if (!sessionExited && !shouldSignalCompletion(previous, current)) return;
      // Record the sequence above so automatic permission prompts cannot leak a
      // delayed sound, unread marker, or phone notification after approval.
      if (!sessionExited && hasPendingAutomaticApproval(agentState, automaticApprovalRef.current)) return;
      const completionCue =
        !dailyLockedRef.current &&
        completionSoundEnabledRef.current &&
        (sessionExited || shouldPlayCompletionSound(previous, current))
          ? chooseCompletionCue()
          : null;
      // Agent turns are also delivered to paired phones. The transport runs in
      // Rust so encryption keys never enter the WebView; structured sessions
      // contribute their settled assistant prose, while terminal-only agents
      // still produce an honest project-level completion without scraping ANSI.
      if (current.completionSeq > previous.completionSeq) {
        const owner = tabsRef.current.find((tab) =>
          leaves(tab.root).some((node) => node.term === termId),
        );
        const details = agentSessions.completionDetails(termId);
        const rawAgent = current.agent ?? previous.agent;
        const agent = details?.label ??
          (rawAgent ? rawAgent.charAt(0).toUpperCase() + rawAgent.slice(1) : "Agent");
        const startedAt = current.completionStartedAt ?? previous.processStartedAt;
        const project = owner?.project?.name ??
          (meta.cwd.trim() ? basename(meta.cwd) : owner?.title ?? "Duckweed");
        const unreadAtCompletion = !isFocusedTerm(termId);
        const completedAt = Date.now();
        const completionKey = `${termId}:${current.completionSeq}`;
        const message = {
          agent,
          project,
          projectId: owner?.id ?? null,
          terminalId: termId,
          terminalTitle: meta.title || null,
          kind: details?.needsAttention ? "attention" : "completed",
          response: details?.response ?? null,
          durationMs:
            details?.durationMs ??
            (startedAt === null ? null : Math.max(0, Date.now() - startedAt)),
          soundCue: completionCue,
          // A completion that survives the desktop grace period is unread on
          // the phone, including an unattended selected terminal.
          unreadOnDesktop: true,
          completionSeq: current.completionSeq,
        } as const;
        const selected = !unreadAtCompletion;
        pendingMobileCompletions.current.set(completionKey, { termId, selected });
        void mobileScheduleCompletion(
          completionKey,
          message,
          mobileCompletionDelay(unreadAtCompletion),
          selected,
          completedAt,
        ).then(() => {
          // A pane can be reviewed while native scheduling is still crossing
          // IPC. Repeat the exact-key cancellation once registration finishes.
          if (!pendingMobileCompletions.current.has(completionKey)) {
            void mobileCancelCompletion(completionKey);
          }
        }).catch((error) => {
          pendingMobileCompletions.current.delete(completionKey);
          console.error("schedule mobile completion notification", error);
        });
      }
      // Every eligible completion gets one cue. The shared audio player
      // coalesces simultaneous finishes, so several agents returning together
      // do not stack copies of the effect.
      if (completionCue !== null) playCompletionSound(completionCue, sessionExited ? -12 : 0);
      if (!sessionExited && isFocusedTerm(termId)) {
        if (completionHighlightsRef.current) flashCompletion(termId, "focused");
        return;
      }
      setUnreadTermIds((prev) => {
        if (prev.has(termId)) return prev;
        const next = new Set(prev);
        next.add(termId);
        unreadTermIdsRef.current = next;
        return next;
      });
    };

    const unsubscribers = termIds.map((termId) => {
      readState(termId);
      const offTerminal = terminals.subscribeSession(termId, () => readState(termId));
      const offAgent = agentSessions.subscribe(termId, () => readState(termId));
      return () => { offTerminal(); offAgent(); };
    });
    return () => {
      for (const unsubscribe of unsubscribers) unsubscribe();
    };
    // Tab metadata changes must not tear down every terminal subscription.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    termIdsKey,
    acknowledgeTerm,
    completeScheduledSendsForTarget,
    flashCompletion,
    isFocusedTerm,
    isSelectedTerm,
    setMobileAlertUnread,
  ]);

  // ---------------------------------------------------------- power watch

  /**
   * Everything still doing work, across every tab — the power watch's whole
   * view of the app.
   *
   * Three kinds of pane, and the difference matters:
   *
   * - A pane the custom agent UI owns reports its own status, so `working`,
   *   `starting` and `waiting` are read straight off the session. `waiting`
   *   counts as busy: an agent blocked on a permission prompt has not finished,
   *   and suspending the machine under it would strand the turn.
   * - A pane running an agent CLI in the terminal stays "busy" for as long as
   *   the CLI is open, so outstanding turns are what count instead.
   * - Anything else is an ordinary command: `busy` means a child process.
   */
  const probeActivity = useCallback((): powerWatch.BusyEntry[] => {
    const entries: powerWatch.BusyEntry[] = [];
    for (const tab of tabsRef.current) {
      const panes = leaves(tab.root);
      panes.forEach((node, index) => {
        const meta = terminals.getMeta(node.term);
        if (!meta || meta.exited) return;
        const where = panes.length > 1 ? `${tab.title} · pane ${index + 1}` : tab.title;

        const agent = agentSessions.get(node.term);
        if (agent) {
          const reason =
            agent.status === "working"
              ? "agent-working"
              : agent.status === "starting"
                ? "agent-starting"
                : agent.status === "waiting"
                  ? "agent-waiting"
                  : agent.status === "idle" && hasActiveSubagents(agent.items)
                    ? "agent-subagents"
                    : null;
          if (reason) entries.push({ termId: node.term, label: `${where} · ${agent.label}`, reason });
          return;
        }

        if (meta.agent) {
          if (terminals.hasPendingAgentTurn(node.term)) {
            entries.push({
              termId: node.term,
              label: `${where} · ${meta.agent}`,
              reason: "agent-working",
            });
          }
          return;
        }

        if (meta.busy) entries.push({ termId: node.term, label: where, reason: "process" });
      });
    }
    return entries;
  }, []);

  const probePowerActivity = useCallback((includeScheduledMessages: boolean) => {
    const active = probeActivity();
    if (!includeScheduledMessages) return active;

    const entries: powerWatch.PowerWatchBusyEntry[] = [...active];
    const activeIds = new Set(active.map((entry) => entry.termId));
    for (const tab of tabsRef.current) {
      const panes = leaves(tab.root);
      panes.forEach(({ term }, index) => {
        if (activeIds.has(term)) return;
        const scheduled = scheduledSendsRef.current.has(term) || (timedSendsRef.current.get(term)?.length ?? 0) > 0;
        const preparing = agentSessions.isPreparingPrompt(term);
        if (!scheduled && !preparing) return;

        const where = panes.length > 1 ? `${tab.title} · pane ${index + 1}` : tab.title;
        const agentLabel = agentSessions.get(term)?.label ?? terminals.getMeta(term)?.agent;
        entries.push({
          termId: term,
          label: agentLabel ? `${where} · ${agentLabel}` : where,
          reason: preparing ? "agent-starting" : "scheduled-message",
        });
      });
    }
    return entries;
  }, [probeActivity]);

  const firePowerAction = useCallback(async (action: powerWatch.PowerAction) => {
    saveWorkspaceRef.current();
    agentSessions.flushRecovery();
    await flushDurableStorage();
    await powerAction(action);
  }, [acknowledgeTermFromMobile]);

  useEffect(
    () => powerWatch.connect({ probe: probePowerActivity, fire: firePowerAction }),
    [firePowerAction, probePowerActivity],
  );

  // Power watch (and anything else that lists panes) can jump the UI to a
  // terminal by id: switch tab, select the leaf, leave Settings if open.
  useEffect(
    () =>
      bus.on("term:reveal", ({ termId }) => {
        const tab = tabsRef.current.find((candidate) =>
          leaves(candidate.root).some((node) => node.term === termId),
        );
        if (!tab) return;
        const leafNode = leaves(tab.root).find((node) => node.term === termId);
        if (!leafNode) return;

        acknowledgeTerm(termId);
        setSettingsActive(false);
        setActiveTabId(tab.id);
        const zoomedLeaf = tab.zoomedLeaf === null ? null : leafNode.id;
        if (tab.activeLeaf !== leafNode.id || tab.zoomedLeaf !== zoomedLeaf) {
          if (tab.activeLeaf !== leafNode.id) terminals.clearAllBlockSelections();
          updateTab(tab.id, (t) => ({
            ...t,
            activeLeaf: leafNode.id,
            zoomedLeaf,
          }));
        } else {
          // Same pane already selected: still put OS focus back on it.
          terminals.focus(termId);
        }
      }),
    [acknowledgeTerm, updateTab],
  );

  // Once the daily allowance is spent, keep the underlying terminals mounted
  // and mirror their live work into the lock screen. Entries disappear as
  // their agents or commands settle. If the user already asked to continue in
  // the background, keep probing across the midnight unlock so we can still
  // exit once everything finishes.
  useEffect(() => {
    if (!dailyLocked && !backgroundExitRequestedRef.current) {
      setLockoutBusy([]);
      return;
    }

    const refresh = () => {
      const next = probeActivity();
      setLockoutBusy(next);
    };
    refresh();
    const offAgents = agentSessions.subscribeAll(refresh);
    const offTurnEnd = agentSessions.subscribeTurnEnd(refresh);
    const offTerminals = termIds.map((termId) => terminals.subscribeSession(termId, refresh));
    const fallback = window.setInterval(refresh, 1_000);
    return () => {
      offAgents();
      offTurnEnd();
      for (const off of offTerminals) off();
      window.clearInterval(fallback);
    };
  }, [dailyLocked, probeActivity, termIdsKey]);

  useEffect(() => {
    // Native approval execution must not depend on renderer timers or tab mounts.
    // Synchronize off as well, so disabling immediately cancels native work.
    if (TAURI_RUNTIME) {
      void agentAutomaticApproval(automaticApproval).catch((error) => {
        console.error("Could not synchronize automatic approvals", error);
      });
    }
    if (automaticApproval === null) return;
    const stop = TAURI_RUNTIME ? () => {} :
      startAutomaticApprovals(agentSessions, () => automaticApprovalRef.current);
    // Use a wall-clock deadline so time spent closed or asleep counts too.
    const expire = () => {
      if (automaticApprovalSetting(automaticApprovalRef.current) === null) {
        automaticApprovalRef.current = null;
        setAutomaticApproval(null);
      }
    };
    const timer = typeof automaticApproval === "number"
      ? window.setTimeout(expire, Math.max(0, automaticApproval - Date.now()))
      : null;
    window.addEventListener("focus", expire);
    document.addEventListener("visibilitychange", expire);
    return () => {
      stop();
      if (timer !== null) window.clearTimeout(timer);
      window.removeEventListener("focus", expire);
      document.removeEventListener("visibilitychange", expire);
    };
  }, [automaticApproval]);

  // With explicit consent, keep unattended agents moving after the daily limit
  // screen takes over. Structured questions follow the consented unattended
  // policy by choosing the first option for each question.
  useEffect(() => {
    if (!dailyLocked || !autoApproveLockedRequests) return;

    const approvePending = () => {
      for (const termId of agentSessions.activeTermIds()) {
        const permission = agentSessions.get(termId)?.permission ?? null;
        if (permission?.kind !== "question" &&
          automaticApprovalSetting(automaticApprovalRef.current) !== null) continue;
        handleUnattendedPermission(permission, {
          respond: (permissionId, optionId) =>
            agentSessions.respond(termId, permissionId, optionId),
          answer: (permissionId, answers) =>
            agentSessions.answer(termId, permissionId, answers),
        });
      }
    };

    approvePending();
    return agentSessions.subscribeAll(approvePending);
  }, [autoApproveLockedRequests, dailyLocked, automaticApproval]);

  // After the user sends locked work to the background, exit quietly once the
  // last entry settles (including if midnight unlocks the app first). A visible
  // finished lockout remains open for the user.
  useEffect(() => {
    if (!TAURI_RUNTIME || lockoutBusy.length > 0) return;
    if (!backgroundExitRequestedRef.current) return;
    saveWorkspaceRef.current();
    agentSessions.flushRecovery();
    void flushDurableStorage().then(() => exit(0));
  }, [lockoutBusy.length]);

  const continueLockedInBackground = useCallback(() => {
    if (!TAURI_RUNTIME) return;
    backgroundExitRequestedRef.current = true;
    void getCurrentWindow().hide();
  }, []);

  const closeLockedApp = useCallback(() => {
    if (TAURI_RUNTIME) {
      void getCurrentWindow().close();
      return;
    }
    window.close();
  }, []);

  const finishPaneMotion = useCallback(
    (token: number) => {
      const motion = paneMotionRef.current;
      if (!motion || motion.token !== token || motion.stage !== "to") return;

      cancelAnimationFrame(paneMotionFrames.current[0]);
      cancelAnimationFrame(paneMotionFrames.current[1]);
      window.clearTimeout(paneMotionTimer.current);
      const finish = paneMotionFinishRef.current;
      paneMotionRef.current = null;
      paneMotionFinishRef.current = null;

      let termToRelease: string | null = null;
      flushSync(() => {
        if (motion.phase === "leaving" && finish) termToRelease = finish();
        setPaneMotion(null);
      });
      if (termToRelease) releaseTerm(termToRelease);
    },
    [releaseTerm],
  );

  const runPaneTransition = useCallback(
    (
      plan: Omit<PaneLayoutMotion, "token" | "stage">,
      update: () => void,
      finish?: () => string | null,
      onMotionStart?: () => void,
    ) => {
      if (paneMotionRef.current) return false;
      if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
        update();
        onMotionStart?.();
        if (plan.phase === "leaving") {
          let term: string | null = null;
          flushSync(() => {
            term = finish?.() ?? null;
          });
          if (term) releaseTerm(term);
        }
        return true;
      }

      const token = ++paneTransitionSequence.current;
      const motion: PaneLayoutMotion = { ...plan, token, stage: "from" };
      paneMotionRef.current = motion;
      paneMotionFinishRef.current = finish ?? null;

      flushSync(() => {
        setPaneMotion(motion);
        update();
      });

      paneMotionFrames.current[0] = requestAnimationFrame(() => {
        paneMotionFrames.current[1] = requestAnimationFrame(() => {
          if (paneMotionRef.current?.token !== token) return;
          const next = { ...motion, stage: "to" as const };
          paneMotionRef.current = next;
          flushSync(() => {
            setPaneMotion(next);
            onMotionStart?.();
          });
          paneMotionTimer.current = window.setTimeout(
            () => finishPaneMotion(token),
            PANE_MOTION_MS + 80,
          );
        });
      });
      return true;
    },
    [finishPaneMotion, releaseTerm],
  );

  // ---------------------------------------------------------------- tabs

  // Like Warp's default new-tab action, this opens a fresh shell in the
  // configured default directory (the backend resolves null to the user's
  // home). Choosing a project is an explicit action on this tab.
  const newTab = useCallback(
    (shellId?: string | null) => {
      const previousCount = tabsRef.current.length;
      const term = createTerm({ cwd: null, shell: shellId ?? shellRef.current });
      const root = leaf(term);
      const tab: Tab = {
        id: uid("tab"),
        title: `Terminal ${previousCount + 1}`,
        root,
        activeLeaf: root.id,
        zoomedLeaf: null,
        project: null,
      };
      setTabs([...tabsRef.current, tab]);
      setActiveTabId(tab.id);
      setSettingsActive(false);
      if (settingsTabOpenRef.current) {
        setSettingsTabIndex((i) => adjustSettingsIndexOnAppend(i, previousCount));
      }
    },
    [createTerm],
  );

  const closeTab = useCallback(
    async (tabId: string, skipTerms: string[] = []) => {
      const prev = tabsRef.current;
      const tab = prev.find((t) => t.id === tabId);
      if (!tab) return;

      // Pinned tabs always ask first — they are sticky by design.
      if (tab.pinned) {
        const ok = await confirmCloseRunning({
          title: "Close pinned tab?",
          message: `“${tab.title}” is pinned. Close it anyway?`,
          confirmLabel: "Yes, close",
        });
        if (!ok) return;
      }

      const termsToCheck = leaves(tab.root)
        .map((n) => n.term)
        .filter((t) => !skipTerms.includes(t));
      if (await terminals.anyHasCloseBlockingWork(termsToCheck)) {
        const agent = terminals.runningAgentLabel(termsToCheck);
        const ok = await confirmCloseRunning({
          title: "Close tab?",
          message: agent
            ? `${agent} is still open in this tab. Closing ends the session.`
            : termsToCheck.length === 1
              ? "You have a process running in this tab."
              : "You have processes running in this tab.",
          confirmLabel: "Yes, close",
          allowDontShowAgain: true,
        });
        if (!ok) return;
      }

      // Re-read after the dialog — the user may have restructured tabs meanwhile.
      const latest = tabsRef.current;
      const still = latest.find((t) => t.id === tabId);
      if (!still) return;

      for (const node of leaves(still.root)) {
        if (!skipTerms.includes(node.term)) releaseTerm(node.term);
      }
      const index = latest.findIndex((t) => t.id === tabId);
      const remaining = latest.filter((t) => t.id !== tabId);

      if (settingsTabOpenRef.current && index >= 0) {
        setSettingsTabIndex((i) => adjustSettingsIndexOnClose(i, index));
      }

      paneMruRef.current.delete(tabId);

      if (remaining.length === 0) {
        // The window keeps one neutral tab open in the default directory.
        const term = createTerm({ cwd: null });
        const root = leaf(term);
        const fresh: Tab = {
          id: uid("tab"),
          title: "Terminal 1",
          root,
          activeLeaf: root.id,
          zoomedLeaf: null,
          project: null,
        };
        setTabs([fresh]);
        setActiveTabId(fresh.id);
        // Settings can only sit at 0 or 1 with a single tab left.
        if (settingsTabOpenRef.current) setSettingsTabIndex((i) => Math.min(i, 1));
        return;
      }

      setTabs(remaining);
      if (activeTabIdRef.current === tabId) {
        setActiveTabId(remaining[Math.min(index, remaining.length - 1)].id);
      }
    },
    [createTerm, releaseTerm],
  );

  const reorderTabs = useCallback((from: number, to: number) => {
    const prev = tabsRef.current;
    const settingsOpen = settingsTabOpenRef.current;
    const settingsIndex = settingsTabIndexRef.current;
    const pinnedCount = prev.filter((t) => t.pinned).length;
    const result = applyStripReorder(
      prev.map((t) => t.id),
      settingsOpen,
      settingsIndex,
      from,
      to,
      pinnedCount,
    );
    if (!result) return;

    const byId = new Map(prev.map((t) => [t.id, t]));
    const nextTabs = result.tabIds
      .map((id) => byId.get(id))
      .filter((t): t is Tab => t !== undefined);
    setTabs(arrangeTabGroups(nextTabs));
    if (settingsOpen) setSettingsTabIndex(result.settingsIndex);
  }, []);

  /** Pin moves the tab to the leftmost free pin slot (after other pins); unpin leaves it. */
  const pinTab = useCallback((tabId: string) => {
    setTabs((prev) => {
      const index = prev.findIndex((t) => t.id === tabId);
      if (index < 0) return prev;
      const tab = prev[index];
      if (tab.pinned) {
        return prev.map((t) => (t.id === tabId ? { ...t, pinned: false } : t));
      }
      const rest = prev.filter((t) => t.id !== tabId);
      const pinned = rest.filter((t) => t.pinned);
      const unpinned = rest.filter((t) => !t.pinned);
      // New pin lands just after existing pins — the left-most free pin slot.
      return [...pinned, { ...tab, pinned: true, group: null }, ...unpinned];
    });
  }, []);

  const colorTab = useCallback((tabId: string, colorId: string | null) => {
    updateTab(tabId, (t) => ({ ...t, color: colorId }));
  }, [updateTab]);

  const iconTab = useCallback((tabId: string, iconId: string | null) => {
    updateTab(tabId, (t) => ({ ...t, icon: iconId }));
  }, [updateTab]);

  const closeOtherTabs = useCallback(
    async (keepId: string) => {
      const snapshot = tabsRef.current;
      const others = snapshot.filter((t) => t.id !== keepId);
      if (others.length === 0) return;

      const pinnedOthers = others.filter((t) => t.pinned);
      if (pinnedOthers.length > 0) {
        const n = pinnedOthers.length;
        const ok = await confirmCloseRunning({
          title: n === 1 ? "Close pinned tab?" : "Close pinned tabs?",
          message:
            n === 1
              ? `“${pinnedOthers[0].title}” is pinned. Close other tabs anyway?`
              : `${n} of those tabs are pinned. Close them anyway?`,
          confirmLabel: "Yes, close",
        });
        if (!ok) return;
      }

      // One prompt for the whole batch — "this tab" wording is wrong here because
      // the tabs being closed are the other ones, not the focused tab.
      const termsToCheck = others.flatMap((t) => leaves(t.root).map((n) => n.term));
      if (await terminals.anyHasCloseBlockingWork(termsToCheck)) {
        const n = others.length;
        const ok = await confirmCloseRunning({
          title: n === 1 ? "Close other tab?" : "Close other tabs?",
          message:
            n === 1
              ? "That tab has a process running."
              : "Some of those tabs have processes running.",
          confirmLabel: n === 1 ? "Yes, close" : "Yes, close all",
          allowDontShowAgain: true,
        });
        if (!ok) return;
      }

      // Re-read after the dialog; keep only the tab that still exists.
      const latest = tabsRef.current;
      const keep = latest.find((t) => t.id === keepId);
      if (!keep) return;
      const stillOthers = latest.filter((t) => t.id !== keepId);
      for (const tab of stillOthers) {
        for (const node of leaves(tab.root)) releaseTerm(node.term);
      }
      setTabs([keep]);
      setActiveTabId(keep.id);
    },
    [releaseTerm],
  );

  const selectTab = useCallback((id: string) => {
    const viewChanged = settingsActiveRef.current || id !== activeTabIdRef.current;
    if (id !== activeTabIdRef.current) terminals.clearAllBlockSelections();
    const tab = tabsRef.current.find((candidate) => candidate.id === id);
    const term = tab ? (findLeaf(tab.root, tab.activeLeaf)?.term ?? null) : null;
    if (
      term !== null &&
      completionHighlightsRef.current &&
      shouldFlashCompletionReview(unreadTermIdsRef.current, term, viewChanged)
    ) {
      flashCompletion(term, "review");
    }
    if (term) acknowledgeTerm(term);
    setSettingsActive(false);
    setActiveTabId(id);
  }, [acknowledgeTerm, flashCompletion]);

  const openSettings = useCallback(() => {
    terminals.clearAllBlockSelections();
    // Warm Usage only when Settings is actually entered. The frontend cache
    // coalesces repeated clicks and keeps quick reopenings from touching disk
    // or provider endpoints again; leaving Settings open starts no polling.
    void prefetchUsage(loadUsageSettings().days, 60_000).catch(() => {
      // The Usage panel owns the visible retry/error state.
    });
    // Fresh open lands at the end of the strip; refocus keeps the last seat.
    if (!settingsTabOpenRef.current) {
      setSettingsTabIndex(tabsRef.current.length);
    }
    setSettingsTabOpen(true);
    setSettingsActive(true);
  }, []);

  const closeSettings = useCallback(() => {
    setSettingsTabOpen(false);
    setSettingsActive(false);
  }, []);

  const selectTabIndex = useCallback((index: number) => {
    const tab = tabsRef.current[index];
    if (tab) selectTab(tab.id);
  }, [selectTab]);

  const cycleTab = useCallback((step: 1 | -1) => {
    const prev = tabsRef.current;
    const index = prev.findIndex((t) => t.id === activeTabIdRef.current);
    if (index < 0) return;
    selectTab(prev[(index + step + prev.length) % prev.length].id);
  }, [selectTab]);

  // --------------------------------------------------------------- panes

  const splitPane = useCallback(
    (
      leafId: string,
      zone: "left" | "right" | "top" | "bottom",
      options: {
        tabId?: string;
        cwd?: string | null;
        command?: string | null;
        termId?: string | null;
        immediate?: boolean;
        revealSplit?: boolean;
      } = {},
    ): string | null => {
      const tab = options.tabId
        ? tabsRef.current.find((candidate) => candidate.id === options.tabId) ?? null
        : currentTab();
      if (!tab || paneMotionRef.current) return null;
      const target = findLeaf(tab.root, leafId);
      if (!target) return null;
      const targetMeta = terminals.getMeta(target.term);
      const cwd = options.cwd !== undefined
        ? options.cwd
        : targetMeta?.cwd || tab.project?.path || null;
      const node = leaf(createTerm({ cwd, command: options.command ?? null, termId: options.termId ?? null }));
      const nextRoot = insertBeside(tab.root, leafId, node, zone);

      // Fullscreen is a mode, not a one-off: splitting inside it opens the new
      // terminal fullscreen too, and the switcher on the right is where the
      // pane it was split from went. Only the user leaves fullscreen. The
      // split animation is skipped because the split itself is not on screen.
      if (tab.zoomedLeaf && !options.revealSplit) {
        updateTab(tab.id, (t) => ({
          ...t,
          root: nextRoot,
          activeLeaf: node.id,
          zoomedLeaf: node.id,
        }));
        return node.term;
      }

      // Remote mobile actions do not need a transition on a possibly hidden
      // tab. Commit the real split first, then let the caller reveal its tab.
      if (options.immediate) {
        updateTab(tab.id, (t) => ({
          ...t,
          root: nextRoot,
          activeLeaf: node.id,
          zoomedLeaf: null,
        }));
        return node.term;
      }

      const owner = findLeafOwner(nextRoot, node.id);
      if (!owner) {
        releaseTerm(node.term);
        return null;
      }
      const previousSplit = findSplit(tab.root, owner.split.id);
      const fromSizes = owner.split.children.map((child) => {
        if (child.id === node.id) return 0;
        if (!previousSplit) return 1;
        const previousIndex = previousSplit.children.findIndex(
          (candidate) => candidate.id === child.id,
        );
        return previousIndex >= 0 ? (previousSplit.sizes[previousIndex] ?? 0) : 0;
      });
      runPaneTransition(
        {
          tabId: tab.id,
          splitId: owner.split.id,
          leafId: node.id,
          cellId: owner.cellId,
          termId: node.term,
          phase: "entering",
          fromSizes,
          toSizes: owner.split.sizes,
          dividerIndex: owner.index === 0 ? 0 : owner.index - 1,
          fromDividerPx: 0,
          toDividerPx: 3,
        },
        () =>
          updateTab(tab.id, (t) => ({
            ...t,
            root: nextRoot,
            activeLeaf: node.id,
            zoomedLeaf: null,
          })),
      );
      return node.term;
    },
    [createTerm, currentTab, releaseTerm, runPaneTransition, updateTab],
  );

  const closePane = useCallback(
    async (leafId: string, options: { tabId?: string } = {}) => {
      const tab = options.tabId
        ? tabsRef.current.find((candidate) => candidate.id === options.tabId) ?? null
        : currentTab();
      if (!tab || paneMotionRef.current) return;
      const node = findLeaf(tab.root, leafId);
      if (!node) return;

      if (await terminals.hasCloseBlockingWork(node.term)) {
        const agent = terminals.runningAgentLabel([node.term]);
        const ok = await confirmCloseRunning({
          title: "Close pane?",
          message: agent
            ? `${agent} is still open in this pane. Closing ends the session.`
            : "You have a process running in this pane.",
          confirmLabel: "Yes, close",
          allowDontShowAgain: true,
        });
        if (!ok) return;
      }

      // Re-read after the dialog — the layout may have changed while it was open.
      const tabNow = tabsRef.current.find((candidate) => candidate.id === tab.id) ?? null;
      if (!tabNow) return;
      const nodeNow = findLeaf(tabNow.root, leafId);
      if (!nodeNow) return;

      const nextRoot = removeLeaf(tabNow.root, leafId);

      if (!nextRoot) {
        // Closing the last pane resets its shell instead of closing the tab.
        // Create the replacement first so it inherits the current directory
        // while the outgoing session is still available.
        const replacementTerm = createTerm();
        releaseTerm(nodeNow.term);
        updateTab(tabNow.id, (t) => ({
          ...t,
          root: { ...nodeNow, term: replacementTerm },
          activeLeaf: nodeNow.id,
          // The fresh shell takes the window over, the same way the mode
          // survives every other close.
          zoomedLeaf: t.zoomedLeaf === null ? null : nodeNow.id,
        }));
        return;
      }

      // In fullscreen the closing pane's siblings are not on screen, so there
      // is no cell to animate away: hand the window straight to the terminal
      // that comes next and stay in the mode.
      if (tabNow.zoomedLeaf) {
        const mru = paneMruRef.current.get(tabNow.id) ?? [tabNow.activeLeaf];
        const survivor = preferredLeaf(nextRoot, mru) ?? leaves(nextRoot)[0].id;
        releaseTerm(nodeNow.term);
        updateTab(tabNow.id, (t) => ({
          ...t,
          root: nextRoot,
          activeLeaf: findLeaf(nextRoot, t.activeLeaf) ? t.activeLeaf : survivor,
          zoomedLeaf: t.zoomedLeaf === leafId ? survivor : t.zoomedLeaf,
        }));
        return;
      }

      const owner = findLeafOwner(tabNow.root, leafId);
      if (!owner) return;
      const removedShare = owner.split.sizes[owner.index] ?? 0;
      const remainingShare = Math.max(0.0001, 1 - removedShare);
      const toSizes = owner.split.sizes.map((size, index) =>
        index === owner.index ? 0 : size / remainingShare,
      );
      const openingMru = paneMruRef.current.get(tabNow.id) ?? [tabNow.activeLeaf];
      const openingFallback = preferredLeaf(nextRoot, openingMru) ?? leaves(nextRoot)[0].id;
      runPaneTransition(
        {
          tabId: tabNow.id,
          splitId: owner.split.id,
          leafId,
          cellId: owner.cellId,
          termId: nodeNow.term,
          phase: "leaving",
          fromSizes: owner.split.sizes,
          toSizes,
          dividerIndex: owner.index === 0 ? 0 : owner.index - 1,
          fromDividerPx: 3,
          toDividerPx: 0,
        },
        () => undefined,
        () => {
          const latest = tabsRef.current.find((candidate) => candidate.id === tabNow.id);
          if (!latest) return null;
          const latestNode = findLeaf(latest.root, leafId);
          if (!latestNode || latestNode.term !== nodeNow.term) return null;
          const latestRoot = removeLeafFromSplit(latest.root, leafId, owner.split.id);
          if (!latestRoot || findLeaf(latestRoot, leafId)) return null;
          const mru = paneMruRef.current.get(latest.id) ?? [latest.activeLeaf];
          const fallback = preferredLeaf(latestRoot, mru) ?? leaves(latestRoot)[0].id;
          updateTab(latest.id, (t) => ({
            ...t,
            root: latestRoot,
            activeLeaf: findLeaf(latestRoot, t.activeLeaf) ? t.activeLeaf : fallback,
            zoomedLeaf: t.zoomedLeaf === leafId ? null : t.zoomedLeaf,
          }));
          return latestNode.term;
        },
        () =>
          updateTab(tabNow.id, (current) => ({
            ...current,
            activeLeaf:
              current.activeLeaf === leafId ? openingFallback : current.activeLeaf,
            zoomedLeaf: current.zoomedLeaf === leafId ? null : current.zoomedLeaf,
          })),
      );
    },
    [createTerm, currentTab, releaseTerm, runPaneTransition, updateTab],
  );

  const activatePane = useCallback(
    (leafId: string) => {
      const tab = currentTab();
      if (!tab) return;
      const node = findLeaf(tab.root, leafId);
      if (!node) return;
      acknowledgeTerm(node.term);
      const zoomedLeaf = tab.zoomedLeaf === null ? null : leafId;
      if (tab.activeLeaf === leafId && tab.zoomedLeaf === zoomedLeaf) return;
      // Leaving a pane (or tab leaf) drops its chunk selection — only one
      // terminal may own a selected block, and clicking another pane clears it.
      if (tab.activeLeaf !== leafId) terminals.clearAllBlockSelections();
      updateTab(tab.id, (t) => ({ ...t, activeLeaf: leafId, zoomedLeaf }));
    },
    [acknowledgeTerm, currentTab, updateTab],
  );

  const toggleZoom = useCallback(
    (leafId: string) => {
      const tab = currentTab();
      if (!tab) return;
      const node = findLeaf(tab.root, leafId);
      if (node) acknowledgeTerm(node.term);
      if (tab.activeLeaf !== leafId) terminals.clearAllBlockSelections();
      updateTab(tab.id, (t) => ({
        ...t,
        activeLeaf: leafId,
        zoomedLeaf: t.zoomedLeaf === leafId ? null : leafId,
      }));
    },
    [acknowledgeTerm, currentTab, updateTab],
  );

  const balancePanes = useCallback(() => {
    const tab = currentTab();
    if (!tab) return;
    updateTab(tab.id, (t) => ({ ...t, root: balance(t.root), zoomedLeaf: null }));
  }, [currentTab, updateTab]);

  const resizeSplitSizes = useCallback(
    (splitId: string, sizes: number[]) => {
      const tab = currentTab();
      if (!tab) return;
      updateTab(tab.id, (t) => ({ ...t, root: setSizes(t.root, splitId, sizes) }));
    },
    [currentTab, updateTab],
  );

  const focusDirection = useCallback(
    (direction: "left" | "right" | "up" | "down") => {
      const tab = currentTab();
      if (!tab) return;
      const panes = [...document.querySelectorAll<HTMLElement>("[data-pane-id]")];
      const current = panes.find((el) => el.dataset.paneId === tab.activeLeaf);
      if (!current) return;
      const from = current.getBoundingClientRect();
      const cx = from.left + from.width / 2;
      const cy = from.top + from.height / 2;

      let best: { id: string; score: number } | null = null;
      for (const el of panes) {
        const id = el.dataset.paneId;
        if (!id || id === tab.activeLeaf) continue;
        const rect = el.getBoundingClientRect();
        const dx = rect.left + rect.width / 2 - cx;
        const dy = rect.top + rect.height / 2 - cy;
        const forward =
          direction === "right" ? dx : direction === "left" ? -dx : direction === "down" ? dy : -dy;
        if (forward <= 1) continue;
        const off = direction === "left" || direction === "right" ? Math.abs(dy) : Math.abs(dx);
        const score = forward + off * 3;
        if (!best || score < best.score) best = { id, score };
      }
      if (best) {
        activatePane(best.id);
      }
    },
    [activatePane, currentTab],
  );

  const cyclePane = useCallback(
    (step: 1 | -1) => {
      const tab = currentTab();
      if (!tab) return;
      const next = nextLeaf(tab.root, tab.activeLeaf, step);
      if (!next || next === tab.activeLeaf) return;
      activatePane(next);
    },
    [activatePane, currentTab],
  );

  // ---------------------------------------------------------- drag & drop

  const moveToTab = useCallback(
    (drag: DragState, targetTabId: string | null) => {
      const prev = tabsRef.current;
      const source = prev.find((t) => findLeaf(t.root, drag.leafId));
      if (!source || source.id === targetTabId) return;

      const sourceLeaf = findLeaf(source.root, drag.leafId);
      if (!sourceLeaf) return;
      const moved = { ...leaf(drag.term), pinned: sourceLeaf.pinned };
      const restRoot = removeLeaf(source.root, drag.leafId);

      let next = prev.map((t) => {
        if (t.id === source.id && restRoot) {
          const mru = paneMruRef.current.get(t.id) ?? [t.activeLeaf];
          const fallback = preferredLeaf(restRoot, mru) ?? leaves(restRoot)[0].id;
          const activeLeaf = findLeaf(restRoot, t.activeLeaf) ? t.activeLeaf : fallback;
          rememberPaneFocus(t.id, activeLeaf, restRoot, t.activeLeaf);
          return {
            ...t,
            root: restRoot,
            activeLeaf,
            zoomedLeaf: null,
          };
        }
        if (targetTabId && t.id === targetTabId) {
          const root = insertBeside(t.root, t.activeLeaf, moved, "right");
          rememberPaneFocus(t.id, moved.id, root, t.activeLeaf);
          return {
            ...t,
            root,
            activeLeaf: moved.id,
            zoomedLeaf: null,
          };
        }
        return t;
      });

      if (!restRoot) {
        const removedIndex = next.findIndex((t) => t.id === source.id);
        next = next.filter((t) => t.id !== source.id);
        paneMruRef.current.delete(source.id);
        if (settingsTabOpenRef.current && removedIndex >= 0) {
          setSettingsTabIndex((i) => adjustSettingsIndexOnClose(i, removedIndex));
        }
      }

      let focus = targetTabId;
      if (!targetTabId) {
        // The pane is still the same shell in the same folder — it just lives in
        // its own tab now, so the project comes with it.
        const previousCount = next.length;
        const created: Tab = {
          id: uid("tab"),
          title: source.project?.name ?? `Terminal ${next.length + 1}`,
          root: moved,
          activeLeaf: moved.id,
          zoomedLeaf: null,
          project: source.project,
        };
        next = [...next, created];
        focus = created.id;
        rememberPaneFocus(created.id, moved.id, moved);
        if (settingsTabOpenRef.current) {
          setSettingsTabIndex((i) => adjustSettingsIndexOnAppend(i, previousCount));
        }
      }

      setTabs(next);
      if (focus) setActiveTabId(focus);
    },
    [rememberPaneFocus],
  );

  const handleDrop = useCallback(
    (drag: DragState) => {
      const target = drag.target;
      if (!target) return;

      if (target.kind === "newTab") {
        moveToTab(drag, null);
        return;
      }
      if (target.kind === "tab") {
        moveToTab(drag, target.tabId);
        return;
      }

      const tab = currentTab();
      if (!tab) return;
      if (target.paneId === drag.leafId) return;

      if (target.zone === "center") {
        updateTab(tab.id, (t) => ({
          ...t,
          root: swapLeaves(t.root, drag.leafId, target.paneId),
          activeLeaf: target.paneId,
        }));
        return;
      }

      const zone = target.zone;
      updateTab(tab.id, (t) => {
        const sourceLeaf = findLeaf(t.root, drag.leafId);
        if (!sourceLeaf) return t;
        const base = removeLeaf(t.root, drag.leafId);
        if (!base || !findLeaf(base, target.paneId)) return t;
        const moved = { ...leaf(drag.term), pinned: sourceLeaf.pinned };
        return {
          ...t,
          root: insertBeside(base, target.paneId, moved, zone),
          activeLeaf: moved.id,
          zoomedLeaf: null,
        };
      });
    },
    [currentTab, moveToTab, updateTab],
  );

  const { drag, startDrag } = useDragPane(handleDrop);

  const onStartDrag = useCallback(
    (e: React.PointerEvent, node: LeafNode) => {
      const meta = terminals.getMeta(node.term);
      activatePane(node.id);
      startDrag(e, {
        leafId: node.id,
        term: node.term,
        label: meta?.title || meta?.shellLabel || "terminal",
      });
    },
    [activatePane, startDrag],
  );

  // ------------------------------------------------------------- project

  /**
   * Move a pane's shell into `path`. Panes with a command running are left
   * alone — the tab changed folders, that is no reason to interrupt a build.
   */
  const cdPane = useCallback(async (term: string, path: string) => {
    // A restored/background terminal may not be mounted yet. In that case,
    // change its spawn parameters instead of sending a command into nowhere.
    if (!terminals.getMeta(term)) {
      const recorded = spawnOpts.current.get(term);
      spawnOpts.current.set(term, {
        cwd: path,
        shell: recorded?.shell ?? shellRef.current,
        command: recorded?.command ?? null,
      });
      return;
    }
    if (await terminals.hasRunningProcess(term)) return;
    // Blank panes keep the welcome duck (like a fresh split); used panes get a
    // normal `cd` in the grid. Quoting is shell-specific (see buildCdCommand).
    terminals.changeDirectory(term, path);
  }, []);

  /**
   * Point a tab at a folder. Opening a project is per-tab: each tab is its own
   * project, the way a Warp window holds several at once.
   */
  const applyProject = useCallback(
    async (path: string, options: { newTab?: boolean; tabId?: string } = {}) => {
      let info: ProjectInfo;
      try {
        info = await projectInfo(path);
      } catch (error) {
        console.error("failed to open project", error);
        setRecents((prev) => prev.filter((p) => p !== path));
        return;
      }

      lastProject.current = info.path;
      setRecents((prev) => pushRecent(prev, info.path));

      if (options.newTab) {
        // Spawning straight into the folder beats spawning then `cd`-ing.
        const term = createTerm({ cwd: info.path });
        const root = leaf(term);
        const tab: Tab = {
          id: uid("tab"),
          title: info.name,
          root,
          activeLeaf: root.id,
          zoomedLeaf: null,
          project: info,
        };
        setTabs([...tabsRef.current, tab]);
        setActiveTabId(tab.id);
        return;
      }

      const tab = options.tabId
        ? tabsRef.current.find((candidate) => candidate.id === options.tabId) ?? null
        : currentTab();
      if (!tab) return;
      setTabs((prev) =>
        prev.map((t) =>
          t.id === tab.id ? { ...t, project: info, title: isAutoTitle(t) ? info.name : t.title } : t,
        ),
      );
      for (const node of leaves(tab.root)) void cdPane(node.term, info.path);
    },
    [cdPane, createTerm, currentTab],
  );

  /** Explorer / CLI asked for this folder — always as a dedicated project tab. */
  const handleLaunchIntent = useCallback(
    (intent: LaunchIntent) => {
      void applyProject(intent.path, { newTab: true });
    },
    [applyProject],
  );

  const openProject = useCallback(
    async (options: { newTab?: boolean; tabId?: string } = {}) => {
      const target = options.tabId
        ? tabsRef.current.find((tab) => tab.id === options.tabId) ?? null
        : currentTab();
      const selected = await openDialog({
        directory: true,
        multiple: false,
        title: options.newTab ? "Choose a folder for the new tab" : "Choose a folder for this tab",
        defaultPath: target?.project?.path ?? lastProject.current ?? undefined,
      });
      if (typeof selected !== "string") return;
      await applyProject(selected, options);
    },
    [applyProject, currentTab],
  );

  /**
   * Re-read the visible project. The branch it shows is whatever `.git/HEAD`
   * says, and the shell in the pane below can change that at any moment — so
   * this runs on a slow timer as well as on the events that obviously matter.
   */
  const refreshProject = useCallback(async (tabId?: string) => {
    const tab = tabId
      ? tabsRef.current.find((candidate) => candidate.id === tabId) ?? null
      : currentTab();
    const path = tab?.project?.path;
    if (!path) return;
    try {
      const info = await projectInfo(path);
      setTabs((prev) => {
        let changed = false;
        const next = prev.map((t) => {
          const current = t.project;
          if (current?.path !== path) return t;
          if (
            current.branch === info.branch &&
            current.name === info.name &&
            current.is_git === info.is_git
          ) {
            return t;
          }
          changed = true;
          return { ...t, project: info };
        });
        // Same array back on a no-op poll: React bails out, and so does the save.
        return changed ? next : prev;
      });
    } catch {
      // The folder can be renamed or unmounted underneath us; keep what we have.
    }
  }, [currentTab]);

  // ----------------------------------------------------------- lifecycle

  useEffect(() => {
    let cancelled = false;
    (async () => {
      // Drawing and spawning do not depend on shell discovery or restored
      // project metadata: null asks the backend for the same default shell.
      terminals.setFontSize(initial.fontSize);
      terminals.setHighlight(initial.highlight);
      terminals.setAgentUi(initial.customAgentUi);
      agentSessions.setFollowupMode(initial.agentFollowupMode);
      agentSessions.setCodexCapacityReply(initial.codexCapacityReply);
      // Keep OpenCode's OpenRouter picker current after app updates, Vite HMR,
      // and manual WebView reloads. OpenCode launches share and await this task.
      void agentSessions.refreshOpenCodeModels();
      terminals.setInputMode(initial.inputMode);
      preloadCompletionSound();
      // Durable storage has been restored into the WebView copy by now, so the
      // saved lists are the ones that survived the last update.
      checklist.init();
      if (!cancelled) setBooted(true);

      try {
        if (!TAURI_RUNTIME) throw new Error("browser preview");
        const list = await listShells();
        if (!cancelled) {
          setShells(list);
          if (!shellRef.current && list.length > 0) {
            setShell(list[0].id);
            shellRef.current = list[0].id;
          }
        }
      } catch (error) {
        if (TAURI_RUNTIME) console.error("failed to list shells", error);
      }

      // Restored tabs carry only a path; fill in the real name and branch.
      const paths = [...new Set(initial.tabs.map((t) => t.project?.path).filter(Boolean))] as string[];
      void Promise.all(
        paths.map(async (path) => {
          try {
            const info = await projectInfo(path);
            if (!cancelled) {
              setTabs((prev) => prev.map((t) => (t.project?.path === path ? { ...t, project: info } : t)));
            }
          } catch {
            // Folder is gone — the tab keeps the name, and opening a new one is
            // the user's move to make.
            if (!cancelled) setRecents((prev) => prev.filter((p) => p !== path));
          }
        }),
      );
    })();
    return () => {
      cancelled = true;
    };
  }, [initial]);

  // The window title follows the tab you are looking at.
  useEffect(() => {
    if (!TAURI_RUNTIME) return;
    void getCurrentWindow().setTitle(project ? `Duckweed — ${project.name}` : "Duckweed");
  }, [project]);

  // Watch only the visible project. Shell edits, checkouts and external tools
  // arrive as one debounced event rather than two permanent polling loops.
  useEffect(() => {
    if (!TAURI_RUNTIME) return;
    void watchProject(project?.path ?? null);
  }, [project?.path]);

  // Keep the branch chip honest on tab switch, focus and watcher notifications.
  useEffect(() => {
    void refreshProject();
    const onFocus = () => void refreshProject();
    window.addEventListener("focus", onFocus);
    let disposed = false;
    let unlisten: (() => void) | undefined;
    if (TAURI_RUNTIME) {
      void listen<string>("project:changed", (event) => {
        if (event.payload === currentTab()?.project?.path) void refreshProject();
      }).then((off) => {
        if (disposed) off();
        else unlisten = off;
      });
    }
    return () => {
      disposed = true;
      window.removeEventListener("focus", onFocus);
      unlisten?.();
    };
  }, [activeTabId, currentTab, refreshProject]);

  // The native window starts hidden so users never see a half-painted webview.
  useEffect(() => {
    if (!booted || !TAURI_RUNTIME) return;
    const frame = requestAnimationFrame(() => void frontendReady());
    return () => cancelAnimationFrame(frame);
  }, [booted]);

  // Cold-start folder from Explorer, plus live handoffs while already running.
  useEffect(() => {
    if (!booted || !TAURI_RUNTIME) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;

    void takeLaunchIntent()
      .then((intent) => {
        if (!disposed && intent?.path) handleLaunchIntent(intent);
      })
      .catch(() => {
        /* browser preview / older builds */
      });

    void listen<LaunchIntent>("launch-intent", (event) => {
      if (event.payload?.path) handleLaunchIntent(event.payload);
    }).then((off) => {
      if (disposed) off();
      else unlisten = off;
    });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [booted, handleLaunchIntent]);

  // Windows-only: folder context menu verbs (tab on by default, window opt-in).
  useEffect(() => {
    if (!TAURI_RUNTIME) return;
    void shellIntegrationStatus()
      .then((status) => {
        if (status && typeof status.tab === "boolean" && typeof status.window === "boolean") {
          setExplorerIntegration(status);
        } else {
          setExplorerIntegration(null);
        }
      })
      .catch(() => setExplorerIntegration(null));
  }, []);

  // A tab with no repo has nothing to review, and a panel that reappeared on
  // the way back would be showing another project's diff.
  useEffect(() => {
    if (!project?.is_git) setChangesOpen(false);
  }, [project?.is_git]);

  // Settings toggle -> module flag used by confirmCloseRunning().
  useEffect(() => {
    setConfirmCloseRunningEnabled(confirmCloseRunningPref);
  }, [confirmCloseRunningPref]);

  // Dialog "Don't show this again" flips the module flag; mirror into React so
  // Settings and localStorage stay honest.
  useEffect(() => {
    return subscribeConfirmClosePref(() => {
      setConfirmCloseRunningPref(isConfirmCloseRunningEnabled());
    });
  }, []);

  const saveWorkspaceRef = useRef<() => void>(() => {});
  saveWorkspaceRef.current = () => {
    if (!booted) return;
    save({
      project: lastProject.current,
      recents,
      fontSize,
      shell,
      highlight,
      completionHighlights,
      completionSoundEnabled,
      tintWorkspaceWithTabColor,
      customAgentUi,
      agentFollowupMode,
      codexCapacityReply,
      autoApproveLockedRequests,
      automaticApproval,
      inputMode,
      confirmCloseRunning: confirmCloseRunningPref,
      toolsOpen,
      toolsWidth,
      tabs,
      activeTabId,
    });
  };

  // Save every committed workspace change, without depending on a clean exit.
  useEffect(() => {
    saveWorkspaceRef.current();
  }, [
    booted,
    project,
    recents,
    fontSize,
    shell,
    highlight,
    completionHighlights,
    completionSoundEnabled,
    tintWorkspaceWithTabColor,
    customAgentUi,
    agentFollowupMode,
    codexCapacityReply,
    autoApproveLockedRequests,
    automaticApproval,
    inputMode,
    confirmCloseRunningPref,
    toolsOpen,
    toolsWidth,
    tabs,
    activeTabId,
  ]);

  useEffect(() => {
    if (!booted) return;
    workspaceRecovery.prune(termIds);
    if (dailyLocked) return;
    for (const termId of termIds) {
      if (workspaceRecovery.get(termId)) terminals.restore(termId, spawnFor(termId));
    }
  }, [booted, dailyLocked, termIdsKey, spawnFor]);

  // A closed tab takes its checklist with it. Deferred to a settled tab list so
  // an intermediate state during a reorder or a close cannot drop a live list.
  useEffect(() => {
    if (!booted) return;
    const id = window.setTimeout(() => checklist.prune(tabs.map((tab) => tab.id)), 800);
    return () => window.clearTimeout(id);
  }, [booted, tabs]);

  // The grid just lost (or got back) horizontal room; the per-pane observers see
  // it, but re-measuring on the next frame keeps the reflow to a single pass.
  useEffect(() => {
    const frame = requestAnimationFrame(() => terminals.refitAll());
    return () => cancelAnimationFrame(frame);
  }, [toolsOpen, toolsWidth]);

  // Keep the OS focus on the terminal the UI considers active.
  const focusKey = activeTab ? `${activeTab.id}:${activeTab.activeLeaf}` : "";
  useEffect(() => {
    const tab = currentTab();
    if (!tab) return;
    const node = findLeaf(tab.root, tab.activeLeaf);
    if (!node) return;
    const id = window.setTimeout(() => terminals.focus(node.term), 0);
    return () => window.clearTimeout(id);
  }, [focusKey, currentTab]);

  useEffect(() => {
    // Flush before background timer throttling can delay an edited draft.
    const checkpoint = () => agentSessions.flushRecovery();
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") checkpoint();
    };
    const cleanup = () => {
      saveWorkspaceRef.current();
      agentSessions.flushRecovery();
      workspaceRecovery.freeze();
      void flushDurableStorage();
      // A document reload must leave native agents and PTYs available to the
      // replacement renderer. The native window owns cleanup on actual exit.
    };
    window.addEventListener("beforeunload", cleanup);
    window.addEventListener("blur", checkpoint);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("beforeunload", cleanup);
      window.removeEventListener("blur", checkpoint);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

  // Warn before quitting if any terminal still has a command running.
  useEffect(() => {
    if (!TAURI_RUNTIME) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void getCurrentWindow()
      .onCloseRequested(async (event) => {
        saveWorkspaceRef.current();
        agentSessions.flushRecovery();
        await flushDurableStorage();
        if (dailyLockedRef.current) {
          const busy = probeActivity();
          if (busy.length > 0) {
            event.preventDefault();
            backgroundExitRequestedRef.current = true;
            await getCurrentWindow().hide();
          }
          return;
        }
        const ids = terminals.allSessionIds();
        if (!(await terminals.anyHasCloseBlockingWork(ids))) return;
        const agent = terminals.runningAgentLabel(ids);
        const ok = await confirmCloseRunning({
          title: "Quit Duckweed?",
          message: agent
            ? `${agent} is still open in a terminal. Quitting ends the session.`
            : "You have processes running in open terminals.",
          confirmLabel: "Yes, quit",
          allowDontShowAgain: true,
        });
        if (!ok) event.preventDefault();
        else {
          saveWorkspaceRef.current();
          agentSessions.flushRecovery();
          await flushDurableStorage();
        }
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [probeActivity]);

  // Each pane has a ResizeObserver, but maximize/fullscreen/DPI changes can land
  // as a single reflow that those observers coalesce away — re-measure everything
  // on the window resize as well, on the next frame so the new layout is settled.
  useEffect(() => {
    let frame = 0;
    const onResize = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => terminals.refitAll());
    };
    window.addEventListener("resize", onResize);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", onResize);
    };
  }, []);

  const applyFontSize = useCallback((size: number) => {
    terminals.setFontSize(size);
    setFontSize(terminals.getFontSize());
  }, []);

  const toggleHighlight = useCallback(() => {
    const next = !terminals.getHighlight();
    terminals.setHighlight(next);
    setHighlight(next);
  }, []);

  const toggleCompletionHighlights = useCallback(() => {
    setCompletionHighlights((prev) => !prev);
  }, []);

  useEffect(() => {
    if (completionHighlights) return;
    for (const timer of completionFlashTimers.current.values()) {
      window.clearTimeout(timer);
    }
    completionFlashTimers.current.clear();
    setCompletionFlashes((previous) => (previous.size === 0 ? previous : new Map()));
  }, [completionHighlights]);

  useEffect(
    () => () => {
      for (const timer of completionFlashTimers.current.values()) {
        window.clearTimeout(timer);
      }
      completionFlashTimers.current.clear();
    },
    [],
  );

  const toggleCompletionSound = useCallback(() => {
    setCompletionSoundEnabled((prev) => !prev);
  }, []);

  const toggleCustomAgentUi = useCallback((agent: AgentId) => {
    setCustomAgentUi((prev) => {
      const next = { ...prev, [agent]: !prev[agent] };
      terminals.setAgentUi(next);
      return next;
    });
  }, []);

  const toggleInputMode = useCallback(() => {
    const next = terminals.getInputMode() === "editor" ? "raw" : "editor";
    terminals.setInputMode(next);
    setInputMode(next);
  }, []);

  // --------------------------------------------------------- tools panel

  const toolsVisible = toolsOpen && !settingsActive;

  const observePorts = useCallback((ports: readonly AppPort[]) => {
    setSharedPortActive(ports.some((port) => port.forward !== null));
  }, []);

  useEffect(() => {
    if (!TAURI_RUNTIME) return;
    let disposed = false;
    const refresh = () => {
      void portsList().then(
        (snapshot) => {
          if (!disposed) observePorts(snapshot.ports);
        },
        () => {
          // Keep the last known state if a scan fails. A public share should
          // not look inactive merely because one background poll was refused.
        },
      );
    };
    refresh();
    const timer = window.setInterval(refresh, 2500);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [observePorts]);

  useEffect(() => {
    if (toolsVisible) {
      setToolsMounted(true);
      return;
    }
    const delay = window.matchMedia("(prefers-reduced-motion: reduce)").matches
      ? 0
      : QUICK_MOTION_MS;
    const timer = window.setTimeout(() => setToolsMounted(false), delay);
    return () => window.clearTimeout(timer);
  }, [toolsVisible]);

  // ---------------------------------------------------- fullscreen switcher

  /**
   * A zoomed pane hides its siblings, so the rail on the right becomes the only
   * way to see — and reach — the terminals that are still running. It carries
   * every tab's panes, not just the visible tab's: switching to another tab's
   * terminal takes its tab with it.
   */
  const zoomedLeafId = activeTab?.zoomedLeaf ?? null;
  const zoomRailVisible = zoomedLeafId !== null && !settingsActive && !dailyLocked;

  useEffect(() => {
    if (zoomRailVisible) {
      setZoomRailMounted(true);
      return;
    }
    const delay = window.matchMedia("(prefers-reduced-motion: reduce)").matches
      ? 0
      : QUICK_MOTION_MS;
    const timer = window.setTimeout(() => setZoomRailMounted(false), delay);
    return () => window.clearTimeout(timer);
  }, [zoomRailVisible]);

  const railEntries = useMemo(
    () =>
      zoomRailMounted ? zoomRailEntries(tabs, activeTabId, (tab) => tabColorHex(tab.color) ?? tabColorHex(tab.group?.color)) : [],
    [activeTabId, tabs, zoomRailMounted],
  );

  /** Hand the window to another terminal, bringing its tab along when needed. */
  const selectZoomTarget = useCallback(
    (entry: ZoomRailEntry) => {
      const target = tabsRef.current.find((tab) => tab.id === entry.tabId);
      if (!target || !findLeaf(target.root, entry.leafId)) return;
      // Only one terminal may own a block selection, and this click moves the
      // keyboard elsewhere. Switching tabs already clears it.
      if (target.id !== activeTabIdRef.current) selectTab(target.id);
      else if (target.activeLeaf !== entry.leafId) terminals.clearAllBlockSelections();
      acknowledgeTerm(entry.termId);
      updateTab(target.id, (tab) => ({
        ...tab,
        activeLeaf: entry.leafId,
        zoomedLeaf: entry.leafId,
      }));
    },
    [acknowledgeTerm, selectTab, updateTab],
  );

  /**
   * Drop a terminal into another slot of its own tab. The terminals move
   * between the panes the layout already has, so the geometry the user set up
   * survives the reorder — and the window follows the terminal it was showing,
   * not the slot that terminal used to sit in.
   */
  const reorderZoomTarget = useCallback(
    (moved: ZoomRailEntry, target: ZoomRailEntry) => {
      if (moved.tabId !== target.tabId || moved.leafId === target.leafId) return;
      updateTab(moved.tabId, (tab) => {
        const root = moveTerminalToSlot(tab.root, moved.leafId, target.leafId);
        if (root === tab.root) return tab;
        const follow = (leafId: string): string => {
          const term = findLeaf(tab.root, leafId)?.term;
          return leaves(root).find((node) => node.term === term)?.id ?? leafId;
        };
        return {
          ...tab,
          root,
          activeLeaf: follow(tab.activeLeaf),
          zoomedLeaf: tab.zoomedLeaf === null ? null : follow(tab.zoomedLeaf),
        };
      });
    },
    [updateTab],
  );

  const toggleZoomTargetPin = useCallback(
    (entry: ZoomRailEntry) => {
      updateTab(entry.tabId, (tab) => ({ ...tab, root: toggleLeafPin(tab.root, entry.leafId) }));
    },
    [updateTab],
  );

  const exitZoom = useCallback(() => {
    const tab = currentTab();
    if (!tab?.zoomedLeaf) return;
    updateTab(tab.id, (current) => ({ ...current, zoomedLeaf: null }));
  }, [currentTab, updateTab]);

  /** Hand a path from the explorer to the prompt of the focused pane. */
  const insertPath = useCallback(
    (path: string) => {
      const tab = currentTab();
      const node = tab ? findLeaf(tab.root, tab.activeLeaf) : null;
      if (!node) return;
      terminals.paste(node.term, /\s/.test(path) ? `"${path}"` : path);
      terminals.focus(node.term);
    },
    [currentTab],
  );

  /** `cd` the focused pane, the same way opening a project moves its panes. */
  const cdActivePane = useCallback(
    (path: string) => {
      const tab = currentTab();
      const node = tab ? findLeaf(tab.root, tab.activeLeaf) : null;
      if (node) void cdPane(node.term, path);
    },
    [cdPane, currentTab],
  );

  /** Open a path in the popup editor; confirm first if another dirty buffer is open. */
  const openExplorerFile = useCallback(
    async (path: string, reveal: EditorReveal | null = null, projectPath?: string) => {
      const targetTab = projectPath
        ? tabsRef.current.find((tab) => tab.project?.path === projectPath) ?? null
        : null;
      if (openFile?.path === path) {
        setOpenFile({ path, reveal });
        if (targetTab && targetTab.id !== activeTabIdRef.current) selectTab(targetTab.id);
        return;
      }
      if (openFile && editorDirtyRef.current) {
        const ok = await confirmCloseRunning({
          title: "Unsaved changes",
          message: "The open file has unsaved edits. Discard them and open another?",
          confirmLabel: "Discard",
        });
        if (!ok) return;
      }
      setOpenFile({ path, reveal });
      if (targetTab && targetTab.id !== activeTabIdRef.current) selectTab(targetTab.id);
    },
    [openFile, selectTab],
  );

  // ----------------------------------------------------------- shortcuts

  const actions = {
    splitPane,
    closePane,
    toggleZoom,
    balancePanes,
    newTab,
    closeTab,
    cycleTab,
    selectTabIndex,
    cyclePane,
    focusDirection,
    openProject,
    applyFontSize,
    toggleHighlight,
    currentTab,
    setPaletteOpen,
    setChangesOpen,
    setToolsOpen,
  };
  const actionsRef = useRef(actions);
  actionsRef.current = actions;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const a = actionsRef.current;
      const tab = a.currentTab();
      const activeLeaf = tab?.activeLeaf ?? null;
      const activeTerm = tab && activeLeaf ? (findLeaf(tab.root, activeLeaf)?.term ?? null) : null;
      const ctrl = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();

      const take = () => {
        e.preventDefault();
        e.stopPropagation();
      };

      // OS window fullscreen. Pane zoom is Ctrl+Shift+Z. Handle this before
      // the daily lockout swallows keys, and keep it out of the terminal.
      if (isFullscreenHotkey(e)) {
        void toggleFullscreen();
        return take();
      }

      if (dailyLockedRef.current) {
        const lockoutControl =
          e.target instanceof Element && e.target.closest(".daily-lockout");
        if (lockoutControl) return;
        return take();
      }

      // Zoom and tab selection go by physical key so they survive non-US layouts.
      if (ctrl) {
        if (e.code === "Equal" || e.code === "NumpadAdd") {
          a.applyFontSize(terminals.getFontSize() + 1);
          return take();
        }
        if (e.code === "Minus" || e.code === "NumpadSubtract") {
          a.applyFontSize(terminals.getFontSize() - 1);
          return take();
        }
        if (e.code === "Digit0" || e.code === "Numpad0") {
          a.applyFontSize(DEFAULT_FONT_SIZE);
          return take();
        }
        if (!e.shiftKey && /^Digit[1-9]$/.test(e.code)) {
          a.selectTabIndex(Number(e.code.slice(5)) - 1);
          return take();
        }
        if (e.shiftKey && (e.code === "BracketRight" || e.code === "BracketLeft")) {
          a.cyclePane(e.code === "BracketRight" ? 1 : -1);
          return take();
        }
        if (e.key === "Tab") {
          a.cycleTab(e.shiftKey ? -1 : 1);
          return take();
        }
      }

      // Plain Ctrl+V. Left alone, xterm swallows it: it turns the key into a
      // literal ^V for the shell and cancels the event, so the webview's own
      // paste never runs. That is what breaks dictation tools like OpenFlow,
      // which put the transcription on the clipboard and synthesise a Ctrl+V
      // into whatever window is focused — the keystroke lands, nothing appears.
      // So keep the key away from xterm, but do not call preventDefault: the
      // native paste is exactly what we want. It is also the only way to read
      // the clipboard synchronously — those tools put the user's previous
      // clipboard back a couple of hundred milliseconds later, which an async
      // navigator.clipboard read can easily lose the race to.
      // Plain Ctrl+V. Prefer the command editor (or raw grid) of the active pane.
      // Left alone, xterm swallows Ctrl+V into a literal ^V for the shell.
      if (ctrl && !e.shiftKey && !e.altKey && key === "v" && !isTextField(e.target)) {
        if (activeTerm) terminals.focus(activeTerm);
        e.stopPropagation();
        return;
      }

      // C + modifier: copy vs clear/interrupt/close agent UI.
      // macOS: Cmd+C copies, Ctrl+C is terminal control. Elsewhere Ctrl+C does
      // both (copy when there is a selection). Without this split, focus-on-
      // xterm after a drag turns every C-chord into \x03 on Windows, and Cmd+C
      // would wipe drafts on macOS.
      if (key === "c" && !e.shiftKey && !e.altKey) {
        const field = isTextField(e.target)
          ? (e.target as HTMLInputElement | HTMLTextAreaElement)
          : null;
        const fieldHasSelection =
          field !== null &&
          field.selectionStart !== null &&
          field.selectionEnd !== null &&
          field.selectionStart !== field.selectionEnd;
        const fieldHasText = field !== null && field.value.length > 0;
        const pageSelection = window.getSelection()?.toString() ?? "";
        const pageHasSelection = Boolean(pageSelection && /\S/.test(pageSelection));
        const termSelection = activeTerm ? terminals.selection(activeTerm) : "";
        const hasCopyable =
          fieldHasSelection ||
          pageHasSelection ||
          Boolean(termSelection && /\S/.test(termSelection));
        const action = cKeyAction(e, hasCopyable);

        if (action === "copy") {
          if (fieldHasSelection || pageHasSelection) return;
          if (activeTerm && termSelection) {
            void navigator.clipboard.writeText(termSelection);
            return take();
          }
          return;
        }

        if (action === "control") {
          // Empty composer Ctrl+C exits the custom agent UI (Claude/Grok arm a
          // quick second press first). With draft text, the field clears
          // instead — same gesture as the shell editor.
          if (
            activeTerm &&
            !fieldHasSelection &&
            !pageHasSelection &&
            !fieldHasText &&
            terminals.requestCloseAgentUi(activeTerm)
          ) {
            return take();
          }
          // Focused field owns clear/interrupt. With a grid selection, do not
          // copy or consume: on Apple Ctrl+C is always control (interrupt), and
          // non-Apple already chose "copy" above when selection was copyable.
          if (field) return;
        }
      }

      if (ctrl && e.shiftKey) {
        switch (key) {
          case "d":
            if (activeLeaf) a.splitPane(activeLeaf, "right");
            return take();
          case "e":
            if (activeLeaf) a.splitPane(activeLeaf, "bottom");
            return take();
          case "w":
            if (activeLeaf) void a.closePane(activeLeaf);
            return take();
          case "z":
            if (activeLeaf) a.toggleZoom(activeLeaf);
            return take();
          case "b":
            a.balancePanes();
            return take();
          case "t":
            // Empty tabs without a folder can't run commands — don't spawn more.
            if (tab?.project) a.newTab(null);
            return take();
          case "q":
            if (tab) void a.closeTab(tab.id);
            return take();
          case "o":
            void a.openProject();
            return take();
          case "p":
            a.setPaletteOpen(true);
            return take();
          case "g":
            // Only a repo has changes to review; in anything else the key does
            // nothing rather than opening an empty panel.
            if (tab?.project?.is_git) a.setChangesOpen((open) => !open);
            return take();
          case "x":
            a.setToolsOpen((open) => !open);
            return take();
          case "f":
            if (activeLeaf) bus.emit("pane:search", { leafId: activeLeaf });
            return take();
          case "k":
            if (activeTerm) terminals.clear(activeTerm);
            return take();
          case "h":
            a.toggleHighlight();
            return take();
          case "c": {
            if (!activeTerm) return;
            const text = terminals.selection(activeTerm);
            if (text) void navigator.clipboard.writeText(text);
            return take();
          }
          case "v": {
            if (!activeTerm) return;
            void navigator.clipboard.readText().then((text) => {
              if (text) terminals.paste(activeTerm, text);
            });
            return take();
          }
          default:
            break;
        }
      }

      if (e.altKey && !ctrl) {
        const map: Record<string, "left" | "right" | "up" | "down"> = {
          arrowleft: "left",
          arrowright: "right",
          arrowup: "up",
          arrowdown: "down",
        };
        const direction = map[key];
        if (direction) {
          a.focusDirection(direction);
          return take();
        }
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  // A paste nobody claimed — the keystroke arrived while the focus sat on the
  // tab strip, a pane header or the body, so it never reached a terminal. xterm
  // stops propagation on the pastes it does handle, so anything that gets this
  // far belongs to the active terminal by default.
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (isTextField(e.target)) return;
      const text = e.clipboardData?.getData("text/plain");
      if (!text) return;
      const tab = actionsRef.current.currentTab();
      const node = tab ? findLeaf(tab.root, tab.activeLeaf) : null;
      if (!node) return;
      e.preventDefault();
      terminals.paste(node.term, text);
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, []);

  // ------------------------------------------------------------- palette

  const paletteActions = useMemo<PaletteAction[]>(() => {
    const tab = tabs.find((t) => t.id === activeTabId);
    const activeLeaf = tab?.activeLeaf ?? null;
    const actions: PaletteAction[] = [
      {
        id: "project.open",
        group: "Project",
        title: "Open project folder in this tab…",
        subtitle: "Each tab has its own project",
        hint: "Ctrl+Shift+O",
        run: () => void openProject(),
      },
      {
        id: "project.open.tab",
        group: "Project",
        title: "Open project folder in a new tab…",
        run: () => void openProject({ newTab: true }),
      },
      ...(project?.is_git
        ? [
            {
              id: "git.changes",
              group: "Git",
              title: "Review uncommitted changes",
              subtitle: changes.stats
                ? `${changes.stats.files} file${changes.stats.files === 1 ? "" : "s"} · +${changes.stats.insertions} −${changes.stats.deletions}`
                : project.path,
              hint: "Ctrl+Shift+G",
              run: () => setChangesOpen(true),
            },
          ]
        : []),
      ...(project
        ? [{ id: "tab.new", group: "Tab", title: "New tab", hint: "Ctrl+Shift+T", run: () => newTab(null) }]
        : []),
      {
        id: "tab.close",
        group: "Tab",
        title: "Close tab",
        hint: "Ctrl+Shift+Q",
        run: () => {
          if (tab) void closeTab(tab.id);
        },
      },
      {
        id: "pane.right",
        group: "Pane",
        title: "Split right",
        hint: "Ctrl+Shift+D",
        run: () => activeLeaf && splitPane(activeLeaf, "right"),
      },
      {
        id: "pane.down",
        group: "Pane",
        title: "Split down",
        hint: "Ctrl+Shift+E",
        run: () => activeLeaf && splitPane(activeLeaf, "bottom"),
      },
      {
        id: "pane.left",
        group: "Pane",
        title: "Split left",
        run: () => activeLeaf && splitPane(activeLeaf, "left"),
      },
      {
        id: "pane.up",
        group: "Pane",
        title: "Split up",
        run: () => activeLeaf && splitPane(activeLeaf, "top"),
      },
      {
        id: "pane.zoom",
        group: "Pane",
        title: "Toggle pane zoom",
        hint: "Ctrl+Shift+Z",
        run: () => activeLeaf && toggleZoom(activeLeaf),
      },
      {
        id: "pane.balance",
        group: "Pane",
        title: "Even out panes",
        hint: "Ctrl+Shift+B",
        run: balancePanes,
      },
      {
        id: "pane.close",
        group: "Pane",
        title: "Close pane",
        hint: "Ctrl+Shift+W",
        run: () => {
          if (activeLeaf) void closePane(activeLeaf);
        },
      },
      {
        id: "pane.search",
        group: "Pane",
        title: "Find in terminal",
        hint: "Ctrl+Shift+F",
        run: () => activeLeaf && bus.emit("pane:search", { leafId: activeLeaf }),
      },
      {
        id: "view.tools",
        group: "View",
        title: toolsOpen ? "Hide the tools panel" : "Show the tools panel",
        subtitle: "Project explorer beside the grid",
        hint: "Ctrl+Shift+X",
        run: () => setToolsOpen((open) => !open),
      },
      {
        id: "view.fullscreen",
        group: "View",
        title: "Toggle fullscreen",
        hint: "F11",
        run: () => void toggleFullscreen(),
      },
      {
        id: "view.font.up",
        group: "View",
        title: "Increase font size",
        hint: "Ctrl+=",
        run: () => applyFontSize(terminals.getFontSize() + 1),
      },
      {
        id: "view.font.down",
        group: "View",
        title: "Decrease font size",
        hint: "Ctrl+-",
        run: () => applyFontSize(terminals.getFontSize() - 1),
      },
      {
        id: "view.font.reset",
        group: "View",
        title: "Reset font size",
        hint: "Ctrl+0",
        run: () => applyFontSize(DEFAULT_FONT_SIZE),
      },
      {
        id: "app.update",
        group: "App",
        title: "Check for updates",
        subtitle: `${updater.channel === "testing" ? "Beta" : "Stable"} channel${updater.version ? ` · v${updater.version}` : ""}`,
        run: updater.check,
      },
      {
        id: "view.inputmode",
        group: "View",
        title:
          inputMode === "editor"
            ? "Use the raw terminal for input"
            : "Use the command editor for input",
        subtitle:
          inputMode === "editor"
            ? "Type straight into the grid, like a conventional terminal"
            : "Compose commands in a text field below the grid (Warp-style)",
        run: toggleInputMode,
      },
      {
        id: "view.highlight",
        group: "View",
        title: highlight ? "Turn off syntax highlighting" : "Turn on syntax highlighting",
        subtitle: "Colours output that arrives with no colour of its own",
        hint: "Ctrl+Shift+H",
        run: toggleHighlight,
      },
    ];

    for (const agent of AGENT_IDS) {
      actions.push({
        id: `view.agentui.${agent}`,
        group: "View",
        title: `Turn ${customAgentUi[agent] ? "off" : "on"} Custom Agent UI for ${AGENTS[agent].label}`,
        subtitle: "Applies to new sessions; current sessions keep running",
        run: () => toggleCustomAgentUi(agent),
      });
    }

    for (const info of shells) {
      actions.push({
        id: `shell.default.${info.id}`,
        group: "Shell",
        title: `Use ${info.label} for new terminals`,
        subtitle: info.program,
        run: () => {
          setShell(info.id);
          shellRef.current = info.id;
        },
      });
      if (project) {
        actions.push({
          id: `shell.tab.${info.id}`,
          group: "Shell",
          title: `New tab with ${info.label}`,
          run: () => newTab(info.id),
        });
      }
    }

    for (const path of recents) {
      actions.push({
        id: `recent.${path}`,
        group: "Recent",
        title: basename(path),
        subtitle: path,
        run: () => void applyProject(path),
      });
      actions.push({
        id: `recent.tab.${path}`,
        group: "Recent",
        title: `${basename(path)} in a new tab`,
        subtitle: path,
        run: () => void applyProject(path, { newTab: true }),
      });
    }

    tabs.forEach((t, i) => {
      actions.push({
        id: `goto.tab.${t.id}`,
        group: "Go to",
        title: `Tab: ${t.title}`,
        hint: i < 9 ? `Ctrl+${i + 1}` : undefined,
        run: () => selectTab(t.id),
      });
    });

    if (tab) {
      for (const node of leaves(tab.root)) {
        const meta = terminals.getMeta(node.term);
        actions.push({
          id: `goto.pane.${node.id}`,
          group: "Go to",
          title: `Pane: ${meta?.title || meta?.shellLabel || "terminal"}`,
          subtitle: meta?.cwd ?? undefined,
          run: () => activatePane(node.id),
        });
      }
    }

    return actions;
  }, [
    activatePane,
    activeTabId,
    applyFontSize,
    applyProject,
    balancePanes,
    changes.stats,
    closePane,
    closeTab,
    customAgentUi,
    highlight,
    inputMode,
    newTab,
    openProject,
    recents,
    shells,
    splitPane,
    tabs,
    toggleCustomAgentUi,
    toggleHighlight,
    toggleInputMode,
    toggleZoom,
    toolsOpen,
    updater.channel,
    updater.check,
    updater.version,
  ]);

  // --------------------------------------------------------------- render

  const paneCounts = useMemo(
    () => Object.fromEntries(tabs.map((t) => [t.id, leaves(t.root).length])),
    [tabs],
  );
  const workingAgentTabIds = useMemo(
    () =>
      new Set(
        tabs
          .filter((tab) =>
            leaves(tab.root).some((node) => workingAgentTermIds.has(node.term)),
          )
          .map((tab) => tab.id),
      ),
    [tabs, workingAgentTermIds],
  );
  const agentTargets = useMemo<AgentTarget[]>(() => {
    if (!activeTab) return [];
    return leaves(activeTab.root).flatMap((node, index) => {
      if (!workingAgentTermIds.has(node.term)) return [];
      const session = agentSessions.get(node.term);
      const meta = terminals.getMeta(node.term);
      const rawLabel = session?.label ?? meta?.agent ?? "Agent";
      const label = rawLabel.charAt(0).toUpperCase() + rawLabel.slice(1);
      return [
        {
          termId: node.term,
          label,
          detail: meta?.title || `Pane ${index + 1}`,
        },
      ];
    });
  }, [activeTab, workingAgentTermIds]);
  const unreadCounts = useMemo(
    () =>
      Object.fromEntries(
        tabs.map((tab) => [
          tab.id,
          leaves(tab.root).filter((node) => unreadTermIds.has(node.term)).length,
        ]),
      ),
    [tabs, unreadTermIds],
  );
  const exitedTabIds = new Set(tabs.filter((tab) =>
    leaves(tab.root).some((node) => exitedTermIds.has(node.term) &&
      (unreadTermIds.has(node.term) || completionFlashes.has(node.term))),
  ).map((tab) => tab.id));
  const completionReviewFlashes = useMemo(
    () =>
      Object.fromEntries(
        tabs.flatMap((tab) => {
          const flash = leaves(tab.root)
            .map((node) => completionFlashes.get(node.term))
            .filter((candidate): candidate is CompletionFlash => candidate?.kind === "review")
            .sort((a, b) => b.key - a.key)[0];
          return flash ? [[tab.id, flash.key]] : [];
        }),
      ),
    [completionFlashes, tabs],
  );

  const browseActiveProject = useCallback(() => {
    const tab = currentTab();
    if (tab) void openProject({ tabId: tab.id });
  }, [currentTab, openProject]);
  const pickActiveProject = useCallback(
    (path: string) => {
      const tab = currentTab();
      if (tab) void applyProject(path, { tabId: tab.id });
    },
    [applyProject, currentTab],
  );
  const getCurrentLayoutDraft = useCallback((): LayoutDraft | null => {
    const tab = currentTab();
    if (!tab) return null;
    return {
      name: `${tab.title} layout`,
      root: captureLayout(tab.root, (term) => {
        const meta = terminals.getMeta(term);
        if (meta?.agent) return meta.agent;
        const history = terminals.localHistory(term);
        return history.length > 0 ? history[history.length - 1] : "";
      }),
    };
  }, [currentTab]);
  const openLayoutTemplate = useCallback(
    async (layout: LayoutTemplate) => {
      const source = currentTab();
      if (!source?.project) return;
      const termsToReplace = leaves(source.root).map((node) => node.term);
      const hasRunningProcesses = await terminals.anyHasCloseBlockingWork(termsToReplace);
      const ok = await confirmCloseRunning({
        title: "Replace current layout?",
        message: hasRunningProcesses
          ? `This will replace every pane in "${source.title}" and end any running processes. The tab name and folder will stay the same.`
          : `This will replace every pane in "${source.title}". The tab name and folder will stay the same.`,
        confirmLabel: "Yes, replace",
      });
      if (!ok) return;

      const latest = currentTab();
      if (!latest?.project || latest.id !== source.id) return;
      const root = instantiateLayout(layout.root, (command) =>
        leaf(createTerm({ cwd: latest.project?.path ?? null, command })),
      );
      const first = leaves(root)[0];
      for (const node of leaves(latest.root)) {
        releaseTerm(node.term);
      }
      updateTab(latest.id, (tab) => ({
        ...tab,
        root,
        activeLeaf: first.id,
        zoomedLeaf: null,
      }));
    },
    [createTerm, currentTab, releaseTerm, updateTab],
  );
  const splitAt = useCallback(
    (leafId: string, zone: "right" | "bottom") => splitPane(leafId, zone),
    [splitPane],
  );
  const closePaneById = useCallback((id: string) => void closePane(id), [closePane]);

  const shared = useMemo<PaneTreeShared>(
    () => ({
      activeLeaf: activeTab?.activeLeaf ?? "",
      drag,
      spawnFor,
      highlight,
      // Tracking still runs; the setting only hides the rose chrome.
      unreadTerms: completionHighlights ? unreadTermIds : NO_UNREAD_TERMS,
      completionFlashes: completionHighlights ? completionFlashes : NO_COMPLETION_FLASHES,
      paneMotion,
      project,
      recents,
      onBrowseProject: browseActiveProject,
      onPickProject: pickActiveProject,
      zoomedLeaf: activeTab?.zoomedLeaf ?? null,
      onActivate: activatePane,
      onReview: acknowledgeTerm,
      onPaneMotionEnd: finishPaneMotion,
      onSplit: splitAt,
      onClose: closePaneById,
      onToggleZoom: toggleZoom,
      agentTargets,
      highlightedAgentTermId,
      onAgentTargetHover: setHighlightedAgentTermId,
      scheduledSends,
      timedSends,
      onScheduleSend: scheduleSend,
      onCancelSchedule: cancelSchedule,
      onScheduleTimedSend: scheduleTimedSend,
      onCancelTimedSend: cancelTimedSend,
      onBeforeSubmit: beforeScheduledSubmit,
      onStartDrag,
      onResize: resizeSplitSizes,
    }),
    [
      activeTab?.activeLeaf,
      activeTab?.zoomedLeaf,
      acknowledgeTerm,
      agentTargets,
      highlightedAgentTermId,
      activatePane,
      beforeScheduledSubmit,
      browseActiveProject,
      cancelSchedule,
      cancelTimedSend,
      closePaneById,
      completionFlashes,
      finishPaneMotion,
      paneMotion,
      completionHighlights,
      drag,
      highlight,
      onStartDrag,
      pickActiveProject,
      project,
      recents,
      resizeSplitSizes,
      scheduleSend,
      scheduleTimedSend,
      scheduledSends,
      timedSends,
      spawnFor,
      splitAt,
      toggleZoom,
      unreadTermIds,
    ],
  );

  const tabProjects = useMemo(
    () => ({
      recents,
      setFor: (tabId: string, path: string) => void applyProject(path, { tabId }),
      browseFor: (tabId: string) => void openProject({ tabId }),
    }),
    [applyProject, openProject, recents],
  );

  const zoomedNode =
    activeTab?.zoomedLeaf ? findLeaf(activeTab.root, activeTab.zoomedLeaf) : null;
  const activeTerm = activeTab ? (findLeaf(activeTab.root, activeTab.activeLeaf)?.term ?? null) : null;
  const activeWindowColor =
    tintWorkspaceWithTabColor && !settingsActive && !dailyLocked
      ? tabColorHex(activeTab?.color) ?? tabColorHex(activeTab?.group?.color)
      : null;

  useEffect(() => {
    const create = (event: Event) => {
      const detail = (event as CustomEvent<{
        projectId: string;
        command: string;
        terminalId?: string | null;
        deviceId?: string | null;
      }>).detail;
      const openSplit = (attempt = 0) => {
        const source = tabsRef.current.find((tab) => tab.id === detail.projectId);
        if (!source?.project) return;
        const term = splitPane(source.activeLeaf, "right", {
          tabId: source.id,
          cwd: source.project.path,
          command: detail.command.trim() || null,
          termId: detail.terminalId ?? null,
          immediate: true,
          // A phone asked for a visible split, so leave pane fullscreen mode.
          revealSplit: true,
        });
        if (!term && paneMotionRef.current && attempt < 3) {
          window.setTimeout(() => openSplit(attempt + 1), PANE_MOTION_MS + 100);
          return;
        }
        if (term) {
          if (detail.deviceId) {
            mobileFocusedTerminalsRef.current.set(detail.deviceId, term);
          }
          selectTab(source.id);
          window.dispatchEvent(new Event("duckweed:mobile-workspace-refresh"));
        }
      };
      openSplit();
    };
    const close = (event: Event) => {
      const terminalId = (event as CustomEvent<{ terminalId: string }>).detail.terminalId;
      const owner = tabsRef.current.find((tab) => leaves(tab.root).some((node) => node.term === terminalId));
      const leaf = owner && leaves(owner.root).find((node) => node.term === terminalId);
      if (owner && leaf) void closePane(leaf.id, { tabId: owner.id });
    };
    window.addEventListener("duckweed:mobile-create-terminal", create);
    window.addEventListener("duckweed:mobile-close-terminal", close);
    return () => {
      window.removeEventListener("duckweed:mobile-create-terminal", create);
      window.removeEventListener("duckweed:mobile-close-terminal", close);
    };
  }, [closePane, selectTab, splitPane]);

  return (
    <div
      className={`app${activeWindowColor ? " has-tab-color" : ""}${
        dailyLocked ? " is-daily-locked" : ""
      }`}
      style={
        activeWindowColor
          ? ({ "--active-tab-color": activeWindowColor } as CSSProperties)
          : undefined
      }
    >
      <TitleBar
        settingsActive={settingsActive}
        onOpenSettings={openSettings}
        toolsOpen={toolsOpen}
        toolsActive={openChecklistItems > 0 || powerScheduleActive || sharedPortActive}
        onToggleTools={() => setToolsOpen((open) => !open)}
        locked={dailyLocked}
      >
        <TabStrip
          tabs={tabs}
          activeTabId={activeTabId}
          paneCounts={paneCounts}
          workingTabIds={workingAgentTabIds}
          unreadCounts={unreadCounts}
          exitedTabIds={exitedTabIds}
          completionReviewFlashes={completionReviewFlashes}
          completionHighlights={completionHighlights}
          drag={drag}
          projects={tabProjects}
          allowNewTab={!!project}
          onSelect={selectTab}
          onClose={(id) => void closeTab(id)}
          onCloseOthers={(id) => void closeOtherTabs(id)}
          onNew={newTab}
          onReorder={reorderTabs}
          onRename={(id, title) => updateTab(id, (t) => ({ ...t, title }))}
          onPin={pinTab}
          onColor={colorTab}
          onIcon={iconTab}
          onGroup={(ids, group) => setTabs((prev) => assignTabGroup(prev, ids, group))}
          onUpdateGroup={(id, patch) => setTabs((prev) => updateTabGroup(prev, id, patch))}
          settingsOpen={settingsTabOpen}
          settingsActive={settingsActive}
          settingsIndex={settingsTabIndex}
          onSelectSettings={openSettings}
          onCloseSettings={closeSettings}
        />
      </TitleBar>

      {/* The dock shares the row with the grid rather than covering it, so a
          folder can be read while a command is still running. */}
      <div className="workbench">
        {toolsMounted && (
          <div
            className={`tools-motion${toolsVisible ? " is-open" : ""}`}
            style={{ "--tools-width": `${toolsWidth}px` } as CSSProperties}
            aria-hidden={!toolsVisible}
          >
            <ToolsPanel
              project={project}
              tabId={activeTab?.id ?? null}
              tabTitle={activeTab?.title ?? ""}
              width={toolsWidth}
              onWidth={setToolsWidth}
              onClose={() => setToolsOpen(false)}
              onInsertPath={insertPath}
              onOpenFolder={cdActivePane}
              onBrowseProject={browseActiveProject}
              onOpenFile={(path) => void openExplorerFile(path)}
              searchProjects={searchProjects}
              onOpenSearchResult={(projectPath, path, reveal) =>
                void openExplorerFile(path, reveal, projectPath)
              }
              getCurrentLayoutDraft={getCurrentLayoutDraft}
              onOpenLayout={openLayoutTemplate}
              stats={toolStats}
              ownerNames={portOwnerNames}
              onPortsSnapshot={observePorts}
              section={toolsSection}
              onSection={setToolsSection}
            />
          </div>
        )}

        <main className="workspace">
          {/* Keep Settings mounted while its tab exists so scroll position is
              preserved natively when switching to a terminal tab and back. */}
          {settingsTabOpen && (
            <div
              className={`settings-host${settingsActive ? " is-active" : ""}`}
              aria-hidden={!settingsActive}
            >
              <SettingsMenu
                active={settingsActive}
                fontSize={fontSize}
                inputMode={inputMode}
                highlight={highlight}
                completionHighlights={completionHighlights}
                completionSoundEnabled={completionSoundEnabled}
                tintWorkspaceWithTabColor={tintWorkspaceWithTabColor}
                wellbeingEnabled={dailyUsage.state.enabled}
                dailyLimitMinutes={dailyUsage.state.limitMinutes}
                dailyUsedMs={dailyUsage.state.usedMs}
                openAgentCount={openAgentCount}
                customAgentUi={customAgentUi}
                agentFollowupMode={agentFollowupMode}
                codexCapacityReply={codexCapacityReply}
                autoApproveLockedRequests={autoApproveLockedRequests}
                automaticApproval={automaticApproval}
                confirmCloseRunning={confirmCloseRunningPref}
                explorerIntegration={explorerIntegration}
                shell={shell}
                shells={shells}
                updateLabel={`${updater.channel === "testing" ? "Beta" : "Stable"}${updater.version ? ` · v${updater.version}` : ""}`}
                updateChannel={updater.channel}
                onFontSize={applyFontSize}
                onToggleInputMode={toggleInputMode}
                onToggleHighlight={toggleHighlight}
                onToggleCompletionHighlights={toggleCompletionHighlights}
                onToggleCompletionSound={toggleCompletionSound}
                onToggleTintWorkspaceWithTabColor={() =>
                  setTintWorkspaceWithTabColor((enabled) => !enabled)
                }
                onToggleWellbeing={() =>
                  dailyUsage.setEnabled(!dailyUsage.state.enabled)
                }
                onDailyLimitMinutes={dailyUsage.setLimitMinutes}
                onToggleCustomAgentUi={toggleCustomAgentUi}
                onAgentFollowupMode={(mode) => {
                  agentSessions.setFollowupMode(mode);
                  setAgentFollowupMode(mode);
                }}
                onAutoApproveLockedRequests={setAutoApproveLockedRequests}
                onAutomaticApproval={(setting) => {
                  automaticApprovalRef.current = setting;
                  setAutomaticApproval(setting);
                }}
                onCodexCapacityReply={(settings) => {
                  agentSessions.setCodexCapacityReply(settings);
                  setCodexCapacityReply(settings);
                }}
                onToggleConfirmCloseRunning={() =>
                  setConfirmCloseRunningPref((prev) => !prev)
                }
                onToggleExplorerTab={() => {
                  if (explorerIntegration === null) return;
                  void shellIntegrationSet("tab", !explorerIntegration.tab)
                    .then((status) => setExplorerIntegration(status))
                    .catch((error) => console.error("shell integration", error));
                }}
                onToggleExplorerWindow={() => {
                  if (explorerIntegration === null) return;
                  void shellIntegrationSet("window", !explorerIntegration.window)
                    .then((status) => setExplorerIntegration(status))
                    .catch((error) => console.error("shell integration", error));
                }}
                onResetSuggestions={() =>
                  confirmCloseRunning({
                    title: "Reset suggestions?",
                    message:
                      "Duckweed will forget every command it learned. Ghost suggestions start fresh. This can't be undone.",
                    confirmLabel: "Reset",
                  }).then((ok) => {
                    if (ok) {
                      commandHistory.clear();
                      // Unlearning table is the other half of ghost ranking —
                      // leave it and suppressed commands stay invisible forever.
                      suggestFeedback.clear();
                    }
                    return ok;
                  })
                }
                onShell={(shellId) => {
                  setShell(shellId);
                  shellRef.current = shellId;
                }}
                onCheckUpdates={updater.check}
              />
            </div>
          )}
          {!settingsActive &&
            workbenchStartedRef.current &&
            (!booted ? (
              <div className="booting">starting shell…</div>
            ) : zoomedNode && activeTab ? (
              <PaneTree node={zoomedNode} shared={shared} />
            ) : activeTab ? (
              <PaneTree node={activeTab.root} shared={shared} />
            ) : null)}
        </main>

        {/* The switcher only exists while a pane is zoomed: it stands in for the
            splits that fullscreen just hid. */}
        {zoomRailMounted && (
          <div
            className={`zoom-rail-motion${zoomRailVisible ? " is-open" : ""}`}
            aria-hidden={!zoomRailVisible}
          >
            <ZoomRail
              entries={railEntries}
              zoomedLeaf={zoomedLeafId}
              workingTerms={workingAgentTermIds}
              unreadTerms={completionHighlights ? unreadTermIds : NO_UNREAD_TERMS}
              onSelect={selectZoomTarget}
              onReorder={reorderZoomTarget}
              onTogglePin={toggleZoomTargetPin}
              onExit={exitZoom}
            />
          </div>
        )}
      </div>

      <StatusBar
        project={project}
        paneCount={activeTab ? leaves(activeTab.root).length : 0}
        tabCount={tabs.length}
        activeTerm={activeTerm}
        fontSize={fontSize}
        onFontSize={applyFontSize}
        updater={updater}
        changes={changes.stats}
        onOpenChanges={() => setChangesOpen(true)}
        onProjectRefresh={() => void refreshProject(activeTab?.id)}
      />

      {dailyLocked && (
        <DailyLimitLockout
          limitMinutes={dailyUsage.state.limitMinutes}
          busy={lockoutBusy}
          onBackground={continueLockedInBackground}
          onClose={closeLockedApp}
        />
      )}

      {drag && (
        <div className="drag-ghost">
          <span className="pane-grip" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          {drag.label}
        </div>
      )}

      {paletteOpen && <CommandPalette actions={paletteActions} onClose={() => setPaletteOpen(false)} />}

      {changesOpen && project?.is_git && (
        <ChangesPanel
          key={project.path}
          project={project}
          onClose={() => {
            setChangesOpen(false);
            // Whatever happened in there — a commit, a discard — the chip is
            // one poll behind until it re-reads.
            changes.refresh();
          }}
        />
      )}

      {openFile && (
        <FileEditor
          key={openFile.path}
          path={openFile.path}
          reveal={openFile.reveal}
          onClose={() => setOpenFile(null)}
          onDirtyChange={(dirty) => {
            editorDirtyRef.current = dirty;
          }}
        />
      )}

      {updater.dialogOpen && <UpdateDialog updater={updater} />}
      {/* Floats over the grid so an armed watch can be called off from
          anywhere, not only from the panel that armed it. */}
      <PowerWatchBanner />
      <ConfirmCloseDialog />
    </div>
  );
}
