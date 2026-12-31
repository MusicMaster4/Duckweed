import { startMobilePromptSync } from "./lib/mobilePromptSync";
import { mobileAgentExperience, mobileExperienceOlderItems } from "./lib/mobileExperience";
import * as mobileAgentHistory from "./lib/agents/history";
import {
  MOBILE_QUICK_TERMINAL_PROJECT_ID, mobileProjectId, mobileProjectIdForPath, mobileProjects, withRecentMobileProjects,
} from "./lib/mobileProjects";
import { mobileInputRoute, type MobileInput } from "./lib/mobileInput";
import { mobileSlashCommands } from "./lib/mobileWorkspace";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { exit } from "@tauri-apps/plugin-process";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";

import { ProjectEditor } from "./components/ProjectEditor";
import { useProjectAppearance } from "./hooks/useProjectAppearance";
import { ProjectHome } from "./components/ProjectHome";
import { uniqueProjectPaths } from "./lib/recentProjects";
import { useInbox } from "./hooks/useInbox";
import { useThreadSleep } from "./hooks/useThreadSleep";
import { useUnusedThreadCleanup } from "./hooks/useUnusedThreadCleanup";
import { useThreadNaming } from "./hooks/useThreadNaming";
import { Onboarding } from "./components/onboarding/Onboarding";
import { Tour } from "./components/onboarding/Tour";
import { readOnboarding, saveOnboarding } from "./lib/onboarding";
import { isAutoTitle } from "./lib/autoThreadNames";
import {
  DEFAULT_SLEEP_IDLE_MINUTES,
  DEFAULT_SLEEP_IDLE_THREADS,
  shouldRestoreAtBoot,
  sleepIdleMinutes as sleepIdleMinutesSetting,
} from "./lib/threadSleep";
import { DEFAULT_UNUSED_THREAD_DAYS, unusedThreadDays as unusedThreadDaysSetting } from "./lib/unusedThreads";
import {
  DEFAULT_INBOX_REVIEW_MINUTES, inboxNavigation, inboxReviewMinutes as inboxReviewMinutesSetting,
  inboxTransition, nextInboxThread, type InboxProcess,
} from "./lib/inbox";
import { minimizeThread } from "./lib/minimizeThread";
import { ThreadHeader } from "./components/ThreadHeader";
import { WorkspaceAgentMap } from "./components/agent/subagents/WorkspaceAgentMap";
import { ThreadSidebar } from "./components/ThreadSidebar";
import { ThreadLauncher } from "./components/ThreadLauncher";
import { parseAgentLaunch, projectAgentLaunch, type AgentLaunch } from "./lib/agents/launch";
import { ThreadIcon } from "./components/ThreadIcon";
import { InterruptedThreadsDialog, type InterruptedThread } from "./components/InterruptedThreadsDialog";
import {
  clearInterrupted, findInterrupted, getInterrupted, markInterrupted, restoreInterrupted, subscribeInterrupted,
} from "./lib/interruptions";
import { useProjectCatalog } from "./hooks/useProjectCatalog";
import { useProjectColors } from "./hooks/useProjectColors";
import { continuationFrom, continuationPrompt, flattenThreads, mobileThreadOrder, navigationOrder, projectKey, RESUME_INTERRUPTED, threadTitle, type ThreadRequest, type ThreadStart } from "./lib/threads";
import { tabActivity } from "./lib/threadActivity";
import "./threads.css";
import { ChangesPanel } from "./components/ChangesPanel";
import { CommandPalette, type PaletteAction } from "./components/CommandPalette";
import { FileEditor } from "./components/FileEditor";
import { TerminalPane } from "./components/TerminalPane";
import { PowerWatchBanner } from "./components/PowerWatchBanner";
import { StatusBar } from "./components/StatusBar";
import { TitleBar } from "./components/TitleBar";
import { SettingsMenu } from "./components/SettingsMenu";
import {
  ToolsPanel,
  TOOLS_MAX_WIDTH,
  TOOLS_MIN_WIDTH,
  type SectionId as ToolsSectionId,
} from "./components/ToolsPanel";
import { ConfirmCloseDialog } from "./components/ConfirmCloseDialog";
import { DailyLimitLockout } from "./components/DailyLimitLockout";
import { UpdateDialog } from "./components/UpdateDialog";
import { useGitChanges } from "./hooks/useGitChanges";
import { useUpdater } from "./hooks/useUpdater";
import { useDailyUsage } from "./hooks/useDailyUsage";
import * as bus from "./lib/bus";
import * as checklist from "./lib/checklist";
import * as powerWatch from "./lib/powerWatch";
import type { BusyEntry } from "./lib/powerWatch";
import { agentHasUnfinishedWork, waitingForBackgroundWork } from "./lib/agents/activity";
import { AGENTS, AGENT_IDS, agentPresentation } from "./lib/agents/catalog";
import { warmClaudeSettings } from "./lib/agents/claudeSettings";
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
  VISIBLE_COMPLETION_READ_MS,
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
  createWorktree,
  experimentsDir,
  frontendReady,
  agentAutomaticApproval,
  agentProcLiveIds,
  exitExpected,
  unexpectedExitTake,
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
  processesList,
  powerAction,
  projectInfo,
  shellIntegrationSet,
  shellIntegrationStatus,
  takeLaunchIntent,
  watchProject,
  type AppPort,
  type ProcessSnapshot,
  type LaunchIntent,
  type MobileScheduledCompletionDelivery,
  type MobileRejectedCommand,
  type MobileRemoteCommand,
  type ShellIntegrationStatus,
} from "./lib/ipc";
import { cKeyAction, isFullscreenHotkey } from "./lib/platform";
import { findLeaf, leaf, leaves, uid } from "./lib/layout";
import { tabColorHex } from "./lib/tabColors";
import { toggleFullscreen } from "./lib/window";
import { DEFAULT_TOOLS_WIDTH, load, pushRecent, rehydrate, save } from "./lib/persist";
import { flushDurableStorage } from "./lib/durableStorage";
import { workspaceRecovery } from "./lib/workspaceRecovery";
import {
  completionLabel, completionTargets, deliverDueMessageQueues, deliverTriggeredSends,
  matchesRepeatDestination, nextDeliverableAt, schedulePaused, matchesScheduleDestination,
  scheduleDestination, triggerScheduledSends, validRepeat,
} from "./lib/scheduledSend";
import {
  shouldPlayCompletionSound,
  isSessionExited,
} from "./lib/processActivity";
import { setCompletionTaskbarBadge } from "./lib/taskbarCompletion";
import type { AgentTarget, ScheduledSend, SubmitDelivery, TimedSend } from "./lib/scheduledSend";
import { mobileCompletionDelay, nextMobileCompletionSeq } from "./lib/mobileCompletion";
import {
  fitMobileWorkspaceSnapshot,
  MOBILE_WORKSPACE_CONVERSATION_BUDGET_BYTES,
  MOBILE_WORKSPACE_SNAPSHOT_BUDGET_BYTES,
  mobileAgentActivity,
  mobileRecentMessages,
  mobileInboxMembership,
  mobileInboxReview,
  mobileTerminalStatus,
  truncateUtf8,
  truncateUtf8Tail,
  utf8ByteLength,
} from "./lib/mobileWorkspace";
import * as terminals from "./lib/terminals";
import { useStatistics } from "./hooks/useStatistics";
import { saveStatistics } from "./lib/statistics";
import type {
  EditorReveal,
  ProjectInfo,
  ProjectSearchTarget,
  ShellInfo,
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
const TAURI_RUNTIME = "__TAURI_INTERNALS__" in window;
// The native side answers once, so every later reader shares this result.
const unexpectedExit = TAURI_RUNTIME ? unexpectedExitTake().catch(() => false) : Promise.resolve(false);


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

function isAgentWorking(termId: string): boolean {
  const agent = agentSessions.get(termId);
  return agent ? agentHasUnfinishedWork(agent.status, agent.items) : terminals.hasPendingAgentTurn(termId);
}

/** An agent waiting on a background process has not finished yet either. */
function isAgentBusy(termId: string): boolean {
  return isAgentWorking(termId) || waitingForBackgroundWork(agentSessions.get(termId));
}

// A finished background process often wakes the agent for a follow-up turn.
const BACKGROUND_SETTLE_MS = 2500;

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

// A handoff can start before React has mounted its destination. Only the
// currently visible destination may take the user back to Projects.
function handoffAccepted(termId: string) {
  const seq = terminals.getMeta(termId)?.completionSeq;
  requestAnimationFrame(() => {
    // An immediate answer can arrive before this view has even painted.
    if (seq === terminals.getMeta(termId)?.completionSeq) bus.emit("thread:sent", { termId });
  });
}

const projectPinsKey = "duckweed:pinned-projects";
function loadProjectPins(): string[] {
  try {
    const pins: unknown = JSON.parse(localStorage.getItem(projectPinsKey) ?? "[]");
    return Array.isArray(pins) ? uniqueProjectPaths(pins) : [];
  } catch {
    return [];
  }
}

function isEmptyWorkspace(tabs: Tab[]) {
  const tab = tabs[0];
  if (tabs.length !== 1 || tab.project || tab.pinned || tab.root.kind !== "leaf" || !isAutoTitle(tab)) return false;
  const term = tab.root.term;
  const meta = terminals.getMeta(term);
  return !meta?.ran && !meta?.busy && !meta?.exited && !meta?.agentUi && !terminals.getDraft(term) &&
    !workspaceRecovery.get(term)?.agent;
}

function bareThreadName(tab: Tab, term: string) {
  const session = agentSessions.get(term) ?? agentSessions.hibernatedState(term);
  const meta = terminals.getMeta(term);
  const saved = !meta && !session ? workspaceRecovery.get(term) : undefined;
  return threadTitle(tab, session?.items.find(item => item.kind === "user")?.text,
    session?.label ?? meta?.agent, meta?.shellLabel || saved?.shell || undefined);
}

function threadName(tab: Tab, term: string) {
  const title = bareThreadName(tab, term);
  return tab.project ? tab.project.name + " / " + title : title;
}

function freshTab(): Tab {
  const root = leaf(terminals.newTermId());
  return { id: uid("tab"), title: "Terminal 1", root, activeLeaf: root.id, project: null };
}

function boot() {
  const saved = load();
  // A second window starts with the saved preferences and no threads.
  if (saved) {
    const tabs: Tab[] = saved.tabs.length === 0 ? [freshTab()] : saved.tabs.map((entry, i) => {
      const root = rehydrate(entry.root);
      return {
        // Keep the saved id: per-tab checklists are filed under it.
        id: entry.id ?? uid("tab"),
        title: entry.title || `Terminal ${i + 1}`,
        root,
        activeLeaf: leaves(root).find((node) => node.id === entry.activeLeaf)?.id ?? leaves(root)[0].id,
        project: entry.project ? provisionalProject(entry.project) : null,
        pinned: entry.pinned === true,
        color: entry.color ?? null,
        icon: entry.icon ?? null,
        group: entry.group ?? null,
      };
    });
    const index = Math.min(Math.max(0, saved.activeTabIndex), tabs.length - 1);
    return {
      tabs: flattenThreads(tabs, term => workspaceRecovery.get(term)?.title),
      activeTabId: tabs[index].id,
      lastProject: saved.project,
      recents: uniqueProjectPaths([...saved.recents, ...tabs.flatMap(tab => tab.project ? [tab.project.path] : [])]),
      fontSize: saved.fontSize,
      shell: saved.shell,
      highlight: saved.highlight,
      completionHighlights: saved.completionHighlights,
      completionSoundEnabled: saved.completionSoundEnabled,
      tintWorkspaceWithTabColor: saved.tintWorkspaceWithTabColor,
      customAgentUi: saved.customAgentUi,
      agentFollowupMode: saved.agentFollowupMode,
      advanceAfterSend: saved.advanceAfterSend,
      inboxReviewMinutes: saved.inboxReviewMinutes,
      backgroundWaitInInbox: saved.backgroundWaitInInbox,
      closeUnusedThreads: saved.closeUnusedThreads,
      unusedThreadDays: saved.unusedThreadDays,
      sleepIdleThreads: saved.sleepIdleThreads,
      sleepIdleMinutes: saved.sleepIdleMinutes,
      autoNameThreads: saved.autoNameThreads,
      codexCapacityReply: saved.codexCapacityReply,
      autoApproveLockedRequests: saved.autoApproveLockedRequests,
      automaticApproval: saved.automaticApproval,
      inputMode: saved.inputMode,
      confirmCloseRunning: saved.confirmCloseRunning,
      askResumeInterrupted: saved.askResumeInterrupted,
      toolsOpen: saved.toolsOpen,
      toolsWidth: saved.toolsWidth,
    };
  }
  const tab = freshTab();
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
    advanceAfterSend: true,
    inboxReviewMinutes: DEFAULT_INBOX_REVIEW_MINUTES,
    backgroundWaitInInbox: false,
    closeUnusedThreads: true,
    unusedThreadDays: DEFAULT_UNUSED_THREAD_DAYS,
    sleepIdleThreads: DEFAULT_SLEEP_IDLE_THREADS,
    sleepIdleMinutes: DEFAULT_SLEEP_IDLE_MINUTES,
    autoNameThreads: false,
    codexCapacityReply: codexCapacityReplySettings(),
    autoApproveLockedRequests: false,
    automaticApproval: automaticApprovalSetting(),
    inputMode: "editor" as terminals.InputMode,
    confirmCloseRunning: true,
    askResumeInterrupted: true,
    toolsOpen: false,
    toolsWidth: DEFAULT_TOOLS_WIDTH,
  };
}

/**
 * True for a field the user is typing into. xterm's hidden helper textarea is
 * not one of those — it is how the terminal itself receives keys.
 */
function isTextField(target: EventTarget | null): boolean {
  if (target instanceof HTMLInputElement) return true;
  return target instanceof HTMLTextAreaElement && !target.classList.contains("xterm-helper-textarea");
}

