import { SettingsToggle } from "./SettingsToggle";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { AutomaticApprovalDialog } from "./AutomaticApprovalDialog";
import { automaticApprovalDeadline, type AutomaticApproval } from "../lib/agents/automaticApproval";
import { ProjectSettings, type ProjectSettingsProps } from "./ProjectSettings";
import { AiSettings } from "./AiSettings";
import { StatisticsPanel } from "./StatisticsPanel";
import { MobileNotificationsSettings } from "./MobileNotificationsSettings";
import {
  formatDailyLimit,
  formatUsageDuration,
  remainingMinutesOf,
} from "../lib/dailyUsage";
import type { ShellIntegrationStatus } from "../lib/ipc";
import type { InputMode } from "../lib/terminals";
import type { ShellInfo, Tab } from "../lib/types";
import type { AgentFollowupMode, AgentId } from "../lib/agents/types";
import { AGENTS, AGENT_IDS } from "../lib/agents/catalog";
import type { AgentUiPreferences } from "../lib/agents/uiPreferences";
import type { CodexCapacityReplySettings } from "../lib/agents/capacityReply";
import type { Channel } from "../lib/version";
import { MAX_INBOX_REVIEW_MINUTES, MIN_INBOX_REVIEW_MINUTES, stepInboxMinutes } from "../lib/inbox";
import { MAX_SLEEP_IDLE_MINUTES, MIN_SLEEP_IDLE_MINUTES, stepSleepMinutes } from "../lib/threadSleep";
import { MAX_UNUSED_THREAD_DAYS, MIN_UNUSED_THREAD_DAYS } from "../lib/unusedThreads";

interface Props {
  /** False while the settings tab exists but another tab is selected. */
  active?: boolean;
  projectSettings?: ProjectSettingsProps;
  fontSize: number;
  inputMode: InputMode;
  highlight: boolean;
  completionHighlights: boolean;
  completionSoundEnabled: boolean;
  tintWorkspaceWithTabColor: boolean;
  wellbeingEnabled: boolean;
  dailyLimitMinutes: number;
  dailyUsedMs: number;
  tabs: Tab[];
  /** Draw Duckweed's own interface for enabled coding-agent CLIs. */
  customAgentUi: AgentUiPreferences;
  agentFollowupMode: AgentFollowupMode;
  /** Minimize a thread after sending and open the next Inbox thread. */
  advanceAfterSend: boolean;
  /** Minutes a read thread stays in the Inbox after you leave it. */
  inboxReviewMinutes: number;
  /** Show threads waiting on background work in the Inbox instead of Running. */
  backgroundWaitInInbox: boolean;
  /** Close threads where nothing was sent after this many idle days. */
  closeUnusedThreads: boolean;
  unusedThreadDays: number;
  /** Suspend idle background agent sessions that are not running or in Inbox. */
  sleepIdleThreads: boolean;
  sleepIdleMinutes: number;
  /** Replace default thread names with short names from OpenRouter. */
  autoNameThreads: boolean;
  codexCapacityReply: CodexCapacityReplySettings;
  autoApproveLockedRequests: boolean;
  automaticApproval: AutomaticApproval;
  confirmCloseRunning: boolean;
  /** Offer to continue interrupted threads after an unexpected exit. */
  askResumeInterrupted: boolean;
  /** Windows Explorer folder verbs; null when unavailable. */
  explorerIntegration: ShellIntegrationStatus | null;
  shell: string | null;
  shells: ShellInfo[];
  updateLabel: string;
  updateChannel: Channel;
  onFontSize: (size: number) => void;
  onToggleInputMode: () => void;
  onToggleHighlight: () => void;
  onToggleCompletionHighlights: () => void;
  onToggleCompletionSound: () => void;
  onToggleTintWorkspaceWithTabColor: () => void;
  onToggleWellbeing: () => void;
  onDailyLimitMinutes: (minutes: number) => void;
  onToggleCustomAgentUi: (agent: AgentId) => void;
  onAgentFollowupMode: (mode: AgentFollowupMode) => void;
  onToggleAdvanceAfterSend: () => void;
  onInboxReviewMinutes: (minutes: number) => void;
  onToggleBackgroundWaitInInbox: () => void;
  onToggleCloseUnusedThreads: () => void;
  onUnusedThreadDays: (days: number) => void;
  onToggleSleepIdleThreads: () => void;
  onSleepIdleMinutes: (minutes: number) => void;
  onAutoNameThreads: (enabled: boolean) => void;
  onCodexCapacityReply: (settings: CodexCapacityReplySettings) => void;
  onAutoApproveLockedRequests: (enabled: boolean) => void;
  onAutomaticApproval: (setting: AutomaticApproval) => void;
  onToggleConfirmCloseRunning: () => void;
  onToggleAskResumeInterrupted: () => void;
  onToggleExplorerTab: () => void;
  onToggleExplorerWindow: () => void;
  /** Asks for confirmation first; resolves true when history was cleared. */
  onResetSuggestions: () => Promise<boolean>;
  onShell: (shellId: string | null) => void;
  onCheckUpdates: () => void;
}