export default function App() {
  const initial = useMemo(() => {
    const restored = boot();
    restoreInterrupted(restored.tabs.flatMap(tab => leaves(tab.root).map(node => node.term)));
    return restored;
  }, []);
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
  useStatistics(tabs);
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
  const [advanceAfterSend, setAdvanceAfterSend] = useState(initial.advanceAfterSend);
  const advanceAfterSendRef = useRef(advanceAfterSend);
  advanceAfterSendRef.current = advanceAfterSend;
  const [inboxReviewMinutes, setInboxReviewMinutes] = useState(initial.inboxReviewMinutes);
  const [backgroundWaitInInbox, setBackgroundWaitInInbox] = useState(initial.backgroundWaitInInbox);
  const [closeUnusedThreads, setCloseUnusedThreads] = useState(initial.closeUnusedThreads);
  const [unusedThreadDays, setUnusedThreadDays] = useState(initial.unusedThreadDays);
  const [sleepIdleThreads, setSleepIdleThreads] = useState(initial.sleepIdleThreads);
  const sleepIdleThreadsRef = useRef(sleepIdleThreads);
  sleepIdleThreadsRef.current = sleepIdleThreads;
  const [sleepIdleMinutes, setSleepIdleMinutes] = useState(initial.sleepIdleMinutes);
  const listeningPortOwnersRef = useRef(new Set<string>());
  /** Opt-in OpenRouter thread names. Settings > AI and onboarding set this. */
  const [autoNameThreads, setAutoNameThreads] = useState(initial.autoNameThreads);
  useThreadNaming(autoNameThreads, tabs, setTabs);
  /** First-run welcome screens, then the optional interface tour. */
  const [onboarding, setOnboarding] = useState(readOnboarding);
  const [tourOpen, setTourOpen] = useState(false);
  const toolsBeforeTour = useRef<boolean | null>(null);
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
  const [askResumeInterrupted, setAskResumeInterrupted] = useState(initial.askResumeInterrupted);
  const [resumeDialog, setResumeDialog] = useState(false);
  const interrupted = useSyncExternalStore(subscribeInterrupted, getInterrupted);
  /** null = not Windows / unknown; settings hides the rows until we know. */
  const [explorerIntegration, setExplorerIntegration] = useState<ShellIntegrationStatus | null>(
    null,
  );
  const [booted, setBooted] = useState(false);
  const [threadsOpen, setThreadsOpen] = useState(() => localStorage.getItem("duckweed:sidebar") !== "hidden");
  const [launcher, setLauncher] = useState<ThreadRequest | null>(null);
  useEffect(() => {
    localStorage.setItem("duckweed:sidebar", threadsOpen ? "visible" : "hidden");
  }, [threadsOpen]);
  // Projects is a view. Keep the last thread selected underneath for D/E,
  // but don't focus its input or acknowledge completions behind this page.
  const [home, setHome] = useState(true);
  const homeRef = useRef(true);
  // A view transition may be skipped or superseded before its update callback.
  // Only navigation that actually commits changes the current view.
  const navigationVersion = useRef(0);
  const opening = useRef(false);
  const [openingProject, setOpeningProject] = useState(false);
  const [lastSentLaunch, setLastSentLaunch] = useState<AgentLaunch | null>(null);
  const projectLaunch = lastSentLaunch && customAgentUi[lastSentLaunch.agent] && agentSessions.isAvailable(lastSentLaunch)
    ? lastSentLaunch : null;
  const [threadError, setThreadError] = useState<string | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [settingsActive, setSettingsActive] = useState(false);
  // A review opened from Worktrees is scoped to its source repository. The
  // normal changes shortcut follows the active project when switching tabs.
  const [reviewTarget, setReviewTarget] = useState<"active" | {
    source: string;
    checkout: ProjectInfo;
  } | null>(null);
  const showProjects = useCallback(() => {
    navigationVersion.current++;
    if (homeRef.current) document.querySelector<HTMLInputElement>(".project-home-search input")?.select();
    terminals.clearAllBlockSelections();
    homeRef.current = true;
    setHome(true);
    setReviewTarget(null);
    setThreadError(null);
  }, []);
  const showThread = useCallback((id: string) => {
    navigationVersion.current++;
    homeRef.current = false;
    setHome(false);
    setSettingsActive(false);
    setThreadError(null);
    setActiveTabId(id);
  }, []);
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
  /** Kept here because the dock unmounts while Settings is up: the tool the
      user left open has to be the one waiting when they switch back. */
  const [toolsSection, setToolsSection] = useState<ToolsSectionId>("files");
  const [completionFlashes, setCompletionFlashes] = useState<Map<string, CompletionFlash>>(
    () => new Map(),
  );
  const [backgroundWaits, setBackgroundWaits] = useState(() => new Set<string>());
  const [workingAgentTermIds, setWorkingAgentTermIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [highlightedAgentTermId, setHighlightedAgentTermId] = useState<string | null>(null);

  const [scheduledSends, setScheduledSends] = useState<Map<string, ScheduledSend>>(
    () => {
      const terms = new Set(initial.tabs.flatMap(tab => leaves(tab.root).map(node => node.term)));
      const restored = new Map<string, ScheduledSend>();
      for (const term of terms) {
        const send = workspaceRecovery.get(term)?.scheduled;
        if (send && completionTargets(send).every(target => terms.has(target.targetTermId))) restored.set(term, send);
      }
      return restored;
    },
  );
  const [timedSends, setTimedSends] = useState<Map<string, TimedSend[]>>(
    () => new Map(initial.tabs.flatMap((tab) => leaves(tab.root).flatMap((node) => {
      const pane = workspaceRecovery.get(node.term);
      const messages = pane?.timedMessages?.length ? pane.timedMessages : pane?.timed ? [{ ...pane.timed, id: crypto.randomUUID() }] : [];
      return messages.length ? [[node.term, messages] as const] : [];
    }))),
  );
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
  // The installer ends this process without a close request or an unload
  // event, so anything still waiting for a checkpoint must reach disk first.
  const saveBeforeUpdate = useCallback(async () => {
    saveWorkspaceRef.current();
    agentSessions.flushRecovery();
    await flushDurableStorage();
    // The user chose this exit, so the next start must not report a crash.
    if (TAURI_RUNTIME) await exitExpected(true).catch(() => {});
  }, []);
  const updater = useUpdater({ beforeInstall: confirmUpdateWithRunningProcesses, beforeExit: saveBeforeUpdate });
  const updateFailed = updater.status.kind === "failed";
  useEffect(() => {
    if (TAURI_RUNTIME && updateFailed) void exitExpected(false).catch(() => {});
  }, [updateFailed]);

  // Handlers read state through refs so keyboard shortcuts and pointer drags
  // never act on a stale snapshot.
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const activeTabIdRef = useRef(activeTabId);
  activeTabIdRef.current = activeTabId;
  const settingsActiveRef = useRef(settingsActive);
  settingsActiveRef.current = settingsActive;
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
  const scheduledSendsRef = useRef(scheduledSends);
  scheduledSendsRef.current = scheduledSends;
  const timedSendsRef = useRef(timedSends);
  timedSendsRef.current = timedSends;
  // Working agents as of the last activity sync, kept across effect re-runs.
  const lastWorkingAgents = useRef<ReadonlySet<string>>(new Set());
  const backgroundSettleTimers = useRef(new Set<number>());
  useEffect(() => () => {
    backgroundSettleTimers.current.forEach(timer => window.clearTimeout(timer));
  }, []);
  /** Dirty flag for the lifted file editor (file switches confirm through this). */
  const editorDirtyRef = useRef(false);
  const processState = useRef(new Map<string, InboxProcess>());
  const mobileWorkspaceSnapshotRef = useRef("");
  const mobileHasPairedRef = useRef(false);
  const mobileAllGzipRef = useRef(false);
  const mobileFocusedTerminalsRef = useRef(new Map<string, string>());
  const mobileSentHistoryRef = useRef(new Map<string, string>());
  const rejectedCommands = useRef<MobileRejectedCommand[]>([]);
  const mobileRawLaunches = useRef(new Map<string, number>());
  const mobileHistoryRef = useRef(new Map<string, { rows: import("./lib/ipc").AgentSessionSummary[]; error: string | null; requestId: string }>());
  /** Last folder opened in any tab — only ever used to seed the folder picker. */
  const lastProject = useRef<string | null>(initial.lastProject);

  /** Spawn parameters for terminals that have not been created yet. */
  const spawnOpts = useRef(new Map<string, SpawnOpts>());

  const activeTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0];
  const activeNode = activeTab && findLeaf(activeTab.root, activeTab.activeLeaf);
  const activeTerm = activeNode?.term ?? null;
  const activeTermRef = useRef<string | null>(activeTerm);
  activeTermRef.current = activeTerm;
  const termIds = useMemo(
    () => tabs.flatMap((tab) => leaves(tab.root).map((node) => node.term)),
    [tabs],
  );
  const termIdsKey = termIds.join("\0");

  const {
    reviews, review, dismiss, order: inboxOrder, unreadTermIds, unreadTermIdsRef, updateUnread,
    mobileCompletionSeqs, readCompletionSeqsRef, attention: inboxAttention, markedUnread, checkpointInbox,
  } = useInbox(home || settingsActive || dailyLocked ? null : activeTerm, termIds, inboxReviewMinutes * 60_000, backgroundWaits);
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
  useEffect(() => {
    if (home || !project) return;
    lastProject.current = project.path;
    setRecents(prev => prev[0] === project.path ? prev : pushRecent(prev, project.path));
  }, [home, project?.path]);
  const [projectPins, setProjectPins] = useState(loadProjectPins);
  const pinnedKeys = useMemo(() => new Set(projectPins.map(projectKey)), [projectPins]);
  const openPaths = useMemo(() => tabs.flatMap(tab => tab.project ? [tab.project.path] : []), [tabs]);
  const openKeys = useMemo(() => new Set(openPaths.map(projectKey)), [openPaths]);
  const orderedTabs = useMemo(() => navigationOrder(tabs, projectPins, tabActivity), [tabs, projectPins]);
  // Recency changes without a tabs update, so navigation reads it on demand.
  const recentTabs = useCallback(() => navigationOrder(tabsRef.current, projectPins, tabActivity), [projectPins]);
  // Include pinned and restored folders from older workspaces, too.
  const knownProjectPaths = useMemo(() => uniqueProjectPaths(
    [...projectPins, ...recents, ...openPaths],
  ), [projectPins, recents, openPaths]);
  const appearance = useProjectAppearance(tabs);
  // Folders gone for a day leave every list, but recents and pins keep them so
  // project search can still find them and they return if the folder does.
  const { catalog, listed: projectPaths, settings: projectSettings, check: checkProjects } = useProjectCatalog(
    knownProjectPaths, openPaths, home ? undefined : project?.path, TAURI_RUNTIME && booted && !dailyLocked, home && !settingsActive, appearance.saved,
  );
  const listedRecents = useMemo(() => {
    const listed = new Set(projectPaths.map(projectKey));
    return recents.filter(path => listed.has(projectKey(path)));
  }, [recents, projectPaths]);
  const [colors, changeColor] = useProjectColors(tabs, knownProjectPaths);
  const displayProject = useMemo(() => project ? { ...project, name: appearance.name(project.path) } : null, [project, appearance.name]);
  const projectColor = project ? colors[projectKey(project.path)] : undefined;
  // The relay subscriptions follow terminal lifetimes, not every edit to a project.
  const mobileInfo = useCallback((path: string) => {
    const key = projectKey(path);
    const status = catalog.entries.get(key)?.status;
    return {
      name: appearance.name(path),
      color: tabColorHex(colors[key]),
      icon: appearance.saved.get(key)?.icon ?? null,
      pinned: pinnedKeys.has(key),
      available: status && status !== "available" ? false : undefined,
    };
  }, [appearance.name, appearance.saved, colors, pinnedKeys, catalog.entries]);
  const mobileView = useRef({ mobileInfo, projectPaths, projectPins, reviews, backgroundWaitInInbox, inboxReviewMinutes });
  mobileView.current = { mobileInfo, projectPaths, projectPins, reviews, backgroundWaitInInbox, inboxReviewMinutes };
  const toggleProjectPin = useCallback((path: string) => {
    const key = projectKey(path);
    setProjectPins(prev => prev.some(item => projectKey(item) === key)
      ? prev.filter(item => projectKey(item) !== key) : [path, ...prev]);
  }, []);
  useEffect(() => {
    try { localStorage.setItem(projectPinsKey, JSON.stringify(projectPins)); }
    catch { /* Still retain pins for this window. */ }
  }, [projectPins]);
  const worktreeThreads = useMemo(
    () => tabs.flatMap((tab) => tab.project
      ? [{
          id: tab.id,
          // The card already names the folder, so the project prefix is noise.
          title: tab.root.kind === "leaf" ? bareThreadName(tab, tab.root.term) : tab.title,
          path: tab.project.path,
        }]
      : []),
    [tabs],
  );
  const searchProjects = useMemo<ProjectSearchTarget[]>(() => {
    const unique = new Map<string, ProjectSearchTarget>();
    for (const tab of tabs) {
      if (tab.project && !unique.has(tab.project.path)) {
        unique.set(tab.project.path, { path: tab.project.path, name: appearance.name(tab.project.path) });
      }
    }
    return [...unique.values()];
  }, [tabs, appearance.name]);
  const portOwnerNames = useMemo(() => {
    const names = new Map<string, string>();
    if (!activeTab) return names;
    for (const { term } of leaves(activeTab.root)) names.set(term, bareThreadName(activeTab, term));
    return names;
  }, [activeTab]);
  const otherPortOwners = useMemo(() => {
    const owners = new Map<string, string>();
    if (!project) return owners;
    for (const tab of tabs) {
      if (tab === activeTab || !tab.project || projectKey(tab.project.path) !== projectKey(project.path)) continue;
      for (const { term } of leaves(tab.root)) owners.set(term, bareThreadName(tab, term));
    }
    return owners;
  }, [tabs, activeTab, project]);
  const changes = useGitChanges(project);
  const reviewProject = reviewTarget === "active" ? project
    : reviewTarget && reviewTarget.source === project?.path ? reviewTarget.checkout : null;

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

  const updateTab = useCallback((tabId: string, fn: (tab: Tab) => Tab) => {
    setTabs(prev => prev.map(tab => tab.id === tabId ? fn(tab) : tab));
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
      pendingMobileCompletions.current.delete(key);
      hadPending = true;
    }
    if (hadPending) {
      void mobileCancelSelectedCompletions().catch((error) => {
        console.error("cancel selected mobile completion notification", error);
      });
    }
  }, []);

  const acknowledgeTerm = useCallback((termId: string) => {
    const completionSeq = mobileCompletionSeqs.current.get(termId);
    if (completionSeq !== undefined) readCompletionSeqsRef.current.set(termId, completionSeq);
    markedUnread.current.delete(termId);
    cancelPendingMobileCompletionsForTerm(termId);
    updateUnread(acknowledgeCompletion(unreadTermIdsRef.current, termId));
    window.dispatchEvent(new Event("duckweed:mobile-read"));
  }, [cancelPendingMobileCompletionsForTerm, updateUnread]);

  const reviewTerm = useCallback((termId: string) => {
    if (unreadTermIdsRef.current.has(termId)) review(termId);
    acknowledgeTerm(termId);
  }, [acknowledgeTerm, review]);

  // A reply consumes an Inbox item even when it was submitted by a phone
  // or a schedule. Only a local send may also change the visible thread.
  const resolveInbox = useCallback((termId: string) => {
    inboxAttention.current.delete(termId);
    clearInterrupted(termId);
    dismiss(termId);
    if (unreadTermIdsRef.current.has(termId)) acknowledgeTerm(termId);
  }, [acknowledgeTerm, dismiss]);

  // Undo a read by hand. The thread returns to the Inbox as unread with no
  // review clock, and the next visit reads it again like a fresh completion.
  const markUnread = useCallback((termId: string) => {
    readCompletionSeqsRef.current.delete(termId);
    markedUnread.current.add(termId);
    dismiss(termId);
    updateUnread(new Set(unreadTermIdsRef.current).add(termId));
  }, [dismiss, updateUnread]);

  const acknowledgeTermFromMobile = useCallback((termId: string, completionSeq: number | null) => {
    // A suspended thread has no live terminal but is still open in a tab, and
    // its read must still land. Only a closed thread has nothing to read.
    const open = tabsRef.current.some(tab => leaves(tab.root).some(node => node.term === termId));
    // A delayed receipt for an older notification must not clear a newer
    // completion that arrived before the desktop drained the relay queue.
    if (!open || !shouldAcknowledgeMobileCompletion(mobileCompletionSeqs.current.get(termId) ?? 0, completionSeq)) return;
    const unread = unreadTermIdsRef.current;
    if (!unread.has(termId)) return;
    const clearsLastBackgroundBadge = unread.size === 1 && completionFlashesRef.current.size === 0;
    reviewTerm(termId);
    if (clearsLastBackgroundBadge) setCompletionTaskbarBadge(false);
  }, [reviewTerm]);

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
    if (homeRef.current) return false;
    const tab = tabsRef.current.find((candidate) =>
      leaves(candidate.root).some((node) => node.term === termId),
    );
    if (!tab || tab.id !== activeTabIdRef.current) return false;
    return findLeaf(tab.root, tab.activeLeaf)?.term === termId;
  }, []);

  // Suppress redundant phone pushes when the user is active on desktop.
  // This does not review the selected completion in either Inbox.
  useEffect(() => observeDesktopActivity(window, () => document.hasFocus(), cancelPendingSelectedMobileCompletions),
    [cancelPendingSelectedMobileCompletions]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listen<MobileScheduledCompletionDelivery>(
      "mobile:completion-delivered",
      ({ payload }) => {
        pendingMobileCompletions.current.delete(payload.key);
        if (payload.result.failed > 0) {
          console.error("mobile completion notification", payload.result.errors.join("; "));
        }
      },
    ).then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  /** Focus only affects the flash and the phone notification delay. */
  const isFocusedTerm = useCallback(
    (termId: string): boolean => {
      if (!document.hasFocus() || settingsActiveRef.current || dailyLockedRef.current) return false;
      return isSelectedTerm(termId);
    },
    [isSelectedTerm],
  );

  // A completion on the thread in front of the user starts unread like any
  // other, then counts as read after a short look. Leaving the thread, the
  // window or the app view before then keeps it unread in the Inbox.
  const visibleTerm = home || settingsActive || dailyLocked ? null : activeTerm;
  const visibleUnread = visibleTerm !== null && unreadTermIds.has(visibleTerm);
  useEffect(() => {
    if (!visibleUnread || visibleTerm === null) return;
    let timer: number | null = null;
    const cancel = () => {
      if (timer === null) return;
      window.clearTimeout(timer);
      timer = null;
    };
    const arm = () => {
      cancel();
      if (!document.hasFocus()) return;
      timer = window.setTimeout(() => {
        timer = null;
        if (document.hasFocus() && unreadTermIdsRef.current.has(visibleTerm)) reviewTerm(visibleTerm);
      }, VISIBLE_COMPLETION_READ_MS);
    };
    arm();
    window.addEventListener("focus", arm);
    window.addEventListener("blur", cancel);
    return () => {
      cancel();
      window.removeEventListener("focus", arm);
      window.removeEventListener("blur", cancel);
    };
  }, [visibleTerm, visibleUnread, reviewTerm, unreadTermIdsRef]);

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

  const wakeTerm = useCallback((term: string) => {
    return terminals.wake(term, spawnFor(term));
  }, [spawnFor]);

  const releaseTerm = useCallback((term: string) => {
    terminals.dispose(term);
    workspaceRecovery.remove(term);
    clearInterrupted(term);
    if (timedSendsRef.current.has(term)) {
      const nextTimedSends = new Map(timedSendsRef.current);
      nextTimedSends.delete(term);
      timedSendsRef.current = nextTimedSends;
      setTimedSends(nextTimedSends);
    }
    spawnOpts.current.delete(term);
    mobileRawLaunches.current.delete(term);
    inboxAttention.current.delete(term);
    markedUnread.current.delete(term);
    mobileCompletionSeqs.current.delete(term);
    readCompletionSeqsRef.current.delete(term);
    mobileHistoryRef.current.delete(term);
    for (const [device, focused] of mobileFocusedTerminalsRef.current) {
      if (focused === term) mobileFocusedTerminalsRef.current.delete(device);
    }
    for (const key of mobileSentHistoryRef.current.keys()) {
      if (key.endsWith(":" + term)) mobileSentHistoryRef.current.delete(key);
    }
    processState.current.delete(term);
    const previousSchedules = scheduledSendsRef.current;
    const nextSchedules = new Map(previousSchedules);
    for (const [sourceTermId, scheduled] of previousSchedules) {
      if (sourceTermId !== term && !completionTargets(scheduled).some(target => target.targetTermId === term)) continue;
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
    dismiss(term);
    clearGreetings(term);
  }, [acknowledgeTerm, dismiss]);

  const scheduleSend = useCallback((termId: string, selection: AgentTarget[], payload?: ScheduledSend["payload"]) => {
    const meta = terminals.getMeta(termId);
    const liveAgent = agentSessions.get(termId);
    const agent = liveAgent ?? agentSessions.hibernatedState(termId);
    const saved = !meta ? workspaceRecovery.get(termId) : undefined;
    if (dailyLockedRef.current || (!meta && !saved) || meta?.exited || (meta?.agentUi && !agent)) return false;
    if (payload && (!agent || !hasSendablePayload(payload.text, payload.images))) return false;
    if (!selection.length || selection.some(target => target.termId === termId || (!payload && !isAgentBusy(target.termId)))) return false;
    const targets = selection.map(target => ({
      targetTermId: target.termId, targetLabel: `${target.label} · ${target.detail}`,
    }));
    const next = new Map(scheduledSendsRef.current);
    next.set(termId, {
      ...(targets.length === 1 ? targets[0] : { targets }),
      payload, destination: scheduleDestination(agent, meta?.agent ?? null),
    });
    workspaceRecovery.commit(termId, { scheduled: next.get(termId) });
    scheduledSendsRef.current = next;
    setScheduledSends(next);
    return true;
  }, []);

  const cancelSchedule = useCallback((termId: string) => {
    if (!scheduledSendsRef.current.has(termId)) return;
    const next = new Map(scheduledSendsRef.current);
    next.delete(termId);
    workspaceRecovery.commit(termId, { scheduled: null });
    scheduledSendsRef.current = next;
    setScheduledSends(next);
  }, []);

  const scheduleTimedSend = useCallback((termId: string, send: TimedSend, original?: TimedSend): boolean => {
    if (!Number.isFinite(send.at) || send.at <= Date.now() || !validRepeat(send)) return false;
    const meta = terminals.getMeta(termId);
    const liveAgent = agentSessions.get(termId);
    const agent = liveAgent ?? agentSessions.hibernatedState(termId);
    const saved = !meta ? workspaceRecovery.get(termId) : undefined;
    if (dailyLockedRef.current || (!meta && !saved) || meta?.exited || (meta?.agentUi && !agent)) return false;
    if (!matchesRepeatDestination(send, agent)) return false;
    if (original && !matchesScheduleDestination(original, agent, meta?.agent ?? null)) return false;
    const pending = [...(timedSendsRef.current.get(termId) ?? [])];
    const index = original ? pending.indexOf(original) : pending.length;
    if (index < 0) return false;

    const images = original?.images ?? send.images;
    const hasCustomMessage = Boolean(send.text?.trim()) || Boolean(images?.length);
    pending[index] = {
      ...original,
      ...send,
      id: original?.id ?? crypto.randomUUID(),
      destination: scheduleDestination(agent, meta?.agent ?? null),
      text: hasCustomMessage ? (send.text ?? "") : undefined,
      images: hasCustomMessage ? images : undefined,
    };
    pending.sort((a, b) => a.at - b.at);

    const next = new Map(timedSendsRef.current);
    next.set(termId, pending);
    workspaceRecovery.commit(termId, { timed: null, timedMessages: pending });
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
    workspaceRecovery.commit(termId, { timed: null, timedMessages: pending });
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
        if (!text.trimStart().startsWith("/")) {
          resolveInbox(termId);
          if (!preserveDraft) agentSessions.setContinuation(termId);
        }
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
      resolveInbox(termId);
      if (!preserveDraft) bus.emit("term:clear-draft", { termId });
      return true;
    },
    [resolveInbox],
  );

  useEffect(() => {
    if (timedSends.size === 0) return;
    let timer = 0;
    const checkDue = () => {
      const previous = timedSendsRef.current;
      const now = Date.now();
      if (!dailyLockedRef.current) {
        for (const [termId, messages] of previous) {
          const due = nextDeliverableAt(messages, agentSessions.get(termId) ?? agentSessions.hibernatedState(termId));
          if (due !== null && due <= now + 30_000 &&
              (!terminals.getMeta(termId) || agentSessions.isHibernated(termId)) &&
              workspaceRecovery.get(termId)) {
            wakeTerm(termId);
          }
        }
      }
      const next = deliverDueMessageQueues(previous, now, (termId, send) => {
        if (dailyLockedRef.current) return false;
        const liveAgent = agentSessions.get(termId);
        const meta = terminals.getMeta(termId);
        if (!terminals.readyForScheduledSend(termId)) {
          if ((!meta || (meta.agentUi && !liveAgent)) && workspaceRecovery.get(termId)) wakeTerm(termId);
          return false;
        }
        const agent = liveAgent;
        if (!matchesScheduleDestination(send, agent, meta?.agent)) return "paused";
        if (!agent && meta?.busy && !meta.agent) return false;
        if (send.repeat && agent?.pending.length) return false;
        const text = send.text ?? (agent
          ? continuationPrompt(agentSessions.getDraft(termId), agent.continuation)
          : terminals.getDraft(termId));
        const images = send.text !== undefined ? send.images ?? [] : agent ? agentSessions.getDraftImages(termId) : [];
        // Past its time with nothing in the composer: drop it instead of waiting forever.
        if (!hasSendablePayload(text, images)) return "discard";
        return sendDraftNow(termId, text, images, "default", send.text !== undefined);
      });
      if ([...previous].some(([id, messages]) => next.get(id) !== messages)) {
        for (const termId of previous.keys()) {
          workspaceRecovery.update(termId, { timed: null, timedMessages: next.get(termId) ?? [] });
        }
        timedSendsRef.current = next;
        setTimedSends(next);
        agentSessions.flushRecovery();
      }
      // Overdue messages paused for another conversation only need a slow
      // check: they wait for that conversation to come back.
      const pending = [...timedSendsRef.current].flatMap(([termId, messages]) => {
        const agent = agentSessions.get(termId) ?? agentSessions.hibernatedState(termId);
        return messages.map(send => schedulePaused(send, agent) ? Math.max(send.at, Date.now() + 30_000) : send.at);
      });
      const nextAt = Math.min(...pending);
      window.clearTimeout(timer);
      if (Number.isFinite(nextAt)) {
        timer = window.setTimeout(checkDue, nextAt <= Date.now() ? 1_000 : Math.min(nextAt - Date.now(), 30_000));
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
  }, [timedSends, sendDraftNow, wakeTerm]);

  const completeScheduledSendsForTarget = useCallback(
    (targetTermId: string) => {
      if (isAgentBusy(targetTermId)) return;

      const previous = scheduledSendsRef.current;
      const next = triggerScheduledSends(previous, targetTermId);
      if (next === previous) return;
      for (const [termId, scheduled] of next) {
        if (previous.get(termId) !== scheduled) workspaceRecovery.update(termId, { scheduled });
      }
      // An armed send whose trigger is lost after a reload would wait forever.
      workspaceRecovery.flush();
      scheduledSendsRef.current = next;
      setScheduledSends(next);
    },
    [],
  );

  useEffect(() => {
    if (dailyLocked || ![...scheduledSends.values()].some((send) => send.triggered)) return;
    let timer = 0;
    const wake = () => {
      if (!timer) timer = window.setTimeout(retry, 500);
    };
    const retry = () => {
      timer = 0;
      const pending = scheduledSendsRef.current;
      const waiting = deliverTriggeredSends(pending, dailyLockedRef.current, (termId, send) => {
        const liveAgent = agentSessions.get(termId);
        const meta = terminals.getMeta(termId);
        const agent = liveAgent ?? agentSessions.hibernatedState(termId);
        if (!matchesScheduleDestination(send, agent, meta?.agent)) return "paused";
        if (scheduledSendsRef.current.get(termId) !== send) return false;
        if (!terminals.readyForScheduledSend(termId)) {
          if (!dailyLockedRef.current && (!meta || (meta.agentUi && !liveAgent)) && workspaceRecovery.get(termId)) {
            wakeTerm(termId);
          }
          return false;
        }
        if (!liveAgent && meta?.busy && !meta.agent) return false;
        const text = send.payload?.text ?? (liveAgent
          ? continuationPrompt(agentSessions.getDraft(termId), liveAgent.continuation)
          : terminals.getDraft(termId));
        const images = send.payload?.images ?? (liveAgent ? agentSessions.getDraftImages(termId) : []);
        if (!hasSendablePayload(text, images)) return "discard";
        return sendDraftNow(termId, text, images, "default", !!send.payload);
      }, cancelSchedule);
      if (pending !== scheduledSendsRef.current) agentSessions.flushRecovery();
      if (waiting) wake();
    };
    // Live draft edits do not publish events, so keep retrying compatible
    // schedules. An incompatible destination sleeps until the owner returns.
    const off: Array<() => void> = [];
    for (const [termId, send] of scheduledSends) {
      if (!send.triggered) continue;
      const changed = () => {
        if (!timer && matchesScheduleDestination(send, agentSessions.get(termId), terminals.getMeta(termId)?.agent)) wake();
      };
      off.push(agentSessions.subscribe(termId, changed), terminals.subscribeSession(termId, changed));
    }
    retry();
    return () => {
      window.clearTimeout(timer);
      off.forEach(stop => stop());
    };
  }, [scheduledSends, dailyLocked, cancelSchedule, sendDraftNow, wakeTerm]);

  // Continuing goes through the scheduler, which wakes a suspended agent, waits
  // for it to be ready and leaves an unsent draft alone.
  const continueInterrupted = useCallback((terms: readonly string[]) => {
    for (const term of terms) {
      if (!getInterrupted().has(term)) continue;
      if (scheduleTimedSend(term, { at: Date.now() + 500, text: RESUME_INTERRUPTED })) resolveInbox(term);
    }
  }, [scheduleTimedSend, resolveInbox]);
  useEffect(() => bus.on("thread:continue", ({ termId }) => continueInterrupted([termId])), [continueInterrupted]);
  // A thread that picks its work up by itself, like a Codex turn that kept
  // running in the shared service, is not interrupted anymore.
  useEffect(() => agentSessions.subscribeTurnStart(clearInterrupted), []);

  const beforeScheduledSubmit = useCallback(
    (
      termId: string,
      text: string,
      images: AgentImageAttachment[],
      delivery: SubmitDelivery,
    ): boolean => {
      const scheduled = scheduledSendsRef.current.get(termId);
      if (!scheduled || scheduled.payload || !hasSendablePayload(text, images)) return false;
      if (!matchesScheduleDestination(scheduled, agentSessions.get(termId), terminals.getMeta(termId)?.agent)) return false;

      void confirmCloseRunning({
        title: "Send scheduled message now?",
        message: `This message is scheduled to send after ${completionLabel(scheduled)}. Send it now instead?`,
        confirmLabel: "Send now",
      }).then((ok) => {
        if (!ok || dailyLockedRef.current || scheduledSendsRef.current.get(termId) !== scheduled) return;
        if (!matchesScheduleDestination(scheduled, agentSessions.get(termId), terminals.getMeta(termId)?.agent)) return;
        if (!sendDraftNow(termId, text, images, delivery)) return;
        cancelSchedule(termId);
        agentSessions.flushRecovery();
        if (agentSessions.get(termId) && !text.trimStart().startsWith("/")) {
          bus.emit("thread:sent", { termId });
        }
      });
      return true;
    },
    [cancelSchedule, sendDraftNow],
  );

  useEffect(() => {
    if (TAURI_RUNTIME) return startMobilePromptSync();
  }, []);

  const createMobileThread = useCallback(async (command: MobileRemoteCommand) => {
    if (!command.projectId || dailyLockedRef.current) return false;
    // Accept both current project ids and legacy tab ids. Never interpret a
    // remote id as a local path. Check the folder again if it is no longer open.
    const owner = tabsRef.current.find(tab => mobileProjectId(tab) === command.projectId || tab.id === command.projectId);
    const quick = command.projectId === MOBILE_QUICK_TERMINAL_PROJECT_ID;
    const path = quick
      ? await experimentsDir().catch(() => null)
      : owner?.project?.path ?? mobileView.current.projectPaths.find(p => mobileProjectIdForPath(p) === command.projectId);
    if (!path) return false;
    const folder = await projectInfo(path).catch(() => null);
    if (!folder || dailyLockedRef.current) return false;
    const requested = command.terminalId;
    if (requested && !/^[A-Za-z0-9_-]{4,64}$/.test(requested)) return false;
    if (requested && (spawnOpts.current.has(requested) || terminals.getMeta(requested) ||
        tabsRef.current.some(tab => leaves(tab.root).some(node => node.term === requested)))) {
      return tabsRef.current.some(tab => tab.project && projectKey(tab.project.path) === projectKey(path) &&
        leaves(tab.root).some(node => node.term === requested));
    }
    const text = (command.text ?? command.agent ?? "").trim();
    let launch = parseAgentLaunch(text);
    const bareProgram = launch?.program === text;
    // The quick picker uses a canonical name. A desktop may have another
    // supported binary for this provider (for example agy vs antigravity).
    if (launch && bareProgram && !agentSessions.isAvailable(launch)) {
      launch = AGENTS[launch.agent].binaries.map(parseAgentLaunch)
        .find(candidate => candidate && agentSessions.isAvailable(candidate)) ?? launch;
    }
    const structured = launch && terminals.getAgentUi(launch.agent) && agentSessions.isAvailable(launch) ? launch : null;
    if (launch && !agentSessions.isAvailable(launch)) return false;
    const startup = bareProgram && launch ? launch.program : text;
    const term = createTerm({ cwd: folder.path, termId: requested, command: structured ? null : startup });
    if (launch && !structured) mobileRawLaunches.current.set(term, Date.now() + 15_000);
    try {
      if (structured) terminals.openThread(term, spawnFor(term), structured, "");
      else terminals.restore(term, spawnFor(term));
    } catch (error) {
      releaseTerm(term);
      throw error;
    }
    const root = leaf(term);
    const next: Tab = {
      id: uid("tab"), title: folder.name, project: folder, root, activeLeaf: root.id,
    };
    // Only the initiating phone changes focus. Keep the desktop user's place.
    mobileFocusedTerminalsRef.current.set(command.deviceId, term);
    setTabs(prev => [...prev, next]);
    setRecents(prev => pushRecent(prev, folder.path));
    return true;
  }, [createTerm, releaseTerm, spawnFor]);

  const deliverMobileInput = useCallback((term: string, input: MobileInput) => {
    const meta = terminals.getMeta(term);
    const known = !!meta || spawnOpts.current.has(term) ||
      tabsRef.current.some(tab => leaves(tab.root).some(node => node.term === term));
    const startingRaw = (mobileRawLaunches.current.get(term) ?? 0) > Date.now();
    const route = mobileInputRoute(input, meta, !!agentSessions.get(term), known, startingRaw);
    if (route === "wait") {
      if (known && (!meta || (meta.agentUi && !agentSessions.isActive(term))) && workspaceRecovery.get(term)) {
        wakeTerm(term);
      }
      return "wait";
    }
    mobileRawLaunches.current.delete(term);
    if (route === "agent") {
      if (!agentSessions.submit(term, input.text, input.images, "default", { preserveDraft: true })) return "rejected";
    } else if (route === "shell") {
      const draft = terminals.getDraft(term);
      terminals.submitTerminalInput(term, input.text);
      if (draft) terminals.setDraft(term, draft);
    } else return "rejected";
    if (!input.text.trimStart().startsWith("/")) resolveInbox(term);
    return "sent";
  }, [resolveInbox, wakeTerm]);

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
    let hasPairedDevice = mobileHasPairedRef.current;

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
        rejectedCommands: rejectedCommands.current.length ? rejectedCommands.current : undefined,
        // Same order as the desktop sidebar: pinned projects, then the most
        // recently used project first, and its newest thread first.
        projects: mobileProjects(mobileThreadOrder(tabsRef.current, mobileView.current.projectPins, tabActivity).map((tab) => ({
          id: mobileProjectId(tab),
          path: tab.project?.path ?? "",
          branch: tab.project?.branch ?? null,
          ...(tab.project ? mobileView.current.mobileInfo(tab.project.path) : {
            name: "Workspace", color: tabColorHex(tab.color) ?? tabColorHex(tab.group?.color),
          }),
          terminals: leaves(tab.root).flatMap((node) => {
            const meta = terminals.getMeta(node.term);
            const liveSession = agentSessions.get(node.term);
            const session = liveSession ?? agentSessions.hibernatedState(node.term);
            const savedPane = !meta && !session ? workspaceRecovery.get(node.term) : undefined;
            if (!meta && !session && !savedPane) return [];
            const isFocused = focusedTerms.has(node.term);
            const status = mobileTerminalStatus({
              exited: meta?.exited ?? false,
              agent: meta?.agent ?? null,
              busy: meta?.busy ?? false,
              pendingAgentTurn: terminals.hasPendingAgentTurn(node.term),
              structuredStatus: session?.authenticationRequired ? "waiting" :
                agentSessions.listedStatus(node.term) ?? session?.status ?? null,
            });
            const rawAgent = meta?.agent
              ? meta.agent.charAt(0).toUpperCase() + meta.agent.slice(1)
              : null;
            // Only project the messages that can fit in the phone preview.
            const maxConversationText = isFocused || !session ? 4_000 : 600;
            const conversation = mobileRecentMessages(session?.items ?? [], isFocused ? 6 : 2).map((item) => {
              const rawText = item.text.trim();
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
                sentAt: item.at,
                role: item.kind,
                text,
                streaming: item.kind === "assistant" && item.streaming || undefined,
              };
            }).filter((item) => item.text.length > 0);
            const experienceBudget = isFocused
              ? (allGzip ? 320_000 : 125_000)
              : 6_000;
            const experience = session
              ? mobileAgentExperience(session, isFocused, experienceBudget)
              : undefined;
            const backgroundWait = waitingForBackgroundWork(liveSession);
            if (session && experience && isFocused) {
              focusedExperienceByTerm.set(node.term, { session, experience });
            }
            const shellLabel = meta?.shellLabel || savedPane?.shell || "Terminal";
            const unreadOnDesktop = unreadTermIdsRef.current.has(node.term);
            const inbox = mobileInboxMembership({
              status,
              backgroundWait,
              unread: unreadOnDesktop,
              reviewed: mobileView.current.reviews.has(node.term),
              interrupted: getInterrupted().has(node.term),
              backgroundWaitInInbox: mobileView.current.backgroundWaitInInbox,
            });
            const reviewUntil = mobileView.current.reviews.get(node.term);
            return [{
              id: node.term,
              title: threadTitle(tab, session?.items.find(item => item.kind === "user")?.text,
                session?.label ?? rawAgent, meta?.shellLabel || savedPane?.shell || undefined),
              pinned: !!tab.pinned,
              inbox,
              inboxReview: mobileInboxReview({
                inbox, status, backgroundWait, unread: unreadOnDesktop, reviewUntil,
                spanMs: mobileView.current.inboxReviewMinutes * 60_000,
              }),
              backgroundWait: backgroundWait || undefined,
              shell: shellLabel,
              agent: session?.label ?? rawAgent,
              model: session?.model ?? null,
              status,
              mode: session ? "conversation" as const : "terminal" as const,
              terminalColumns: meta?.cols ?? 80,
              terminalRows: meta?.rows ?? 24,
              terminalOutput: !session && meta
                ? truncateUtf8Tail(terminals.dumpBufferPlainForMobile(node.term), isFocused ? 16_000 : 4_000)
                : undefined,
              unreadOnDesktop,
              markedUnread: markedUnread.current.has(node.term) || undefined,
              completionSeq: mobileCompletionSeqs.current.get(node.term) ?? 0,
              readCompletionSeq: readCompletionSeqsRef.current.get(node.term) ?? null,
              experience,
              history: mobileHistoryRef.current.get(node.term)?.rows,
              historyError: mobileHistoryRef.current.get(node.term)?.error,
              historyRequestId: mobileHistoryRef.current.get(node.term)?.requestId,
              scheduled: timedSendsRef.current.has(node.term) ? { at: timedSendsRef.current.get(node.term)![0].at }
                : scheduledSendsRef.current.has(node.term) ? { targetLabel: completionLabel(scheduledSendsRef.current.get(node.term)!) } : null,
              // Only serialize full slash-command/model catalogs for the focused tab.
              commands: isFocused
                ? mobileSlashCommands(session)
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
        }))),
      };
      const boundedSnapshot = withRecentMobileProjects(fitMobileWorkspaceSnapshot(snapshot, snapshotBudget),
        snapshotBudget, mobileView.current.projectPaths, mobileView.current.mobileInfo);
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
    const offAgents = agentSessions.subscribeAll(() => {
      schedule(250);
    });
    const offTerminals = termIds.map((termId) => terminals.subscribeSession(termId, () => {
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
      publish(true);
    };
    const retry = () => schedule(1_000);
    const read = () => publish(true);
    window.addEventListener("duckweed:mobile-read", read);
    window.addEventListener("duckweed:mobile-paired", paired);
    window.addEventListener("duckweed:mobile-refresh", paired);
    window.addEventListener("duckweed:mobile-workspace-refresh", paired);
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
    void mobileStatus().then((status) => {
      if (stopped || status.devices.length === 0) return;
      mobileHasPairedRef.current = true;
      mobileAllGzipRef.current = status.devices.every((device) => Boolean(device.supportsGzip));
      hasPairedDevice = true;
      schedule(50);
    }).catch((error) => {
      if (!stopped) console.error("mobile pairing status", error);
    });
    if (hasPairedDevice) publish(true);
    return () => {
      stopped = true;
      if (timer) window.clearTimeout(timer);
      window.removeEventListener("duckweed:mobile-paired", paired);
      window.removeEventListener("duckweed:mobile-refresh", paired);
      window.removeEventListener("duckweed:mobile-workspace-refresh", paired);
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
  }, [tabs, unreadTermIds, scheduledSends, timedSends, mobileInfo, projectPaths, reviews, interrupted, backgroundWaitInInbox, inboxReviewMinutes]);

  // The relay cannot open an inbound connection through a user's router, so
  // the desktop checks the small encrypted command queue while Duckweed runs.
  useEffect(() => {
    if (!TAURI_RUNTIME) return;
    let stopped = false;
    let polling = false;
    const handling = new Set<string>();
    const applied = new Set<string>();
    // Leave the encrypted input on the relay until its recipient is ready.
    // This also survives a WebView reload during agent startup.
    const waitingSince = new Map<string, number>();

    const poll = async () => {
      if (stopped || polling) return;
      polling = true;
      try {
        const commands = await mobilePollCommands();
        if (stopped) return;
        const commandKeys = new Set(commands.map(command => command.deviceId + ":" + command.commandId));
        for (const key of waitingSince.keys()) if (!commandKeys.has(key)) waitingSince.delete(key);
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
          const reject = (reason: string) => {
            const { deviceId, commandId } = command;
            rejectedCommands.current = [
              ...rejectedCommands.current.filter(item => item.deviceId !== deviceId || item.commandId !== commandId),
              { deviceId, commandId, reason },
            ].slice(-64);
            triggerWorkspaceRefresh = true;
          };
          try {
            if (!applied.has(key)) {
              if (command.missingImages) {
                reject("Some images did not reach the desktop. Send the message again.");
              } else if (command.kind === "refresh") {
                if (command.terminalId) {
                  mobileFocusedTerminalsRef.current.set(command.deviceId, command.terminalId);
                  if ((!terminals.getMeta(command.terminalId) || agentSessions.isHibernated(command.terminalId)) &&
                      workspaceRecovery.get(command.terminalId)) {
                    wakeTerm(command.terminalId);
                  }
                  agentSessions.refreshModels(command.terminalId);
                  mobileSentHistoryRef.current.delete(`${command.deviceId}:${command.terminalId}`);
                  triggerWorkspaceRefresh = true;
                } else {
                  mobileFocusedTerminalsRef.current.delete(command.deviceId);
                  triggerFullRefresh = true;
                }
              } else if (command.kind === "agent_control" && command.terminalId) {
                const liveSession = agentSessions.get(command.terminalId);
                const session = liveSession ?? agentSessions.hibernatedState(command.terminalId);
                if (!session && command.action === "schedule") reject("The agent is unavailable. Open the thread and schedule again.");
                if (!session && command.action === "side") reject("The agent is unavailable. Open the thread and try the side chat again.");
                if (!liveSession && ["model", "effort", "fast", "persistent"].includes(command.action ?? "")) {
                  if (session) wakeTerm(command.terminalId);
                  reject("The agent is waking up. Reopen the picker in a moment and try again.");
                }
                if ((command.action === "new_chat" || command.action === "resume") && session && liveSession?.status !== "idle") {
                  if (!liveSession) {
                    wakeTerm(command.terminalId);
                    reject("The agent is waking up. Try again in a moment.");
                  } else {
                    reject("The agent is busy. Try again when the current turn finishes.");
                  }
                }
                // Shells and raw CLI threads have no agent session but can still hold schedules.
                if (command.action === "cancel_schedule" &&
                    tabsRef.current.some(tab => leaves(tab.root).some(node => node.term === command.terminalId))) {
                  cancelSchedule(command.terminalId);
                  cancelTimedSend(command.terminalId);
                }
                if (session) {
                  const action = command.action;
                  if (action === "interrupt" && liveSession) agentSessions.interrupt(command.terminalId);
                  else if (action === "new_chat" && liveSession?.status === "idle") await agentSessions.newChat(command.terminalId);
                  else if (liveSession && (action === "fast" || action === "persistent")) {
                    if (!agentSessions.configureMode(command.terminalId, action, command.value === "on")) {
                      reject("This mode is unavailable right now. Check the current model and try again.");
                    }
                  } else if (liveSession && (action === "model" || action === "effort")) {
                    const choices = mobileSlashCommands(liveSession).find(row => row.name === `/${action}`)?.options ?? [];
                    if (choices.some(choice => choice.value === command.value)) agentSessions.configure(command.terminalId, action, command.value!);
                    else reject("That choice is no longer available. Reopen the picker and choose again.");
                  } else if (action === "history") {
                    try {
                      const rows = await mobileAgentHistory.list(session.agent, session.cwd);
                      mobileHistoryRef.current.set(command.terminalId, { rows: rows.slice(0, 60).map(row => ({ ...row, title: truncateUtf8(row.title, 240), path: "" })), error: null, requestId: command.commandId });
                    } catch (error) {
                      mobileHistoryRef.current.set(command.terminalId, { rows: [], error: String(error), requestId: command.commandId });
                    }
                  } else if (action === "resume" && command.value && liveSession?.status === "idle") {
                    const rows = await mobileAgentHistory.list(session.agent, session.cwd);
                    const selected = rows.find(row => row.id === command.value);
                    if (selected) {
                      mobileSentHistoryRef.current.delete(`${command.deviceId}:${command.terminalId}`);
                      await agentSessions.resume(command.terminalId, selected.id, selected.title);
                    }
                  } else if (action === "side" && (command.text?.trim() || command.images.length > 0)) {
                    if (!liveSession) {
                      wakeTerm(command.terminalId);
                      reject("The agent is waking up. Send the side message again in a moment.");
                    } else if (!agentSessions.submitSide(command.terminalId, command.text ?? "", command.images)) {
                      reject("The side chat is not available yet. Try again in a moment.");
                    }
                  } else if (action === "close_side") {
                    agentSessions.dismissSideQuestion(command.terminalId);
                  } else if (action === "schedule" && (command.text?.trim() || command.images.length > 0)) {
                    const timed = command.scheduledAt && command.scheduledAt > Date.now() && command.scheduledAt < Date.now() + 31 * 86_400_000;
                    const triggered = command.targetTerminalId && command.targetTerminalId !== command.terminalId && terminals.getMeta(command.targetTerminalId);
                    let accepted = false;
                    if (timed || (triggered && !triggered.exited)) {
                      if (timed) accepted = scheduleTimedSend(command.terminalId, { at: command.scheduledAt!, text: command.text ?? "", images: command.images });
                      else if (command.targetTerminalId) {
                        // A mobile prompt has its own payload. Never replace a local draft.
                        const target = agentSessions.get(command.targetTerminalId);
                        accepted = scheduleSend(command.terminalId, [{
                          termId: command.targetTerminalId, label: target?.label ?? "Terminal", detail: target?.cwd ?? "",
                        }], { text: command.text ?? "", images: command.images });
                      }
                    }
                    if (accepted) agentSessions.flushRecovery();
                    else reject("Schedule not saved. Check the time and make sure the target thread is available.");
                  }
                }
                triggerWorkspaceRefresh = true;
              } else if (command.kind === "create_terminal" && command.projectId) {
                if (!await createMobileThread(command)) reject("Could not start the thread. Check the folder, agent and desktop lock.");
                triggerWorkspaceRefresh = true;
              } else if (command.kind === "close_terminal" && command.terminalId) {
                window.dispatchEvent(new CustomEvent("duckweed:mobile-close-terminal", {
                  detail: { terminalId: command.terminalId },
                }));
                triggerWorkspaceRefresh = true;
              } else if (command.kind === "read" && command.terminalId) {
                acknowledgeTermFromMobile(command.terminalId, command.completionSeq);
              } else if (command.kind === "inbox" && command.terminalId) {
                // Same as the sidebar's Settle and Mark as unread buttons.
                const termId = command.terminalId;
                if (tabsRef.current.some(tab => leaves(tab.root).some(node => node.term === termId))) {
                  if (command.action === "settle") resolveInbox(termId);
                  else if (command.action === "unread") markUnread(termId);
                }
                triggerWorkspaceRefresh = true;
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
                const result = deliverMobileInput(command.terminalId, {
                  text: command.text ?? "", images: command.images, expectedMode: command.expectedMode,
                });
                if (result === "wait") {
                  const since = waitingSince.get(key) ?? Date.now();
                  if (Date.now() - since < 15_000) {
                    waitingSince.set(key, since);
                    handling.delete(key);
                    continue;
                  }
                }
                waitingSince.delete(key);
                if (result !== "sent") reject("Message not sent. Check that the original agent or terminal is ready, then retry.");
                triggerWorkspaceRefresh = true;
              }
              applied.add(key);
            }
            toAck.push({ deviceId: command.deviceId, commandId: command.commandId, key });
          } catch (error) {
            // A malformed or transiently failing command cannot strand earlier
            // acknowledgements or block commands from other devices in this batch.
            handling.delete(key);
            console.error("mobile command failed", command.kind, error);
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
  }, [createMobileThread, deliverMobileInput, acknowledgeTermFromMobile, resolveInbox, markUnread, cancelSchedule, cancelTimedSend, scheduleSend, scheduleTimedSend, wakeTerm]);

  /** Queue the phone notification for a finished turn or background wait. */
  const schedulePhoneCompletion = useCallback((
    termId: string,
    receipt: number,
    soundCue: number | null,
    turn: { agent: string | null; startedAt: number | null },
  ) => {
    const owner = tabsRef.current.find((tab) =>
      leaves(tab.root).some((node) => node.term === termId),
    );
    const details = agentSessions.completionDetails(termId);
    const meta = terminals.getMeta(termId);
    const rawAgent = turn.agent;
    const agent = details?.label ??
      (rawAgent ? rawAgent.charAt(0).toUpperCase() + rawAgent.slice(1) : "Agent");
    const startedAt = turn.startedAt;
    const project = owner?.project ? mobileView.current.mobileInfo(owner.project.path).name :
      (meta?.cwd.trim() ? basename(meta.cwd) : owner?.title ?? "Duckweed");
    const unreadAtCompletion = !isFocusedTerm(termId);
    const completedAt = Date.now();
    const completionKey = `${termId}:${receipt}`;
    const message = {
      agent,
      project,
      projectId: owner ? mobileProjectId(owner) : null,
      terminalId: termId,
      terminalTitle: meta?.title || null,
      kind: details?.needsAttention ? "attention" : "completed",
      response: details?.response ?? null,
      durationMs:
        details?.durationMs ??
        (startedAt === null ? null : Math.max(0, Date.now() - startedAt)),
      soundCue,
      // A completion that survives the desktop grace period is unread on
      // the phone, including an unattended selected terminal.
      unreadOnDesktop: true,
      completionSeq: receipt,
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
  }, [isFocusedTerm]);

  // Agent sessions can stay open after a turn finishes, so the tab activity
  // indicator follows outstanding work rather than the lifetime of the CLI.
  // Structured sessions announce their status directly; raw terminal agents
  // use the turn credits maintained by the terminal registry.
  useEffect(() => {
    let previousWaits = new Set(termIds.filter(id => waitingForBackgroundWork(agentSessions.get(id))));
    let previousWorking = lastWorkingAgents.current;
    // Settles outlive this effect: opening or closing another thread within
    // the settle window re-runs it and must not drop a pending release.
    const settles = backgroundSettleTimers.current;
    const syncWorkingAgents = () => {
      const waits = new Set(termIds.filter(id => waitingForBackgroundWork(agentSessions.get(id))));
      // A wait can end without a new turn, so the agent never reports another
      // completion. Release sends scheduled on it once it stays idle.
      for (const id of previousWaits) {
        if (waits.has(id)) continue;
        const seq = terminals.getMeta(id)?.completionSeq;
        const timer = window.setTimeout(() => {
          settles.delete(timer);
          completeScheduledSendsForTarget(id);
          // A quiet wait under Running skipped its unread mark. If the work
          // ended without a new turn reporting its own completion, the
          // thread is finished now and joins the Inbox like any other reply.
          // Another process may have started meanwhile, which keeps it Running.
          const state = agentSessions.get(id);
          const meta = terminals.getMeta(id);
          if (!mobileView.current.backgroundWaitInInbox && state?.status === "idle" &&
            !waitingForBackgroundWork(state) && meta?.completionSeq === seq) {
            // The phone may have read the quiet reply already. A new receipt
            // keeps that read from covering this completion.
            const receipt = nextMobileCompletionSeq(mobileCompletionSeqs.current.get(id));
            mobileCompletionSeqs.current.set(id, receipt);
            const cue = !dailyLockedRef.current && completionSoundEnabledRef.current ? chooseCompletionCue() : null;
            schedulePhoneCompletion(id, receipt, cue, { agent: meta?.agent ?? null, startedAt: null });
            dismiss(id);
            markedUnread.current.delete(id);
            updateUnread(new Set(unreadTermIdsRef.current).add(id));
          }
        }, BACKGROUND_SETTLE_MS);
        settles.add(timer);
      }
      // The process can be reported just after the turn ended. Hold back the
      // phone notification that is already counting down for that turn.
      if (!mobileView.current.backgroundWaitInInbox) {
        for (const id of waits) {
          if (!previousWaits.has(id)) cancelPendingMobileCompletionsForTerm(id);
        }
      }
      previousWaits = waits;
      setBackgroundWaits(prev =>
        prev.size === waits.size && [...prev].every(id => waits.has(id)) ? prev : waits);
      const next = new Set(termIds.filter(id => {
        const status = agentSessions.listedStatus(id);
        return status ? agentHasUnfinishedWork(status) : terminals.hasPendingAgentTurn(id);
      }));
      // A stopped, crashed or exited agent goes idle without reporting a turn
      // end. Sends scheduled after it would otherwise wait forever, so release
      // them once it stays idle. A real completion has already released them.
      for (const id of previousWorking) {
        if (next.has(id) || waits.has(id)) continue;
        const waiting = [...scheduledSendsRef.current.values()].some(send =>
          !send.triggered && completionTargets(send).some(target => target.targetTermId === id));
        if (!waiting) continue;
        const timer = window.setTimeout(() => {
          settles.delete(timer);
          completeScheduledSendsForTarget(id);
        }, BACKGROUND_SETTLE_MS);
        settles.add(timer);
      }
      previousWorking = next;
      lastWorkingAgents.current = next;
      setWorkingAgentTermIds((previous) => {
        if (
          previous.size === next.size &&
          [...previous].every((termId) => next.has(termId))
        ) {
          return previous;
        }
        return next;
      });
    };

    syncWorkingAgents();
    // Most notifications are streaming text. Check just the pane that
    // changed before reconciling scheduled sends and workspace-wide sets.
    const subscriptions = termIds.flatMap(id => {
      const checkActivity = () => {
        const status = agentSessions.listedStatus(id);
        const working = status ? agentHasUnfinishedWork(status) : terminals.hasPendingAgentTurn(id);
        if (working !== previousWorking.has(id) ||
            waitingForBackgroundWork(agentSessions.get(id)) !== previousWaits.has(id)) {
          syncWorkingAgents();
        }
      };
      return [agentSessions.subscribe(id, checkActivity), terminals.subscribeSession(id, checkActivity)];
    });
    return () => {
      for (const unsubscribe of subscriptions) unsubscribe();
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
        // Restoring a window can subscribe before the PTY is attached. Only
        // releaseTerm removes the persisted Inbox state of a closed thread.
        processState.current.delete(termId);
        return;
      }

      const previous = processState.current.get(termId);
      const agentState = agentSessions.get(termId);
      const current = {
        busy: meta.busy,
        exited: isSessionExited(meta.exited, agentState?.status),
        needsAttention: agentState?.status === "waiting" || agentState?.status === "error" ||
          !!agentState?.authenticationRequired,
        completionSeq: meta.completionSeq,
        completionStartedAt: meta.completionStartedAt,
        agent: meta.agent,
        agentUi: meta.agentUi !== null,
        processStartedAt: meta.processStartedAt,
      };
      processState.current.set(termId, current);
      if (!previous) return;

      if (current.completionSeq > previous.completionSeq) {
        completeScheduledSendsForTarget(termId);
      }

      const transition = inboxTransition(previous, current,
        hasPendingAutomaticApproval(agentState, automaticApprovalRef.current), inboxAttention.current.has(termId));
      if (transition === "resolved") resolveInbox(termId);
      if (transition !== "completed") return;
      if (current.needsAttention) inboxAttention.current.add(termId);
      else inboxAttention.current.delete(termId);
      const receipt = nextMobileCompletionSeq(mobileCompletionSeqs.current.get(termId));
      mobileCompletionSeqs.current.set(termId, receipt);
      const sessionExited = !previous.exited && current.exited;
      // A turn that ends on background work stays under Running unless the
      // user moved those waits to the Inbox, so it has not finished yet.
      const quietBackgroundWait = !sessionExited &&
        !mobileView.current.backgroundWaitInInbox && waitingForBackgroundWork(agentState);
      const completionCue =
        !dailyLockedRef.current &&
        completionSoundEnabledRef.current &&
        !quietBackgroundWait &&
        (sessionExited || shouldPlayCompletionSound(previous, current))
          ? chooseCompletionCue()
          : null;
      // Agent turns are also delivered to paired phones. The transport runs in
      // Rust so encryption keys never enter the WebView; structured sessions
      // contribute their settled assistant prose, while terminal-only agents
      // still produce an honest project-level completion without scraping ANSI.
      // A quiet wait is still Running, so the phone hears about it only when
      // the background work ends.
      if (current.completionSeq > previous.completionSeq && !quietBackgroundWait) {
        schedulePhoneCompletion(termId, receipt, completionCue, {
          agent: current.agent ?? previous.agent,
          startedAt: current.completionStartedAt ?? previous.processStartedAt,
        });
      }
      // Every eligible completion gets one cue. The shared audio player
      // coalesces simultaneous finishes, so several agents returning together
      // do not stack copies of the effect.
      if (completionCue !== null) playCompletionSound(completionCue, sessionExited ? -12 : 0);
      // Still running in the background: no flash, no unread mark, and so no
      // red taskbar badge. The real completion arrives when the work ends.
      if (quietBackgroundWait) return;
      if (!sessionExited && isFocusedTerm(termId) && completionHighlightsRef.current) {
        flashCompletion(termId, "focused");
      }
      // The selected thread may be open behind a draft or another window.
      // Every completion starts a fresh unread cycle, including this one. The
      // visible thread then reads itself after a short delay.
      dismiss(termId);
      markedUnread.current.delete(termId);
      // A second completion can supersede one that is still unread. Publish
      // the new receipt even when membership did not change.
      updateUnread(new Set(unreadTermIdsRef.current).add(termId));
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
    inboxAttention,
    resolveInbox,
    dismiss,
    completeScheduledSendsForTarget,
    flashCompletion,
    isFocusedTerm,
    isSelectedTerm,
    updateUnread,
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
   *   and suspending the machine under it would strand the turn. So does an
   *   idle agent still waiting on a background process (the amber triangle).
   * - A pane running an agent CLI in the terminal stays "busy" for as long as
   *   the CLI is open, so outstanding turns are what count instead.
   * - Anything else is an ordinary command: `busy` means a child process.
   */
  const probeActivity = useCallback((): powerWatch.BusyEntry[] => {
    const entries: powerWatch.BusyEntry[] = [];
    for (const tab of tabsRef.current) {
      const panes = leaves(tab.root);
      panes.forEach(node => {
        const where = threadName(tab, node.term);

        // The session speaks for itself, so read it before the terminal meta:
        // a live agent waiting on background work must never be skipped.
        const agent = agentSessions.get(node.term);
        if (agent) {
          const reason = powerWatch.agentBusyReason(agent);
          if (reason) entries.push({ termId: node.term, label: `${where} · ${agent.label}`, reason });
          return;
        }

        const meta = terminals.getMeta(node.term);
        if (!meta || meta.exited) return;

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
      panes.forEach(({ term }) => {
        if (activeIds.has(term)) return;
        // A schedule paused for another conversation cannot send, so it must not hold off sleep.
        const agentState = agentSessions.get(term) ?? agentSessions.hibernatedState(term);
        const completion = scheduledSendsRef.current.get(term);
        const scheduled = (!!completion && !schedulePaused(completion, agentState)) ||
          nextDeliverableAt(timedSendsRef.current.get(term), agentState) !== null;
        const preparing = agentSessions.isPreparingPrompt(term);
        if (!scheduled && !preparing) return;

        const where = threadName(tab, term);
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
        if (tab.id !== activeTabIdRef.current) terminals.clearAllBlockSelections();
        reviewTerm(termId);
        showThread(tab.id);
        terminals.focus(termId);
      }),
    [reviewTerm, showThread],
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

  const openSibling = useCallback((kind: "agent" | "terminal", shellId?: string) => {
    const source = currentTab();
    if (!source || dailyLockedRef.current) return;
    const sourceId = findLeaf(source.root, source.activeLeaf)?.term;
    const sourceAgent = sourceId && agentSessions.get(sourceId);
    const cwd = sourceAgent ? sourceAgent.cwd : inheritCwd();
    const launch = kind === "agent" && sourceId ? agentSessions.freshLaunch(sourceId) : null;
    if (!cwd || (!source.project && !sourceAgent && homeRef.current)) {
      const path = lastProject.current ?? listedRecents[0];
      if (path) bus.emit("thread:open", { mode: "new", path });
      else showProjects();
      return;
    }
    const folder = source.project ?? provisionalProject(cwd);
    const shell = shellId ?? shellRef.current;
    const term = createTerm({ cwd, shell });
    const root = leaf(term);
    const next: Tab = {
      id: uid("tab"), title: folder.name, root, activeLeaf: root.id,
      project: folder,
    };
    if (launch) {
      terminals.openThread(term, { cwd, shell }, launch, "", { exactSettings: true });
    } else {
      terminals.restore(term, spawnFor(term));
    }
    setTabs(prev => [...prev, next]);
    showThread(next.id);
  }, [currentTab, createTerm, inheritCwd, spawnFor, showProjects, showThread, listedRecents]);
  const removeThreads = useCallback((closing: Tab[], wholeProject: boolean) => {
    const latest = tabsRef.current;
    const ids = new Set(closing.map(tab => tab.id));
    const terms = new Set(closing.flatMap(tab => leaves(tab.root).map(node => node.term)));
    // Tear down cross-thread triggers before stopping any agents. A shutdown
    // notification must never deliver a message from a project being closed.
    for (const [source, send] of scheduledSendsRef.current) {
      if (terms.has(source) || completionTargets(send).some(target => terms.has(target.targetTermId))) cancelSchedule(source);
    }
    for (const term of terms) releaseTerm(term);
    const remaining = latest.filter(tab => !ids.has(tab.id));
    if (!remaining.length) {
      const root = leaf(createTerm({ cwd: null }));
      const fresh: Tab = {
        id: uid("tab"), title: "Terminal 1", root, activeLeaf: root.id, project: null,
      };
      setTabs([fresh]);
      setActiveTabId(fresh.id);
      showProjects();
      return;
    }
    setTabs(remaining);
    const active = activeTabIdRef.current;
    if (!ids.has(active)) return;
    const order = inboxNavigation(navigationOrder(latest, projectPins, tabActivity), inboxOrder.current);
    const index = order.findIndex(tab => tab.id === active);
    const next = order.slice(index + 1).find(tab => !ids.has(tab.id))
      ?? order.slice(0, index).reverse().find(tab => !ids.has(tab.id));
    setActiveTabId((next ?? remaining[0]).id);
    if (wholeProject || !next) showProjects();
  }, [cancelSchedule, createTerm, inboxOrder, projectPins, releaseTerm, showProjects]);

  const closeProject = useCallback(async (path: string) => {
    const key = projectKey(path);
    const matching = () => tabsRef.current.filter(tab => tab.project && projectKey(tab.project.path) === key);
    const closing = matching();
    if (!closing.length) return;
    const terms = new Set(closing.flatMap(tab => leaves(tab.root).map(node => node.term)));
    const pinned = closing.filter(tab => tab.pinned).length;
    const schedules = [...terms].reduce((n, term) => n + (timedSendsRef.current.get(term)?.length ?? 0), 0)
      + [...scheduledSendsRef.current].filter(([source, send]) => terms.has(source) ||
        completionTargets(send).some(target => terms.has(target.targetTermId))).length;
    const count = closing.length;
    // Only ask when closing would interrupt something: a working agent or
    // subagent, a busy shell, a linked schedule, or a pinned thread.
    const busy = await terminals.anyHasCloseBlockingWork([...terms]);
    const ok = !busy && !schedules && !pinned ? true : await confirmCloseRunning({
      title: "Close " + appearance.name(path) + "?",
      message: [
        "Close " + count + (count === 1 ? " thread" : " threads") +
          (pinned ? " (" + pinned + " pinned)" : "") + " in " + path + "?",
        "This stops running agents and terminals and discards unsent drafts.",
        schedules ? "This also cancels " + schedules + (schedules === 1 ? " linked schedule." : " linked schedules.") : "",
        "Files and project pins stay in place.",
      ].filter(Boolean).join(" "),
      confirmLabel: "Close project",
    });
    if (!ok) return;
    // A mobile client can add threads while confirmation is open. Only close
    // the sessions actually covered by the confirmation.
    const confirmed = matching().filter(tab => leaves(tab.root).every(node => terms.has(node.term)));
    if (confirmed.length) removeThreads(confirmed, true);
  }, [removeThreads, appearance.name]);
  const projects = { appearance, pinned: pinnedKeys, open: openKeys, togglePin: toggleProjectPin, close: closeProject };

  const closeTab = useCallback(
    // `confirmed`: the phone already asked. Nobody may be at the desktop to
    // answer a second dialog, and the close would silently never happen.
    async (tabId: string, confirmed = false) => {
      const prev = tabsRef.current;
      const tab = prev.find((t) => t.id === tabId);
      if (!tab) return;

      // Pinned tabs always ask first — they are sticky by design.
      if (tab.pinned && !confirmed) {
        const ok = await confirmCloseRunning({
          title: "Close pinned thread?",
          message: `“${tab.title}” is pinned. Close it anyway?`,
          confirmLabel: "Yes, close",
        });
        if (!ok) return;
      }

      const termsToCheck = leaves(tab.root).map(n => n.term);
      if (!confirmed && await terminals.anyHasCloseBlockingWork(termsToCheck)) {
        const agent = terminals.runningAgentLabel(termsToCheck);
        const ok = await confirmCloseRunning({
          title: "Close thread?",
          message: agent
            ? `${agent} is still open in this thread. Closing ends the session.`
            : termsToCheck.length === 1
              ? "You have a process running in this thread."
              : "You have processes running in this thread.",
          confirmLabel: "Yes, close",
          allowDontShowAgain: true,
        });
        if (!ok) return;
      }

      // Re-read after the dialog — the user may have restructured tabs meanwhile.
      const latest = tabsRef.current;
      const still = latest.find((t) => t.id === tabId);
      if (!still || leaves(still.root).some(node => !termsToCheck.includes(node.term))) return;

      removeThreads([still], false);
    },
    [removeThreads],
  );

  // Close threads once they sit unused for the configured number of days.
  // Pinned threads, Inbox items, scheduled sends and running work stay open.
  useUnusedThreadCleanup({
    tabs, active: activeTerm, enabled: closeUnusedThreads, days: unusedThreadDays,
    keep: () => {
      const keep = new Set([...unreadTermIdsRef.current, ...mobileView.current.reviews.keys(), ...getInterrupted().keys()]);
      for (const [term, sends] of timedSendsRef.current) if (sends.length) keep.add(term);
      for (const [source, send] of scheduledSendsRef.current) {
        keep.add(source);
        for (const target of completionTargets(send)) keep.add(target.targetTermId);
      }
      return keep;
    },
    close: closing => removeThreads(closing, false),
  });

  // Suspend idle background agent sessions that are not active, running, in
  // the Inbox, owning a dev server, or about to fire a scheduled send.
  const { suspendIdleNow } = useThreadSleep({
    tabs,
    active: home || settingsActive || dailyLocked ? null : activeTerm,
    enabled: sleepIdleThreads && !dailyLocked,
    idleMinutes: sleepIdleMinutes,
    inInbox: (termId) =>
      unreadTermIdsRef.current.has(termId) || mobileView.current.reviews.has(termId),
    isMobileFocused: (termId) => {
      for (const focused of mobileFocusedTerminalsRef.current.values()) {
        if (focused === termId) return true;
      }
      return false;
    },
    listeningPortOwners: () => listeningPortOwnersRef.current,
    scheduledSends: () => scheduledSendsRef.current,
    timedSends: () => timedSendsRef.current,
  });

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

  const selectTab = useCallback((id: string) => {
    const viewChanged = homeRef.current || settingsActiveRef.current || id !== activeTabIdRef.current;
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
    if (term) reviewTerm(term);
    if (tab) showThread(id);
  }, [reviewTerm, flashCompletion, showThread]);

  const openSettings = useCallback(() => {
    navigationVersion.current++;
    terminals.clearAllBlockSelections();
    setSettingsActive(true);
  }, []);

  const closeSettings = useCallback(() => {
    setSettingsActive(false);
  }, []);

  const selectTabIndex = useCallback((index: number) => {
    const tab = inboxNavigation(recentTabs(), inboxOrder.current)[index];
    if (tab) selectTab(tab.id);
  }, [inboxOrder, selectTab, recentTabs]);

  const cycleTab = useCallback((step: 1 | -1) => {
    const visible = inboxNavigation(recentTabs(), inboxOrder.current);
    if (!visible.length) return;
    const index = visible.findIndex(tab => tab.id === activeTabIdRef.current);
    const start = index < 0 && step === -1 ? 0 : index;
    selectTab(visible[(start + step + visible.length) % visible.length].id);
  }, [inboxOrder, selectTab, recentTabs]);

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
    // Preserve the welcome screen until the first command.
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
        setThreadError("Could not open " + path + ". Check the folder and try again.");
        void checkProjects([path]);
        return;
      }

      lastProject.current = info.path;
      setRecents((prev) => pushRecent(prev, info.path));

      if (options.newTab && !isEmptyWorkspace(tabsRef.current)) {
        // Spawning straight into the folder beats spawning then `cd`-ing.
        const term = createTerm({ cwd: info.path });
        const root = leaf(term);
        const tab: Tab = {
          id: uid("tab"),
          title: info.name,
          root,
          activeLeaf: root.id,
          project: info,
        };
        setTabs(prev => [...prev, tab]);
        showThread(tab.id);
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
      showThread(tab.id);
    },
    [cdPane, checkProjects, createTerm, currentTab, showThread],
  );

  const resolveThreadLaunch = ({ agent, projectLaunch }: ThreadStart, installed: ReadonlySet<string> | null) => {
    // A probe may have completed since the project was selected.
    if (projectLaunch) return agentSessions.isAvailable(projectLaunch) ? projectLaunch : null;
    const program = agent && (AGENTS[agent].binaries.find(binary => installed?.has(binary)) ?? AGENTS[agent].binaries[0]);
    const launch = program ? parseAgentLaunch(program) : null;
    if (agent && !customAgentUi[agent]) {
      throw new Error("Enable Custom Agent UI for " + AGENTS[agent].label + " in Settings.");
    }
    if (agent && (!launch || !agentSessions.isAvailable(launch))) {
      throw new Error(AGENTS[agent].label + " was not found on PATH.");
    }
    return launch;
  };

  const prepareThreadStart = (
    { agent, draft, resume, switchFrom }: ThreadStart,
    info: ProjectInfo,
    launch: ReturnType<typeof parseAgentLaunch>,
  ) => {
    const tab = currentTab();
    const candidate = tab?.root.kind === "leaf" ? tab.root : null;
    const meta = candidate && terminals.getMeta(candidate.term);
    if (resume && agent) {
      const allTerms = tabsRef.current.flatMap((t) => leaves(t.root).map((node) => node.term));
      const existing = allTerms.find((id) => {
        const session = agentSessions.get(id) ?? agentSessions.hibernatedState(id);
        return session?.agent === agent && session.sessionId === resume.id &&
          projectKey(session.cwd) === projectKey(info.path);
      });
      if (existing) {
        bus.emit("term:reveal", { termId: existing });
        return null;
      }
    }
    // A provider switch is an editable draft, never a command or an automatic
    // send. Re-read after probing so a slow lookup cannot steal a different tab.
    if (switchFrom && (candidate?.term !== switchFrom || !isSelectedTerm(switchFrom) ||
        settingsActiveRef.current || !meta || !launch)) return null;
    const source = switchFrom ? agentSessions.get(switchFrom) : null;
    if (switchFrom && meta?.agentUi && !source) throw new Error("Wait for this agent to finish starting.");
    if (source && source.agent === agent) return null;
    if (source?.loadingHistory) throw new Error("Wait for the conversation to finish loading.");
    const nextDraft = switchFrom
      ? (source ? agentSessions.getDraft(switchFrom) : terminals.getDraft(switchFrom))
      : draft;
    const bound = candidate && (scheduledSendsRef.current.has(candidate.term) ||
      timedSendsRef.current.has(candidate.term) ||
      [...scheduledSendsRef.current.values()].some(item => completionTargets(item).some(target => target.targetTermId === candidate.term)));
    const available = !!tab && !!candidate && !bound && !tab.pinned && !tab.group && isAutoTitle(tab);
    const sameFolder = !!tab?.project && projectKey(tab.project.path) === projectKey(info.path);
    // Never dispose of an established agent, a used shell, or a target of a
    // schedule. An unused agent (idle or still starting) can be exchanged without accumulating rows.
    const swapBlank = available && sameFolder && source &&
      (source.status === "idle" || source.status === "starting") &&
      !source.pending.length && !source.permission && !source.goal && !source.sideConversation &&
      !source.items.some(item => item.kind !== "notice") && !meta?.ran && !meta?.busy &&
      !terminals.getDraft(candidate.term);
    const reuseShell = available && !meta?.agentUi && !meta?.busy && !meta?.ran && !meta?.exited &&
      (!terminals.getDraft(candidate.term) || switchFrom === candidate.term) &&
      (isEmptyWorkspace(tabsRef.current) || (launch && sameFolder && meta && projectKey(meta.cwd) === projectKey(info.path)));
    const root = reuseShell ? candidate : leaf(createTerm({ cwd: info.path }));
    return {
      tab,
      candidate,
      source,
      draft: nextDraft,
      swapBlank,
      reuseShell,
      root,
      needsCd: Boolean(reuseShell && !tab?.project),
    };
  };

  const finalizeThreadStart = (
    { resume, send, switchFrom, projectLaunch }: ThreadStart,
    info: ProjectInfo,
    launch: ReturnType<typeof parseAgentLaunch>,
    plan: NonNullable<ReturnType<typeof prepareThreadStart>>,
  ) => {
    const { tab, candidate, source, draft, swapBlank, reuseShell, root } = plan;
    if (launch) {
      try {
        terminals.openThread(root.term, { cwd: info.path, shell: shellRef.current },
          { ...launch, resumeId: resume?.id ?? null, prompt: send ? draft ?? null : null }, draft ?? "", {
            images: source && switchFrom ? agentSessions.getDraftImages(switchFrom) : undefined,
            exactSettings: !!projectLaunch,
            continuation: continuationFrom(source),
            onPromptAccepted: send ? handoffAccepted : undefined,
          });
        if (reuseShell && switchFrom) terminals.setDraft(root.term, "");
      } catch (reason) {
        if (!reuseShell) releaseTerm(root.term);
        throw reason;
      }
    }
    const title = resume?.title.trim().slice(0, 110) || info.name;
    if ((reuseShell || swapBlank) && tab) {
      if (swapBlank && candidate) releaseTerm(candidate.term);
      updateTab(tab.id, t => ({ ...t, project: info, title, root, activeLeaf: root.id }));
      showThread(tab.id);
    } else {
      const next: Tab = { id: uid("tab"), title, root, activeLeaf: root.id, project: info };
      setTabs(prev => [...prev, next]);
      showThread(next.id);
    }
    lastProject.current = info.path;
    setRecents(prev => pushRecent(prev, info.path));
  };

  const startThread = async (options: ThreadStart) => {
    const { path, agent, draft, worktree, destination } = options;
    if (!TAURI_RUNTIME) throw new Error("Opening a local thread requires the desktop app.");
    if (dailyLockedRef.current) return;
    if (destination) {
      const target = agentSessions.get(destination.term);
      if (!target || target.sessionId !== destination.sessionId || target.agent !== agent ||
        projectKey(target.cwd) !== projectKey(path) || !draft || target.authenticationRequired ||
        target.loadingHistory || !["idle", "working"].includes(target.status) ||
        !agentSessions.submit(destination.term, draft, [], "default", { preserveDraft: true })) {
        throw new Error("This conversation is no longer available. Choose another thread.");
      }
      agentSessions.flushRecovery();
      bus.emit("term:reveal", { termId: destination.term });
      handoffAccepted(destination.term);
      return;
    }
    const installed = agent ? (agentSessions.getAvailablePrograms() ?? await agentSessions.probeAvailability()) : null;
    const launch = resolveThreadLaunch(options, installed);
    if (dailyLockedRef.current) return;
    const current = currentTab();
    const cachedInfo = !worktree && current?.project && projectKey(current.project.path) === projectKey(path)
      ? current.project
      : null;
    const info = worktree ? await createWorktree(path, worktree) : (cachedInfo ?? await projectInfo(path));
    if (dailyLockedRef.current) return;
    const plan = prepareThreadStart(options, info, launch);
    if (!plan) return;
    if (plan.needsCd) await cdPane(plan.root.term, info.path);
    finalizeThreadStart(options, info, launch, plan);
  };

  function openSelectedProject(path: string) {
    openDirect(projectLaunch ? { path, agent: projectLaunch.agent, projectLaunch } : { path, agent: null });
  }

  function reportOpenError(reason: unknown) {
    setThreadError(reason instanceof Error ? reason.message : String(reason));
  }

  function openDirect(options: ThreadStart) {
    if (dailyLockedRef.current) return;
    const tab = currentTab();
    const knownProject = !options.worktree && !options.destination && !options.resume &&
      tab?.project && projectKey(tab.project.path) === projectKey(options.path)
      ? tab.project
      : null;
    const installed = options.agent ? agentSessions.getAvailablePrograms() : null;
    if (TAURI_RUNTIME && !opening.current && knownProject && (!options.agent || installed !== null)) {
      setThreadError(null);
      try {
        const launch = resolveThreadLaunch(options, installed);
        const plan = prepareThreadStart(options, knownProject, launch);
        if (plan) finalizeThreadStart(options, knownProject, launch, plan);
        return;
      } catch (error) {
        reportOpenError(error);
        void checkProjects([options.path]);
        return;
      }
    }
    void openLocalThread(options);
  }

  async function openLocalThread(options?: ThreadStart) {
    if (opening.current || dailyLockedRef.current) return;
    opening.current = true;
    setOpeningProject(true);
    setThreadError(null);
    try {
      // Keep the controls disabled while the quick terminal's folder is created.
      const start = options ?? { path: await experimentsDir(), agent: null };
      await startThread(start);
    } catch (error) {
      reportOpenError(error);
      if (options) void checkProjects([options.path]);
    } finally {
      opening.current = false;
      setOpeningProject(false);
    }
  }

  /**
   * A plain shell in Duckweed's own scratch folder. The folder is an ordinary
   * project, so repeated clicks add terminals under the same sidebar entry.
   */
  function openQuickTerminal() {
    if (opening.current || dailyLockedRef.current) return;
    setSettingsActive(false);
    if (!TAURI_RUNTIME) return reportOpenError("Opening a local terminal requires the desktop app.");
    void openLocalThread();
  }

  // Leave a thread for the next Inbox thread never opened, or for the new
  // thread page when none is left or the Inbox is not the visible list.
  const leaveForNextInbox = useCallback((termId: string, order: readonly string[] | null) => {
    const next = order && nextInboxThread(order, termId, unreadTermIdsRef.current, markedUnread.current,
      inboxOrder.current ?? []);
    const target = next && tabsRef.current.find(tab => leaves(tab.root).some(node => node.term === next));
    if (target) selectTab(target.id);
    else showProjects();
  }, [inboxOrder, markedUnread, unreadTermIdsRef, selectTab, showProjects]);

  // Settling the open thread from the Inbox moves on like a reply does.
  // A thread settled from another row or from the phone stays where it is.
  const settleThread = useCallback((termId: string) => {
    const order = inboxOrder.current;
    const leaving = !!order?.includes(termId) && isSelectedTerm(termId) &&
      !settingsActiveRef.current && !dailyLockedRef.current;
    resolveInbox(termId);
    if (!leaving) return;
    leaveForNextInbox(termId, order);
  }, [inboxOrder, isSelectedTerm, resolveInbox, leaveForNextInbox]);

  useEffect(() => {
    const offOpen = bus.on("thread:open", request => {
      if (dailyLockedRef.current || settingsActiveRef.current) return;
      if (request.mode !== "new") setLauncher(request);
      else if (request.path) openDirect({ path: request.path, agent: request.agent ?? null,
        switchFrom: request.agent ? request.term : undefined });
      else showProjects();
    });
    const offProvider = bus.on("thread:provider", ({ termId, agent }) => {
      if (!isSelectedTerm(termId) || settingsActiveRef.current) return;
      const path = agentSessions.get(termId)?.cwd ?? inheritCwd();
      if (path) openDirect({ path, agent, switchFrom: termId });
      else showProjects();
    });
    const offSent = bus.on("thread:sent", ({ termId }) => {
      if (!isSelectedTerm(termId) || settingsActiveRef.current || dailyLockedRef.current) return;
      // Capture the choices at submission, before a later edit or turn can
      // change them. A project selection always starts a blank conversation.
      const launch = agentSessions.freshLaunch(termId);
      if (launch) setLastSentLaunch(projectAgentLaunch(launch));
      const order = inboxOrder.current;
      const replying = !!order?.includes(termId);
      const first = agentSessions.get(termId)?.items.find(item => item.kind === "user");
      const title = threadTitle(activeTab, first?.text, activeTitle);
      resolveInbox(termId);
      // With the setting off, the sent thread stays open in place.
      if (!advanceAfterSendRef.current) return;
      const departure = ++navigationVersion.current;
      minimizeThread(termId, tabColorHex(projectColor), title, replying, () => {
        if (departure !== navigationVersion.current || !isSelectedTerm(termId) ||
            settingsActiveRef.current || dailyLockedRef.current) return;
        leaveForNextInbox(termId, order);
      });
    });
    return () => { offOpen(); offProvider(); offSent(); };
  });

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
        title: "Open project folder",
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
      if (TAURI_RUNTIME) {
        void agentSessions.probeAvailability();
        warmClaudeSettings();
      }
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
            // Keep the path and the provisional tab. The catalog rechecks availability.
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
    void getCurrentWindow().setTitle(displayProject ? `Duckweed - ${displayProject.name}` : "Duckweed");
  }, [displayProject]);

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
    if (!reviewProject?.is_git) setReviewTarget(null);
  }, [reviewProject]);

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
    checkpointInbox();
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
      advanceAfterSend,
      inboxReviewMinutes,
      backgroundWaitInInbox,
      closeUnusedThreads,
      unusedThreadDays,
      sleepIdleThreads,
      sleepIdleMinutes,
      autoNameThreads,
      codexCapacityReply,
      autoApproveLockedRequests,
      automaticApproval,
      inputMode,
      confirmCloseRunning: confirmCloseRunningPref,
      askResumeInterrupted,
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
    advanceAfterSend,
    inboxReviewMinutes,
    backgroundWaitInInbox,
    closeUnusedThreads,
    unusedThreadDays,
    sleepIdleThreads,
    sleepIdleMinutes,
    autoNameThreads,
    codexCapacityReply,
    autoApproveLockedRequests,
    automaticApproval,
    inputMode,
    confirmCloseRunningPref,
    askResumeInterrupted,
    toolsOpen,
    toolsWidth,
    tabs,
    activeTabId,
  ]);

  const bootRestoreDoneRef = useRef(false);
  useEffect(() => {
    if (!booted || dailyLocked || bootRestoreDoneRef.current) return;
    let cancelled = false;
    const restore = (liveNativeIds: ReadonlySet<string>, unexpected = false) => {
      if (cancelled || dailyLockedRef.current || bootRestoreDoneRef.current) return;
      bootRestoreDoneRef.current = true;
      const now = Date.now();
      // Restoring an agent overwrites the record of what it was doing.
      if (unexpected) {
        markInterrupted(findInterrupted(workspaceRecovery.entries(), liveNativeIds, now));
        setResumeDialog(getInterrupted().size > 0);
      }
      for (const termId of tabsRef.current.flatMap((tab) => leaves(tab.root).map((node) => node.term))) {
        const saved = workspaceRecovery.get(termId);
        if (!saved) continue;
        if (!sleepIdleThreadsRef.current) {
          terminals.restore(termId, spawnFor(termId));
          continue;
        }
        const mustWake = shouldRestoreAtBoot({
          termId,
          saved,
          activeTerm: homeRef.current || settingsActiveRef.current ? null : activeTermRef.current,
          hasLiveNativeProcess: liveNativeIds.has(termId),
          hasTriggeredSchedule: scheduledSendsRef.current.get(termId)?.triggered === true &&
            !schedulePaused(scheduledSendsRef.current.get(termId)!, agentSessions.hibernatedState(termId)),
          nextTimedAt: nextDeliverableAt(timedSendsRef.current.get(termId), agentSessions.hibernatedState(termId)),
          now,
        });
        if (mustWake) {
          terminals.restore(termId, spawnFor(termId));
        }
      }
    };
    if (TAURI_RUNTIME) {
      void Promise.all([agentProcLiveIds().catch(() => [] as string[]), unexpectedExit])
        .then(([ids, unexpected]) => restore(new Set(ids), unexpected));
    } else {
      restore(new Set());
    }
    return () => { cancelled = true; };
  }, [booted, dailyLocked, spawnFor]);

  useEffect(() => {
    if (!booted) return;
    workspaceRecovery.prune(termIds);
  }, [booted, termIdsKey]);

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
  const focusKey = !home && !settingsActive && activeTab ? `${activeTab.id}:${activeTab.activeLeaf}` : "";
  useEffect(() => {
    if (!focusKey) return;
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
        saveStatistics();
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
  const compact = useMemo(() => window.matchMedia("(max-width: 980px)"), []);
  const narrow = useSyncExternalStore(useCallback((notify: () => void) => {
    compact.addEventListener("change", notify);
    return () => compact.removeEventListener("change", notify);
  }, [compact]), () => compact.matches);
  const sidebarVisible = threadsOpen && !dailyLocked && !settingsActive && !(narrow && toolsOpen);

  // ------------------------------------------------- onboarding and tour

  const startTour = useCallback(() => {
    toolsBeforeTour.current = toolsOpen;
    setTourOpen(true);
  }, [toolsOpen]);
  const finishOnboarding = useCallback(({ tour }: { tour: boolean }) => {
    // Declining the tour dismisses it for good. It stays in the command palette.
    const next = { panels: true, tour: !tour };
    saveOnboarding(next);
    setOnboarding(next);
    if (tour) startTour();
  }, [startTour]);
  const closeTour = useCallback(() => {
    setTourOpen(false);
    saveOnboarding({ panels: true, tour: true });
    setOnboarding({ panels: true, tour: true });
    // The tools step opens the panel. Leave the window the way it was found.
    if (toolsBeforeTour.current !== null) setToolsOpen(toolsBeforeTour.current);
    toolsBeforeTour.current = null;
  }, []);
  const requireTourSurface = useCallback((surface: "sidebar" | "tools") => {
    setSettingsActive(false);
    if (surface === "sidebar") {
      if (narrow) setToolsOpen(false);
      setThreadsOpen(true);
    } else {
      setToolsSection("files");
      setToolsOpen(true);
    }
  }, [narrow]);
  const toggleSidebar = useCallback(() => {
    if (narrow && toolsOpen) {
      setToolsOpen(false);
      setThreadsOpen(true);
    } else {
      setThreadsOpen(open => !open);
    }
  }, [narrow, toolsOpen]);

  const observePorts = useCallback((ports: readonly AppPort[]) => {
    listeningPortOwnersRef.current = new Set(ports.map((port) => port.owner_id));
    setSharedPortActive(ports.some((port) => port.forward !== null));
  }, []);

  const observeProcessPanel = useCallback((snapshot: ProcessSnapshot) => {
    const stalled = agentSessions.observeProcesses(snapshot);
    if (stalled) observePorts(snapshot.ports);
    return stalled;
  }, [observePorts]);

  useEffect(() => {
    if (!TAURI_RUNTIME) return;
    let disposed = false;
    let nextProcessScan = 0;
    const refresh = () => {
      // Every fourth port poll also checks for jobs without a listening port.
      const scan = Date.now() >= nextProcessScan && agentSessions.activeTermIds().length > 0;
      if (scan) nextProcessScan = Date.now() + 10_000;
      const request = scan ? processesList().then(snapshot => {
        if (!disposed) agentSessions.observeProcesses(snapshot);
        return snapshot;
      }) : portsList();
      void request.then(snapshot => {
        if (!disposed) observePorts(snapshot.ports);
      }).catch(() => {
        // Keep the last known state if a scan fails.
      });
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

  /** Hand a path from the explorer to the prompt of the focused pane. */
  const insertPath = useCallback(
    (path: string) => {
      const tab = currentTab();
      const node = tab ? findLeaf(tab.root, tab.activeLeaf) : null;
      if (!node || !tab) return;
      if (homeRef.current) {
        selectTab(tab.id);
        requestAnimationFrame(() => {
          if (isSelectedTerm(node.term)) terminals.paste(node.term, /\s/.test(path) ? '"' + path + '"' : path);
        });
        return;
      }
      terminals.paste(node.term, /\s/.test(path) ? `"${path}"` : path);
      terminals.focus(node.term);
    },
    [currentTab, isSelectedTerm, selectTab],
  );

  /** `cd` the focused pane, the same way opening a project moves its panes. */
  const cdActivePane = useCallback(
    (path: string) => {
      const tab = currentTab();
      const node = tab ? findLeaf(tab.root, tab.activeLeaf) : null;
      if (homeRef.current) bus.emit("thread:open", { mode: "new", path });
      else if (node) void cdPane(node.term, path);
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

  // Agent responses link to source files the OS would run; show them here.
  useEffect(
    () =>
      bus.on("file:open", ({ path, line }) => {
        void openExplorerFile(path, line ? { line, column: 0, matchLength: 0 } : null);
      }),
    [openExplorerFile],
  );

  // ----------------------------------------------------------- shortcuts

  const actions = {
    toggleSidebar,
    showProjects,
    openSibling,
    closeSettings,
    closeTab,
    cycleTab,
    selectTabIndex,
    openProject,
    applyFontSize,
    toggleHighlight,
    currentTab,
    setPaletteOpen,
    setReviewTarget,
    setToolsOpen,
  };
  const actionsRef = useRef(actions);
  actionsRef.current = actions;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const a = actionsRef.current;
      const tab = a.currentTab();
      const activeLeaf = homeRef.current ? null : tab?.activeLeaf ?? null;
      const activeTerm = tab && activeLeaf ? (findLeaf(tab.root, activeLeaf)?.term ?? null) : null;
      const ctrl = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();

      const take = () => {
        e.preventDefault();
        e.stopPropagation();
      };

      // OS window fullscreen. Handle this before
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
      if (document.querySelector(".onboarding, .approval-consent-backdrop, .confirm-backdrop, .update-backdrop")) return;
      if (settingsActiveRef.current) {
        if (key === "escape" || (ctrl && e.shiftKey && key === "w")) {
          a.closeSettings();
          return take();
        }
        return;
      }

      // Let native dialog fields and the sidebar search own editing shortcuts.
      if (document.querySelector("dialog[open], .pane-tools-menu, .palette-backdrop, .file-editor-backdrop, .changes-backdrop, .confirm-backdrop, .thread-rename")) return;
      if (e.target instanceof Element && e.target.closest(".thread-search, .project-home-search, .tool-filters") &&
          !(ctrl && e.shiftKey)) return;
      if (ctrl && e.shiftKey && key === "n") {
        a.showProjects();
        return take();
      }
      if (ctrl && e.shiftKey && key === "l") {
        a.toggleSidebar();
        return take();
      }
      if (ctrl && e.shiftKey && key === "j") {
        if (window.innerWidth <= 980) a.setToolsOpen(false);
        setThreadsOpen(true);
        requestAnimationFrame(() => bus.emit("thread:search", undefined));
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
          a.cycleTab(e.code === "BracketRight" ? 1 : -1);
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
          // Holding Ctrl+C must never count as a second press or arm exit
          // after clearing a draft. Keep normal terminal repeats unchanged.
          if (e.repeat && activeTerm && agentSessions.isActive(activeTerm)) return take();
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
            if (!e.repeat) a.openSibling("agent");
            return take();
          case "e":
          case "t":
            if (!e.repeat) a.openSibling("terminal");
            return take();
          case "w":
          case "q":
            if (tab && !homeRef.current) void a.closeTab(tab.id);
            return take();
          case "o":
            void a.openProject({ newTab: !!tab?.project });
            return take();
          case "p":
            a.setPaletteOpen(true);
            return take();
          case "g":
            // Only a repo has changes to review; in anything else the key does
            // nothing rather than opening an empty panel.
            if (!homeRef.current && tab?.project?.is_git) a.setReviewTarget((target) => target ? null : "active");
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

    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  // A paste nobody claimed — the keystroke arrived while the focus sat on the
  // sidebar or the body, so it never reached a terminal. xterm
  // stops propagation on the pastes it does handle, so anything that gets this
  // far belongs to the active terminal by default.
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (homeRef.current || settingsActiveRef.current || dailyLockedRef.current || isTextField(e.target) ||
          document.querySelector("dialog[open]")) return;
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
        id: "threads.new", group: "Project", title: "Choose a project", hint: "Ctrl+Shift+N",
        run: showProjects,
      },
      {
        id: "threads.history", group: "Project", title: "Resume a conversation",
        run: () => setLauncher({ mode: "history", path: project?.path }),
      },
      {
        id: "threads.suspendIdle", group: "App", title: "Suspend idle threads now",
        subtitle: "Pause background agent sessions that are not running or in your Inbox",
        run: () => { void suspendIdleNow(); },
      },
      {
        id: "threads.view", group: "View", title: "Toggle thread sidebar", hint: "Ctrl+Shift+L",
        run: toggleSidebar,
      },
      {
        id: "project.open",
        group: "Project",
        title: "Open project folder…",
        hint: "Ctrl+Shift+O",
        run: () => void openProject({ newTab: !!project }),
      },
      ...(project?.is_git
        ? [
            {
              id: "git.worktree", group: "Git", title: "Create a Git worktree", subtitle: project.path,
              run: () => setLauncher({ mode: "worktree", path: project.path }),
            },
            {
              id: "git.changes",
              group: "Git",
              title: "Review uncommitted changes",
              subtitle: changes.stats
                ? `${changes.stats.files} file${changes.stats.files === 1 ? "" : "s"} · +${changes.stats.insertions} −${changes.stats.deletions}`
                : project.path,
              hint: "Ctrl+Shift+G",
              run: () => setReviewTarget("active"),
            },
          ]
        : []),
      {
        id: "threads.same", group: "Project", title: "New thread with the same agent",
        hint: "Ctrl+Shift+D", run: () => openSibling("agent"),
      },
      {
        id: "threads.terminal", group: "Project", title: "New terminal in this folder",
        hint: "Ctrl+Shift+E", run: () => openSibling("terminal"),
      },
      ...(!home ? [{
        id: "threads.close", group: "Project", title: "Close thread", hint: "Ctrl+Shift+W",
        run: () => { if (tab) void closeTab(tab.id); },
      },
      {
        id: "pane.search",
        group: "Project",
        title: "Find in terminal",
        hint: "Ctrl+Shift+F",
        run: () => { if (activeLeaf) bus.emit("pane:search", { leafId: activeLeaf }); },
      }] : []),
      {
        id: "view.tools",
        group: "View",
        title: toolsOpen ? "Hide the tools panel" : "Show the tools panel",
        subtitle: "Project files, shortcuts and utilities",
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
        id: "app.tour",
        group: "App",
        title: "Take the interface tour",
        subtitle: "A short walk through threads, projects and panels",
        run: startTour,
      },
      {
        id: "app.onboarding",
        group: "App",
        title: "Show the welcome screens again",
        subtitle: "OpenRouter key, mobile app and the interface tour",
        run: () => setOnboarding({ panels: false, tour: false }),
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
          title: `New terminal with ${info.label}`,
          run: () => openSibling("terminal", info.id),
        });
      }
    }

    for (const path of listedRecents) {
      actions.push({
        id: `recent.${path}`,
        group: "Recent",
        title: basename(path),
        subtitle: path,
        run: () => void applyProject(path, { newTab: !!project }),
      });
    }

    // Shortcut numbers reflect the visible Inbox at palette opening, but
    // the palette can still locate a thread outside the current filter.
    const shortcuts = new Map(inboxNavigation(recentTabs(), inboxOrder.current)
      .slice(0, 9).map((tab, i) => [tab.id, "Ctrl+" + (i + 1)]));
    orderedTabs.forEach((t) => {
      actions.push({
        id: `goto.tab.${t.id}`,
        group: "Go to",
        title: t.root.kind === "leaf" ? threadName(t, t.root.term) : t.title,
        subtitle: t.project?.path,
        hint: shortcuts.get(t.id),
        run: () => selectTab(t.id),
      });
    });

    return actions;
  }, [
    activeTabId,
    home,
    showProjects,
    applyFontSize,
    applyProject,
    changes.stats,
    closeTab,
    customAgentUi,
    highlight,
    inputMode,
    openSibling,
    openProject,
    listedRecents,
    shells,
    tabs,
    orderedTabs,
    recentTabs,
    inboxOrder,
    paletteOpen,
    toggleCustomAgentUi,
    toggleHighlight,
    toggleInputMode,
    toggleSidebar,
    toolsOpen,
    startTour,
    suspendIdleNow,
    updater.channel,
    updater.check,
    updater.version,
  ]);

  // --------------------------------------------------------------- render

  const agentTargets = useMemo<AgentTarget[]>(() => {
    return tabs.flatMap(tab => leaves(tab.root).flatMap(node => {
      if (!workingAgentTermIds.has(node.term) && !backgroundWaits.has(node.term)) return [];
      const session = agentSessions.get(node.term);
      const meta = terminals.getMeta(node.term);
      const rawLabel = session?.label ?? meta?.agent ?? "Agent";
      const label = rawLabel.charAt(0).toUpperCase() + rawLabel.slice(1);
      return [
        {
          termId: node.term,
          label,
          detail: threadName(tab, node.term),
        },
      ];
    }));
  }, [tabs, workingAgentTermIds, backgroundWaits]);
  const browseActiveProject = useCallback(() => {
    const tab = currentTab();
    if (tab) void openProject(homeRef.current ? { newTab: true } : { tabId: tab.id });
  }, [currentTab, openProject]);
  const pickActiveProject = useCallback(
    (path: string) => {
      const tab = currentTab();
      if (tab) void applyProject(path, { tabId: tab.id });
    },
    [applyProject, currentTab],
  );
  const observeActive = useCallback((notify: () => void) => {
    if (!activeTerm) return () => {};
    const offAgent = agentSessions.subscribe(activeTerm, notify);
    const offTerminal = terminals.subscribeSession(activeTerm, notify);
    return () => { offAgent(); offTerminal(); };
  }, [activeTerm]);
  const activeTitle = useSyncExternalStore(observeActive, () => {
    if (!activeTerm || !activeTab) return "";
    const agent = agentSessions.get(activeTerm) ?? agentSessions.hibernatedState(activeTerm);
    const meta = terminals.getMeta(activeTerm);
    const saved = !meta && !agent ? workspaceRecovery.get(activeTerm) : undefined;
    return threadTitle(activeTab, agent?.items.find(item => item.kind === "user")?.text,
      agent?.label ?? meta?.agent, meta?.shellLabel || saved?.shell || undefined);
  });
  const activeWindowColor =
    tintWorkspaceWithTabColor && !home && !settingsActive && !dailyLocked
      ? tabColorHex(projectColor)
      : null;

  useEffect(() => {
    const close = (event: Event) => {
      const terminalId = (event as CustomEvent<{ terminalId: string }>).detail.terminalId;
      const owner = tabsRef.current.find((tab) => leaves(tab.root).some((node) => node.term === terminalId));
      if (owner) void closeTab(owner.id, true);
    };
    window.addEventListener("duckweed:mobile-close-terminal", close);
    return () => {
      window.removeEventListener("duckweed:mobile-close-terminal", close);
    };
  }, [closeTab]);

  const interruptedThreads = resumeDialog && askResumeInterrupted
    ? orderedTabs.flatMap(tab => leaves(tab.root).flatMap((node): InterruptedThread[] => {
      const at = interrupted.get(node.term);
      const agent = at === undefined ? null : agentSessions.get(node.term) ?? agentSessions.hibernatedState(node.term);
      if (at === undefined || !agent) return [];
      const path = tab.project?.path;
      return [{
        term: node.term, at, agent: agent.agent, program: agent.program, title: bareThreadName(tab, node.term),
        project: path ? appearance.name(path) : "", color: path ? tabColorHex(colors[projectKey(path)]) ?? undefined : undefined,
      }];
    }))
    : [];

  return (
    <div
      className={`app thread-view${home ? " projects-view" : ""}${sidebarVisible ? " sidebar-visible" : ""}${activeWindowColor ? " has-tab-color" : ""}${
        dailyLocked ? " is-daily-locked" : ""
      }`}
      style={
        activeWindowColor
          ? ({ "--active-tab-color": activeWindowColor } as CSSProperties)
          : undefined
      }
    >
      <TitleBar
        threadsOpen={sidebarVisible}
        onToggleThreads={toggleSidebar}
        settingsActive={settingsActive}
        onOpenSettings={openSettings}
        locked={dailyLocked}
      >
        {settingsActive ? (
          <button className="thread-btn settings-back" title="Back to workspace (Esc)" onClick={closeSettings}>
            <ThreadIcon name="back" />Back to workspace
          </button>
        ) : activeTab && activeTerm && (
          <ThreadHeader tab={activeTab} projectName={displayProject?.name} term={activeTerm} title={activeTitle} home={home} onHome={showProjects}
            color={tabColorHex(projectColor)} scheduled={timedSends.has(activeTerm) || scheduledSends.has(activeTerm)}
            onChanges={() => setReviewTarget("active")}
            onTerminal={() => openSibling("terminal")}
            toolsOpen={toolsOpen} toolsActive={openChecklistItems > 0 || powerScheduleActive || sharedPortActive}
            onTools={() => setToolsOpen(open => !open)}
            onRename={(id, title) => updateTab(id, t => ({ ...t, title }))} />
        )}
      </TitleBar>

      {/* The dock shares the row with the grid rather than covering it, so a
          folder can be read while a command is still running. */}
      {appearance.editing && <ProjectEditor path={appearance.editing}
        initial={appearance.saved.get(projectKey(appearance.editing))}
        color={colors[projectKey(appearance.editing)]}
        onClose={() => appearance.edit(null)}
        onSave={(name, icon, color) => {
          if (!appearance.editing) return;
          changeColor(appearance.editing, color);
          appearance.save(appearance.editing, name, icon);
        }} />}
      {!dailyLocked && <WorkspaceAgentMap tabs={orderedTabs} colors={colors} projectName={appearance.name} />}
      <div className="workbench">
        {sidebarVisible && (
          <ThreadSidebar onNewInProject={openSelectedProject} projects={projects} tabs={home && isEmptyWorkspace(tabs) ? [] : orderedTabs}
            active={home ? null : activeTerm}
            onNew={!home ? showProjects : project || projectPaths.length ? () => openSibling("agent") :
              () => void openProject({ newTab: true }).catch(reportOpenError)} colors={colors}
            highlighted={highlightedAgentTermId} onSettle={settleThread} onMarkUnread={markUnread}
            unread={unreadTermIds} interrupted={interrupted} reviews={reviews} reviewMs={inboxReviewMinutes * 60_000}
            inboxOrder={inboxOrder} backgroundWaitInInbox={backgroundWaitInInbox} working={workingAgentTermIds}
            scheduled={scheduledSends} timed={timedSends}
            onPin={pinTab} onClose={id => void closeTab(id)}
            onBrowse={() => { setSettingsActive(false); void openProject({ newTab: !!project }); }}
            onQuickTerminal={openQuickTerminal}
            onCommands={() => setPaletteOpen(true)}
            onPower={() => { setSettingsActive(false); setToolsSection("power"); setToolsOpen(true); }}
            power={powerScheduleActive} schedule={scheduleTimedSend} onCancel={cancelTimedSend} onCancelAfter={cancelSchedule} />
        )}
        {toolsMounted && !settingsActive && (
          <div
            className={`tools-motion${toolsVisible ? " is-open" : ""}`}
            style={{ "--tools-width": `${toolsWidth}px` } as CSSProperties}
            aria-hidden={!toolsVisible}
          >
            <ToolsPanel
              right
              project={displayProject}
              tabId={activeTab?.id ?? null}
              tabTitle={activeTitle}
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
              threads={worktreeThreads}
              onShowThread={showThread}
              onOpenThread={openSelectedProject}
              onNewWorktree={() => { if (project) setLauncher({ mode: "worktree", path: project.path }); }}
              onReviewChanges={({ path, name, branch }) => {
                if (project?.is_git) setReviewTarget({
                  source: project.path,
                  checkout: { path, name, branch, is_git: true },
                });
              }}
              onShowOwner={(termId) => bus.emit("term:reveal", { termId })}
              ownerNames={portOwnerNames} otherOwners={otherPortOwners}
              onProcessSnapshot={observeProcessPanel}
              section={toolsSection}
              onSection={setToolsSection}
            />
          </div>
        )}

        <main className="workspace" data-tour="workspace">
          {settingsActive && (
            <div className="settings-host is-active">
              <SettingsMenu projectSettings={projectSettings}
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
                tabs={tabs}
                customAgentUi={customAgentUi}
                agentFollowupMode={agentFollowupMode}
                advanceAfterSend={advanceAfterSend}
                inboxReviewMinutes={inboxReviewMinutes}
                backgroundWaitInInbox={backgroundWaitInInbox}
                closeUnusedThreads={closeUnusedThreads}
                unusedThreadDays={unusedThreadDays}
                sleepIdleThreads={sleepIdleThreads}
                sleepIdleMinutes={sleepIdleMinutes}
                autoNameThreads={autoNameThreads}
                onAutoNameThreads={setAutoNameThreads}
                codexCapacityReply={codexCapacityReply}
                autoApproveLockedRequests={autoApproveLockedRequests}
                automaticApproval={automaticApproval}
                confirmCloseRunning={confirmCloseRunningPref}
                askResumeInterrupted={askResumeInterrupted}
                onToggleAskResumeInterrupted={() => setAskResumeInterrupted((enabled) => !enabled)}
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
                onToggleAdvanceAfterSend={() => setAdvanceAfterSend((enabled) => !enabled)}
                onInboxReviewMinutes={(minutes) => setInboxReviewMinutes(inboxReviewMinutesSetting(minutes))}
                onToggleBackgroundWaitInInbox={() => setBackgroundWaitInInbox((enabled) => !enabled)}
                onToggleCloseUnusedThreads={() => setCloseUnusedThreads((enabled) => !enabled)}
                onUnusedThreadDays={(days) => setUnusedThreadDays(unusedThreadDaysSetting(days))}
                onToggleSleepIdleThreads={() => setSleepIdleThreads((enabled) => !enabled)}
                onSleepIdleMinutes={(minutes) => setSleepIdleMinutes(sleepIdleMinutesSetting(minutes))}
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
            ) : home ? (
              <ProjectHome catalog={catalog} projects={projects} paths={knownProjectPaths} colors={colors}
                onOpen={openSelectedProject} onOpenTerminal={path => openDirect({ path, agent: null })}
                agentLabel={projectLaunch ? agentPresentation(projectLaunch.agent, projectLaunch.program).label : undefined}
                onBrowse={() => void openProject({ newTab: true }).catch(reportOpenError)}
                onQuickTerminal={openQuickTerminal} busy={openingProject} error={threadError} />
            ) : activeNode ? (
              <TerminalPane key={activeNode.term} node={activeNode} active={!dailyLocked}
                spawn={spawnFor(activeNode.term)} highlight={highlight}
                completionFlash={completionHighlights ? completionFlashes.get(activeNode.term) ?? null : null}
                unread={unreadTermIds.has(activeNode.term)}
                project={displayProject} recents={listedRecents} onBrowseProject={browseActiveProject} onPickProject={pickActiveProject}
                onNewThread={() => openSibling("agent")}
                onReview={() => reviewTerm(activeNode.term)}
                agentTargets={agentTargets} onAgentTargetHover={setHighlightedAgentTermId}
                scheduledSend={scheduledSends.get(activeNode.term) ?? null}
                timedMessages={timedSends.get(activeNode.term) ?? []}
                onScheduleSend={scheduleSend} onCancelSchedule={cancelSchedule}
                onScheduleTimedSend={scheduleTimedSend} onCancelTimedSend={cancelTimedSend}
                onBeforeSubmit={beforeScheduledSubmit} />
            ) : null)}
        </main>
      </div>

      {!settingsActive && !home && threadError && <div role="alert" className="thread-open-error">
        {threadError}
        <button className="thread-btn" aria-label="Dismiss" onClick={() => setThreadError(null)}><ThreadIcon name="close" /></button>
      </div>}
      <StatusBar
        project={home ? null : displayProject}
        activeTerm={home || settingsActive ? null : activeTerm}
        fontSize={fontSize}
        onFontSize={applyFontSize}
        updater={updater}
        onProjectRefresh={() => void refreshProject(activeTab?.id)}
        changes={home || settingsActive ? null : changes.stats}
        onChanges={() => setReviewTarget("active")}
      />

      {dailyLocked && (
        <DailyLimitLockout
          limitMinutes={dailyUsage.state.limitMinutes}
          busy={lockoutBusy}
          onBackground={continueLockedInBackground}
          onClose={closeLockedApp}
        />
      )}

      {launcher && !dailyLocked && (
        <ThreadLauncher request={launcher} enabled={customAgentUi} onStart={startThread}
          projects={projectPaths}
          onClose={() => setLauncher(null)} />
      )}
      {paletteOpen && <CommandPalette actions={paletteActions} onClose={() => setPaletteOpen(false)} />}

      {!onboarding.panels && !dailyLocked && (
        <Onboarding autoNameThreads={autoNameThreads} onAutoNameThreads={setAutoNameThreads}
          onFinish={finishOnboarding} />
      )}
      <Tour open={tourOpen && !dailyLocked} onClose={closeTour} onRequire={requireTourSurface} />

      {reviewProject?.is_git && (
        <ChangesPanel
          key={reviewProject.path}
          project={reviewProject}
          onClose={() => {
            setReviewTarget(null);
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
      {interruptedThreads.length > 0 && !dailyLocked && onboarding.panels && (
        <InterruptedThreadsDialog threads={interruptedThreads} onContinue={continueInterrupted}
          onClose={() => setResumeDialog(false)} onNeverAsk={() => setAskResumeInterrupted(false)} />
      )}
      <ConfirmCloseDialog />
    </div>
  );
}