function ApprovalConsentDialog({
  onCancel,
  onConfirm,
}: {
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const [acknowledged, setAcknowledged] = useState(false);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onCancel]);

  return (
    <div className="approval-consent-backdrop" onPointerDown={onCancel}>
      <div
        className="approval-consent-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="approval-consent-title"
        aria-describedby="approval-consent-body"
        onPointerDown={(event) => event.stopPropagation()}
      >
        <span className="approval-consent-kicker">Unattended access</span>
        <h2 id="approval-consent-title">Allow automatic approvals?</h2>
        <p id="approval-consent-body">
          While the daily limit screen is active, Duckweed will approve agent
          permission requests without asking you. This may run destructive
          commands, change or delete files, expose data, or cause other damage.
          If an agent asks a question, Duckweed will choose its first option.
        </p>
        <label className="approval-consent-check">
          <input
            type="checkbox"
            checked={acknowledged}
            onChange={(event) => setAcknowledged(event.target.checked)}
          />
          <span>I understand and accept these risks.</span>
        </label>
        <div className="approval-consent-actions">
          <button type="button" onClick={onCancel}>
            Cancel
          </button>
          <button
            type="button"
            className="is-danger"
            disabled={!acknowledged}
            onClick={onConfirm}
          >
            Enable automatic approvals
          </button>
        </div>
      </div>
    </div>
  );
}

type SettingsSection =
  | "General"
  | "Appearance"
  | "Agents"
  | "AI"
  | "Projects"
  | "Terminal"
  | "Statistics"
  | "Wellbeing"
  | "About";

// Survive SettingsMenu unmount when the settings tab is closed and reopened.
// (While the tab stays open, App keeps this tree mounted so the browser holds
// scroll natively when switching away to a terminal tab.)
let lastSettingsSection: SettingsSection = "General";
const lastSettingsScroll: Record<SettingsSection, number> = {
  General: 0,
  Appearance: 0,
  Agents: 0,
  AI: 0,
  Projects: 0,
  Terminal: 0,
  Statistics: 0,
  Wellbeing: 0,
  About: 0,
};

export function SettingsMenu({
  active = true,
  projectSettings,
  fontSize,
  inputMode,
  highlight,
  completionHighlights,
  completionSoundEnabled,
  tintWorkspaceWithTabColor,
  wellbeingEnabled,
  dailyLimitMinutes,
  dailyUsedMs,
  tabs,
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
  confirmCloseRunning,
  askResumeInterrupted,
  explorerIntegration,
  shell,
  shells,
  updateLabel,
  updateChannel,
  onFontSize,
  onToggleInputMode,
  onToggleHighlight,
  onToggleCompletionHighlights,
  onToggleCompletionSound,
  onToggleTintWorkspaceWithTabColor,
  onToggleWellbeing,
  onDailyLimitMinutes,
  onToggleCustomAgentUi,
  onAgentFollowupMode,
  onToggleAdvanceAfterSend,
  onInboxReviewMinutes,
  onToggleBackgroundWaitInInbox,
  onToggleCloseUnusedThreads,
  onUnusedThreadDays,
  onToggleSleepIdleThreads,
  onSleepIdleMinutes,
  onAutoNameThreads,
  onCodexCapacityReply,
  onAutoApproveLockedRequests,
  onAutomaticApproval,
  onToggleConfirmCloseRunning,
  onToggleAskResumeInterrupted,
  onToggleExplorerTab,
  onToggleExplorerWindow,
  onResetSuggestions,
  onShell,
  onCheckUpdates,
}: Props) {
  const [section, setSectionState] = useState<SettingsSection>(
    lastSettingsSection === "Projects" && !projectSettings ? "General" : lastSettingsSection,
  );
  const [query, setQuery] = useState("");
  const [suggestionsCleared, setSuggestionsCleared] = useState(false);
  const [automaticApprovalOpen, setAutomaticApprovalOpen] = useState(false);
  const closeAutomaticApproval = useCallback(() => setAutomaticApprovalOpen(false), []);
  const [approvalConsentOpen, setApprovalConsentOpen] = useState(false);
  const contentRef = useRef<HTMLElement | null>(null);
  const sectionRef = useRef(section);
  const searchingRef = useRef(false);
  const activeRef = useRef(active);
  // While true, ignore scroll events so a clamped restore cannot overwrite the
  // real saved offset (that was the "lands in the middle" bug).
  const ignoreScrollRef = useRef(false);
  sectionRef.current = section;
  activeRef.current = active;

  const persistScroll = (forSection: SettingsSection = sectionRef.current) => {
    const el = contentRef.current;
    // Skip while hidden: some engines reset scrollTop on display:none and that
    // must not clobber the real offset we saved on deactivate.
    if (!el || !activeRef.current || searchingRef.current || ignoreScrollRef.current) return;
    lastSettingsScroll[forSection] = el.scrollTop;
  };

  const setSection = (next: SettingsSection) => {
    persistScroll(sectionRef.current);
    lastSettingsSection = next;
    setSectionState(next);
  };

  // Capture the exact scrollTop at the moment the scrollport is detached so a
  // full tab close still remembers position even if the last onScroll was missed.
  const setContentNode = (node: HTMLElement | null) => {
    if (contentRef.current && !node && activeRef.current && !searchingRef.current && !ignoreScrollRef.current) {
      lastSettingsScroll[sectionRef.current] = contentRef.current.scrollTop;
    }
    contentRef.current = node;
  };

  const roundedFontSize = Math.round(fontSize * 10) / 10;
  const normalizedQuery = query.trim().toLowerCase();
  const searching = normalizedQuery.length > 0;
  searchingRef.current = searching;
  const matches = (text: string) => !searching || text.toLowerCase().includes(normalizedQuery);
  const agentUiHit = matches("custom agent ui coding agent interface overlay cli harness");
  const agentUiAgentHit = (agent: AgentId) =>
    matches(`${AGENTS[agent].label} ${AGENTS[agent].binaries.join(" ")}`);
  const automaticApprovalHit = matches("automatically allow everything automatic approvals permissions agents danger hour hours until disabled");
  const advanceAfterSendHit = matches(
    "move to next thread after sending enter send minimize inbox advance stay same thread",
  );
  const inboxReviewHit = matches(
    "inbox read threads stay minutes timer remove leave review window pie countdown",
  );
  const backgroundWaitHit = matches(
    "background work process waiting running inbox triangle threads still running reply ready",
  );
  const interruptedHit = matches(
    "ask to continue interrupted threads resume restart crash closed unexpectedly power outage popup alert inbox",
  );
  const unusedThreadsHit = matches(
    "close idle threads automatically unused days old cleanup inactive",
  );
  const sleepIdleHit = matches(
    "suspend idle threads sleep hibernate pause background agents memory ram minutes resume",
  );
  const capacityReplyHit = matches("codex automatic capacity reply retry message selected model is at capacity continue two seconds");
  const showAppearance =
    (section === "General" || section === "Appearance" || searching) &&
    (matches("appearance font size terminal text command editor") ||
      matches("syntax highlighting colour commands plain terminal output") ||
      matches("tint workspace background active project color frame status bar") ||
      matches("completion highlights finished process unread thread") ||
      matches("completion sound audio cue process agent finished"));
  const showTerminal =
    (section === "General" || section === "Terminal" || searching) &&
    (matches("terminal command editor compose commands grid type directly") ||
      matches("default shell system powershell") ||
      matches(
        "confirm close running process warn quit thread don't show again dont show",
      ) ||
      matches(
        "explorer open duckweed in new tab folder right click context menu shell integration",
      ) ||
      matches(
        "explorer open duckweed in new window folder right click context menu shell integration",
      ) ||
      matches("reset suggestions ghost autocomplete history learning clear forget"));
  const showAgents =
    (section === "General" || section === "Agents" || searching) &&
    (agentUiHit || AGENT_IDS.some(agentUiAgentHit) || capacityReplyHit || automaticApprovalHit ||
      advanceAfterSendHit || inboxReviewHit || backgroundWaitHit || interruptedHit || unusedThreadsHit || sleepIdleHit ||
      matches(
        "active turn messages follow-up queue steer send now alt shift enter agent delivery",
      ) ||
      matches(
        "mobile notifications android companion phone pair qr apk encrypted response project",
      ));
  const showAbout =
    (section === "General" || section === "About" || searching) &&
    matches("about updates version stable beta command palette");
  const showStatistics = section === "Statistics" && !searching;
  const statisticsHit =
    searching && matches("statistics usage activity threads models labs focus peak hour streak agent turns weekly daily records averages all time");
  const aiKeyHit = matches(
    "ai artificial intelligence openrouter api key token credential store save remove secret",
  );
  const aiNamingHit = matches(
    "ai name threads automatically automatic thread names titles rename generated openrouter gpt luna",
  );
  const showAi = (section === "General" || section === "AI" || searching) && (aiKeyHit || aiNamingHit);
  const showProjects = projectSettings && section === "Projects" && !searching;
  const projectsHit = projectSettings && searching && matches(
    "projects project indexing index new folders in the background saved projects project descriptions project search search by meaning across languages multilingual semantic search embeddings openrouter qwen",
  );
  const showWellbeing =
    (section === "Wellbeing" || searching) &&
    (matches("wellbeing health daily usage time limit focus lock lockout hours") ||
      matches("today focused time remaining midnight agents background") ||
      matches(
        "automatic approvals unattended agents permission requests risk damage destructive",
      ));
  const sections: SettingsSection[] = [
    "General", "Appearance", "Agents", "AI", "Projects", "Terminal", "Statistics", "Wellbeing", "About",
  ];
  const visibleTitle = searching ? "Search results" : section;

  // When the host is about to hide, lock in the current scroll before the
  // engine can zero it via display:none.
  useLayoutEffect(() => {
    if (active) return;
    const el = contentRef.current;
    if (!el || searchingRef.current) return;
    lastSettingsScroll[sectionRef.current] = el.scrollTop;
  }, [active]);

  // Restore scroll after remount, section switch, or becoming active again.
  // Re-apply across frames while content is still shorter than the saved offset
  // (dynamic content); never write those clamped values into the store.
  useLayoutEffect(() => {
    if (!active) return;
    const el = contentRef.current;
    if (!el) return;

    if (searching) {
      ignoreScrollRef.current = true;
      el.scrollTop = 0;
      window.queueMicrotask(() => {
        ignoreScrollRef.current = false;
      });
      return;
    }

    const desired = lastSettingsScroll[section] ?? 0;
    let cancelled = false;
    let raf = 0;
    let attempts = 0;

    const apply = () => {
      if (cancelled || !contentRef.current) return;
      const node = contentRef.current;
      // Always read the module store — not a closed-over stale number — in case
      // the user scrolled during a previous frame of this same restore.
      const target = lastSettingsScroll[section] ?? desired;
      const max = Math.max(0, node.scrollHeight - node.clientHeight);
      ignoreScrollRef.current = true;
      node.scrollTop = Math.min(target, max);
      window.queueMicrotask(() => {
        if (!cancelled) ignoreScrollRef.current = false;
      });

      attempts += 1;
      // Content still too short for the real position (e.g. project data still loading).
      if (target > max + 1 && attempts < 120) {
        raf = window.requestAnimationFrame(apply);
      }
    };

    apply();

    return () => {
      cancelled = true;
      window.cancelAnimationFrame(raf);
      // Do not persist here: by cleanup time React has already committed the
      // next section's content, so scrollTop would belong to the wrong page.
      ignoreScrollRef.current = false;
    };
  }, [active, section, searching, showStatistics]);

  return (
    <div className="settings-page">
      <aside className="settings-sidebar">
        <label className="settings-search">
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="6.7" cy="6.7" r="4.2" />
            <path d="m10 10 3.3 3.3" />
          </svg>
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search settings"
            aria-label="Search settings"
          />
        </label>
        <nav aria-label="Settings sections">
          {sections.filter((item) => item !== "Projects" || projectSettings).map((item) => (
            <button
              key={item}
              type="button"
              className={section === item && !searching ? "is-active" : ""}
              onClick={() => {
                setQuery("");
                setSection(item);
              }}
            >
              {item}
            </button>
          ))}
        </nav>
      </aside>

      <main
        ref={setContentNode}
        className="settings-content"
        aria-label="Settings"
        onScroll={() => persistScroll()}
      >
        <div className={`settings-content-inner${showStatistics ? " is-wide" : ""}`}>
          {showStatistics ? <StatisticsPanel tabs={tabs} active={active} /> : (
            <header className="settings-content-header">
              <h1>{visibleTitle}</h1>
            </header>
          )}

          {statisticsHit && (
            <section className="settings-section">
              <h2>Statistics</h2>
              <button
                type="button"
                className="settings-row settings-action"
                onClick={() => {
                  setQuery("");
                  setSection("Statistics");
                }}
              >
                <span className="settings-copy">
                  <strong>Thread activity</strong>
                  <span>Threads, agent turns, models, focus patterns and daily records</span>
                </span>
                <small className="settings-value">Open</small>
              </button>
            </section>
          )}

          {projectsHit && (
            <section className="settings-section">
              <h2>Projects</h2>
              <button
                type="button"
                className="settings-row settings-action"
                onClick={() => {
                  setQuery("");
                  setSection("Projects");
                }}
              >
                <span className="settings-copy">
                  <strong>Project indexing and search</strong>
                  <span>Background descriptions and multilingual search</span>
                </span>
                <small className="settings-value">Open</small>
              </button>
            </section>
          )}

          {showProjects && <ProjectSettings {...projectSettings} onOpenAi={() => setSection("AI")} />}

          {showWellbeing && (
            <>
              <section className="settings-section">
                <h2>Daily usage</h2>
              {matches("wellbeing health daily usage time limit focus lock lockout hours") && (
                <button
                  type="button"
                  className="settings-row settings-action"
                  onClick={onToggleWellbeing}
                >
                  <span className="settings-copy">
                    <strong>Daily time limit</strong>
                    <span>
                      Lock Duckweed after this much focused use, without stopping active work
                    </span>
                  </span>
                  <SettingsToggle enabled={wellbeingEnabled} />
                </button>
              )}
              {matches("wellbeing health daily usage time limit focus lock lockout hours") && (
                <div className={`settings-row${wellbeingEnabled ? "" : " is-disabled"}`}>
                  <span className="settings-copy">
                    <strong>Time allowed per day</strong>
                    <span>Focused time only. Background and minimized time do not count</span>
                  </span>
                  <div className="settings-stepper wellbeing-stepper">
                    <button
                      type="button"
                      aria-label="Decrease daily time limit"
                      disabled={!wellbeingEnabled || dailyLimitMinutes <= 30}
                      onClick={() => onDailyLimitMinutes(dailyLimitMinutes - 30)}
                    >
                      −
                    </button>
                    <span>{formatDailyLimit(dailyLimitMinutes)}</span>
                    <button
                      type="button"
                      aria-label="Increase daily time limit"
                      disabled={!wellbeingEnabled || dailyLimitMinutes >= 24 * 60}
                      onClick={() => onDailyLimitMinutes(dailyLimitMinutes + 30)}
                    >
                      +
                    </button>
                  </div>
                </div>
              )}
              {matches("today focused time remaining midnight agents background") && (
                <div className="settings-row wellbeing-today">
                  <span className="settings-copy">
                    <strong>Today</strong>
                    <span>
                      {wellbeingEnabled
                        ? `${formatUsageDuration(dailyUsedMs)} used · ${formatDailyLimit(
                            remainingMinutesOf(dailyLimitMinutes, dailyUsedMs),
                          )} remaining`
                        : "Turn on the daily limit to begin tracking focused time"}
                    </span>
                  </span>
                  <div
                    className="wellbeing-progress"
                    role="progressbar"
                    aria-label="Daily focused usage"
                    aria-valuemin={0}
                    aria-valuemax={dailyLimitMinutes * 60_000}
                    aria-valuenow={Math.min(
                      dailyUsedMs,
                      dailyLimitMinutes * 60_000,
                    )}
                  >
                    <span
                      style={{
                        width: wellbeingEnabled
                          ? `${Math.min(
                              100,
                              (dailyUsedMs / (dailyLimitMinutes * 60_000)) * 100,
                            )}%`
                          : "0%",
                      }}
                    />
                  </div>
                </div>
              )}
              </section>

              {matches(
                "automatic approvals unattended agents permission requests risk damage destructive",
              ) && (
                <section className="settings-section">
                  <h2>Unattended agents</h2>
                  <button
                    type="button"
                    className="settings-row settings-action"
                    aria-pressed={autoApproveLockedRequests}
                    onClick={() => {
                      if (autoApproveLockedRequests) {
                        onAutoApproveLockedRequests(false);
                        return;
                      }
                      setApprovalConsentOpen(true);
                    }}
                  >
                    <span className="settings-copy">
                      <strong>Approve requests during lockout</strong>
                      <span>
                        Let agents continue by automatically approving permission
                        requests after the daily limit is reached
                      </span>
                    </span>
                    <SettingsToggle enabled={autoApproveLockedRequests} />
                  </button>
                  <p className="settings-risk-note">
                    Automatic approvals can run destructive actions and cause data
                    loss. Agent questions automatically use their first option.
                  </p>
                </section>
              )}
            </>
          )}

          {showAppearance && (
            <section className="settings-section">
              <h2>Appearance</h2>
              {matches("appearance font size terminal text command editor") && (
                <div className="settings-row">
                  <div className="settings-copy">
                    <strong>Font size</strong>
                    <span>Terminal text and command editor</span>
                  </div>
                  <div className="settings-stepper">
                    <button type="button" aria-label="Decrease font size" onClick={() => onFontSize(fontSize - 1)}>
                      −
                    </button>
                    <span>{roundedFontSize}px</span>
                    <button type="button" aria-label="Increase font size" onClick={() => onFontSize(fontSize + 1)}>
                      +
                    </button>
                  </div>
                </div>
              )}
              {matches("syntax highlighting colour commands plain terminal output") && (
                <button type="button" className="settings-row settings-action" onClick={onToggleHighlight}>
                  <span className="settings-copy">
                    <strong>Syntax highlighting</strong>
                    <span>Colour commands and plain terminal output</span>
                  </span>
                  <SettingsToggle enabled={highlight} />
                </button>
              )}
              {matches("tint workspace background active project color frame status bar") && (
                <button
                  type="button"
                  className="settings-row settings-action"
                  onClick={onToggleTintWorkspaceWithTabColor}
                >
                  <span className="settings-copy">
                    <strong>Tint workspace background</strong>
                    <span>Use the active project color in the workspace frame and status bar</span>
                  </span>
                  <SettingsToggle enabled={tintWorkspaceWithTabColor} />
                </button>
              )}
              {matches("completion highlights finished process unread thread") && (
                <button
                  type="button"
                  className="settings-row settings-action"
                  onClick={onToggleCompletionHighlights}
                >
                  <span className="settings-copy">
                    <strong>Completion highlights</strong>
                    <span>Mark completed agent turns, or jobs that run over 30 seconds</span>
                  </span>
                  <SettingsToggle enabled={completionHighlights} />
                </button>
              )}
              {matches("completion sound audio cue process agent finished") && (
                <button
                  type="button"
                  className="settings-row settings-action"
                  onClick={onToggleCompletionSound}
                >
                  <span className="settings-copy">
                    <strong>Completion sound</strong>
                    <span>Play for finished agent turns and terminal jobs longer than one minute</span>
                  </span>
                  <SettingsToggle enabled={completionSoundEnabled} />
                </button>
              )}
            </section>
          )}

          {showAgents && (
            <>
            <section className="settings-section">
              <h2>Agents</h2>
              {(agentUiHit || AGENT_IDS.some(agentUiAgentHit)) && (
                <>
                  <div className="settings-row">
                    <span className="settings-copy">
                      <strong>Custom Agent UI</strong>
                      <span>
                        Choose which agents use Duckweed's interface for thinking, tool calls,
                        and live diffs. Changes apply to new sessions; current sessions keep running
                      </span>
                    </span>
                  </div>
                  {AGENT_IDS.filter((agent) => agentUiHit || agentUiAgentHit(agent)).map((agent) => (
                    <button
                      key={agent}
                      type="button"
                      className="settings-row settings-action settings-agent-option"
                      aria-pressed={customAgentUi[agent]}
                      onClick={() => onToggleCustomAgentUi(agent)}
                    >
                      <span className="settings-copy">
                        <strong>{AGENTS[agent].label}</strong>
                        <span>New sessions started with {AGENTS[agent].binaries[0]}</span>
                      </span>
                      <SettingsToggle enabled={customAgentUi[agent]} />
                    </button>
                  ))}
                </>
              )}
              {matches(
                "active turn messages follow-up queue steer send now alt shift enter agent delivery",
              ) && (
                <label className="settings-field">
                  <span>
                    <strong>Active-turn messages</strong>
                    <small>
                      Unsupported agents keep queueing. Alt+Shift+Enter uses the other method
                    </small>
                  </span>
                  <select
                    value={agentFollowupMode}
                    onChange={(event) =>
                      onAgentFollowupMode(event.target.value === "steer" ? "steer" : "queue")
                    }
                  >
                    <option value="queue">Queue follow-up</option>
                    <option value="steer">Steer immediately</option>
                  </select>
                </label>
              )}
              {advanceAfterSendHit && (
                <button
                  type="button"
                  className="settings-row settings-action"
                  aria-pressed={advanceAfterSend}
                  onClick={onToggleAdvanceAfterSend}
                >
                  <span className="settings-copy">
                    <strong>Move to next thread after sending</strong>
                    <span>
                      {advanceAfterSend
                        ? "Pressing Enter minimizes the thread and opens the next one in your Inbox"
                        : "Pressing Enter sends the message and keeps you in the same thread"}
                    </span>
                  </span>
                  <SettingsToggle enabled={advanceAfterSend} />
                </button>
              )}
              {inboxReviewHit && (
                <div className="settings-row">
                  <span className="settings-copy">
                    <strong>Keep read threads in Inbox</strong>
                    <span>
                      After you leave a read thread, a timer shows how long it stays before
                      leaving the Inbox
                    </span>
                  </span>
                  <div className="settings-stepper wellbeing-stepper">
                    <button
                      type="button"
                      aria-label="Decrease Inbox time"
                      disabled={inboxReviewMinutes <= MIN_INBOX_REVIEW_MINUTES}
                      onClick={() => onInboxReviewMinutes(stepInboxMinutes(inboxReviewMinutes, -1))}
                    >
                      −
                    </button>
                    <span>{formatDailyLimit(inboxReviewMinutes)}</span>
                    <button
                      type="button"
                      aria-label="Increase Inbox time"
                      disabled={inboxReviewMinutes >= MAX_INBOX_REVIEW_MINUTES}
                      onClick={() => onInboxReviewMinutes(stepInboxMinutes(inboxReviewMinutes, 1))}
                    >
                      +
                    </button>
                  </div>
                </div>
              )}
              {backgroundWaitHit && (
                <button
                  type="button"
                  className="settings-row settings-action"
                  aria-pressed={backgroundWaitInInbox}
                  onClick={onToggleBackgroundWaitInInbox}
                >
                  <span className="settings-copy">
                    <strong>Show background work in Inbox</strong>
                    <span>
                      {backgroundWaitInInbox
                        ? "Threads whose reply is ready while background work still runs go to the Inbox"
                        : "Threads whose reply is ready while background work still runs stay in Running"}
                    </span>
                  </span>
                  <SettingsToggle enabled={backgroundWaitInInbox} />
                </button>
              )}
              {interruptedHit && (
                <button
                  type="button"
                  className="settings-row settings-action"
                  aria-pressed={askResumeInterrupted}
                  onClick={onToggleAskResumeInterrupted}
                >
                  <span className="settings-copy">
                    <strong>Ask to continue interrupted threads</strong>
                    <span>
                      When Duckweed closes unexpectedly, offer to continue the threads that were working.
                      They return to your Inbox either way
                    </span>
                  </span>
                  <SettingsToggle enabled={askResumeInterrupted} />
                </button>
              )}
              {unusedThreadsHit && (
                <button
                  type="button"
                  className="settings-row settings-action"
                  aria-pressed={closeUnusedThreads}
                  onClick={onToggleCloseUnusedThreads}
                >
                  <span className="settings-copy">
                    <strong>Close idle threads</strong>
                    <span>
                      Close threads you have not opened for a while, even with a conversation.
                      Pinned, scheduled, Inbox and running threads stay open
                    </span>
                  </span>
                  <SettingsToggle enabled={closeUnusedThreads} />
                </button>
              )}
              {unusedThreadsHit && (
                <div className={`settings-row${closeUnusedThreads ? "" : " is-disabled"}`}>
                  <span className="settings-copy">
                    <strong>Unused for</strong>
                    <span>Days since you last opened a thread before it closes</span>
                  </span>
                  <div className="settings-stepper wellbeing-stepper">
                    <button
                      type="button"
                      aria-label="Decrease idle thread days"
                      disabled={!closeUnusedThreads || unusedThreadDays <= MIN_UNUSED_THREAD_DAYS}
                      onClick={() => onUnusedThreadDays(unusedThreadDays - 1)}
                    >
                      −
                    </button>
                    <span>{unusedThreadDays === 1 ? "1 day" : `${unusedThreadDays} days`}</span>
                    <button
                      type="button"
                      aria-label="Increase idle thread days"
                      disabled={!closeUnusedThreads || unusedThreadDays >= MAX_UNUSED_THREAD_DAYS}
                      onClick={() => onUnusedThreadDays(unusedThreadDays + 1)}
                    >
                      +
                    </button>
                  </div>
                </div>
              )}
              {sleepIdleHit && (
                <button
                  type="button"
                  className="settings-row settings-action"
                  aria-pressed={sleepIdleThreads}
                  onClick={onToggleSleepIdleThreads}
                >
                  <span className="settings-copy">
                    <strong>Suspend idle threads</strong>
                    <span>
                      Pause idle background agent sessions that are not running or in your Inbox
                      to save memory. Clicking a thread resumes it automatically
                    </span>
                  </span>
                  <SettingsToggle enabled={sleepIdleThreads} />
                </button>
              )}
              {sleepIdleHit && (
                <div className={`settings-row${sleepIdleThreads ? "" : " is-disabled"}`}>
                  <span className="settings-copy">
                    <strong>Suspend after</strong>
                    <span>Minutes of inactivity before an idle background agent pauses</span>
                  </span>
                  <div className="settings-stepper wellbeing-stepper">
                    <button
                      type="button"
                      aria-label="Decrease suspend idle minutes"
                      disabled={!sleepIdleThreads || sleepIdleMinutes <= MIN_SLEEP_IDLE_MINUTES}
                      onClick={() => onSleepIdleMinutes(stepSleepMinutes(sleepIdleMinutes, -1))}
                    >
                      −
                    </button>
                    <span>{formatDailyLimit(sleepIdleMinutes)}</span>
                    <button
                      type="button"
                      aria-label="Increase suspend idle minutes"
                      disabled={!sleepIdleThreads || sleepIdleMinutes >= MAX_SLEEP_IDLE_MINUTES}
                      onClick={() => onSleepIdleMinutes(stepSleepMinutes(sleepIdleMinutes, 1))}
                    >
                      +
                    </button>
                  </div>
                </div>
              )}
              {automaticApprovalHit && (
                <button type="button" className="settings-row settings-action"
                  aria-pressed={automaticApproval !== null}
                  onClick={() => automaticApproval !== null
                    ? onAutomaticApproval(null) : setAutomaticApprovalOpen(true)}>
                  <span className="settings-copy">
                    <strong>Automatically allow everything</strong>
                    <span>
                      {automaticApproval === null
                        ? "Allow agent permission requests after 1 second across all threads"
                        : automaticApproval === "until-disabled"
                          ? "Enabled until you turn it off. Click to disable"
                          : `Enabled until ${new Date(automaticApproval).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })}. Click to disable`}
                    </span>
                  </span>
                  <SettingsToggle enabled={automaticApproval !== null} />
                </button>
              )}
              {capacityReplyHit && (
                <>
                  <button
                    type="button"
                    className="settings-row settings-action"
                    aria-pressed={codexCapacityReply.enabled}
                    onClick={() => onCodexCapacityReply({
                      ...codexCapacityReply,
                      enabled: !codexCapacityReply.enabled,
                    })}
                  >
                    <span className="settings-copy">
                      <strong>Automatic Codex capacity reply</strong>
                      <span>
                        Send your message after 2 seconds when Codex shows
                        “Selected model is at capacity” in the Custom Agent UI
                      </span>
                    </span>
                    <SettingsToggle enabled={codexCapacityReply.enabled} />
                  </button>
                  <label className="settings-field settings-message-field">
                    <span>
                      <strong>Reply message</strong>
                      <small>
                        {codexCapacityReply.enabled && !codexCapacityReply.message.trim()
                          ? "Enter a message to send automatic replies"
                          : "Each new capacity error triggers one reply. Saved automatically"}
                      </small>
                    </span>
                    <textarea
                      rows={3}
                      value={codexCapacityReply.message}
                      placeholder="continue"
                      onChange={(event) => onCodexCapacityReply({
                        ...codexCapacityReply,
                        message: event.target.value,
                      })}
                    />
                  </label>
                </>
              )}
            </section>
            {matches(
              "mobile notifications android companion phone pair qr apk encrypted response project",
            ) && <MobileNotificationsSettings channel={updateChannel} />}
            </>
          )}

          {showAi && (
            <AiSettings
              autoNameThreads={autoNameThreads}
              onAutoNameThreads={onAutoNameThreads}
              // Saving a key has always turned on search by meaning as well.
              onKeySaved={() => projectSettings?.onSemantic(true)}
              showKey={aiKeyHit}
              showNaming={aiNamingHit}
            />
          )}

          {showTerminal && (
            <section className="settings-section">
              <h2>Terminal</h2>
              {matches("terminal command editor compose commands grid type directly") && (
                <button type="button" className="settings-row settings-action" onClick={onToggleInputMode}>
                  <span className="settings-copy">
                    <strong>Command editor</strong>
                    <span>{inputMode === "editor" ? "Compose commands below the grid" : "Type directly in the terminal"}</span>
                  </span>
                  <SettingsToggle enabled={inputMode === "editor"} />
                </button>
              )}
              {matches("default shell system powershell") && (
                <label className="settings-field">
                  <span>
                    <strong>Default shell</strong>
                    <small>Shell used for new terminal sessions</small>
                  </span>
                  <select value={shell ?? ""} onChange={(event) => onShell(event.target.value || null)}>
                    <option value="">System default</option>
                    {shells.map((info) => (
                      <option key={info.id} value={info.id}>
                        {info.label}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {matches(
                "confirm close running process warn quit thread don't show again dont show",
              ) && (
                <button
                  type="button"
                  className="settings-row settings-action"
                  onClick={onToggleConfirmCloseRunning}
                >
                  <span className="settings-copy">
                    <strong>Confirm before closing</strong>
                    <span>Warn when a thread or the window still has a process running</span>
                  </span>
                  <SettingsToggle enabled={confirmCloseRunning} />
                </button>
              )}
              {explorerIntegration !== null &&
                matches(
                  "explorer open duckweed in new tab folder right click context menu shell integration",
                ) && (
                  <button
                    type="button"
                    className="settings-row settings-action"
                    onClick={onToggleExplorerTab}
                  >
                    <span className="settings-copy">
                      <strong>Open in new tab</strong>
                      <span>Show “Open Duckweed in new tab” when right-clicking a folder</span>
                    </span>
                    <SettingsToggle enabled={explorerIntegration.tab} />
                  </button>
                )}
              {explorerIntegration !== null &&
                matches(
                  "explorer open duckweed in new window folder right click context menu shell integration",
                ) && (
                  <button
                    type="button"
                    className="settings-row settings-action"
                    onClick={onToggleExplorerWindow}
                  >
                    <span className="settings-copy">
                      <strong>Open in new window</strong>
                      <span>Show “Open Duckweed in new window” when right-clicking a folder</span>
                    </span>
                    <SettingsToggle enabled={explorerIntegration.window} />
                  </button>
                )}
              {(section === "Terminal" || searching) &&
                matches("reset suggestions ghost autocomplete history learning clear forget") && (
                <button
                  type="button"
                  className="settings-row settings-action"
                  onClick={() => {
                    void onResetSuggestions().then((cleared) => {
                      if (!cleared) return;
                      setSuggestionsCleared(true);
                      window.setTimeout(() => setSuggestionsCleared(false), 2000);
                    });
                  }}
                >
                  <span className="settings-copy">
                    <strong>Reset suggestions</strong>
                    <span>Forget learned commands so ghost suggestions start fresh</span>
                  </span>
                  <small className="settings-value">{suggestionsCleared ? "Cleared" : "Reset"}</small>
                </button>
              )}
            </section>
          )}

          {showAbout && (
            <section className="settings-section">
              <h2>About</h2>
              <button type="button" className="settings-row settings-action" onClick={onCheckUpdates}>
                <span className="settings-copy">
                  <strong>Check for updates</strong>
                  <span>Look for a newer Duckweed release</span>
                </span>
                <small className="settings-value">{updateLabel}</small>
              </button>
              <div className="settings-row">
                <span className="settings-copy">
                  <strong>Command palette</strong>
                  <span>Search commands and app actions</span>
                </span>
                <kbd>Ctrl+Shift+P</kbd>
              </div>
            </section>
          )}

          {!showAppearance &&
            !showAgents &&
            !showAi &&
            !showTerminal &&
            !showAbout &&
            !showStatistics &&
            !showWellbeing &&
            !showProjects &&
            !projectsHit &&
            !statisticsHit && (
            <div className="settings-empty">
              <strong>No settings found</strong>
              <span>Try a different search.</span>
            </div>
          )}
        </div>
      </main>
      {active && automaticApprovalOpen && (
        <AutomaticApprovalDialog onCancel={closeAutomaticApproval}
          onConfirm={(duration) => {
            onAutomaticApproval(automaticApprovalDeadline(duration));
            setAutomaticApprovalOpen(false);
          }} />
      )}
      {approvalConsentOpen && (
        <ApprovalConsentDialog
          onCancel={() => setApprovalConsentOpen(false)}
          onConfirm={() => {
            onAutoApproveLockedRequests(true);
            setApprovalConsentOpen(false);
          }}
        />
      )}
    </div>
  );
}
