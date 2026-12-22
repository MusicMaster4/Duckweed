import { type ReactNode, useCallback, useRef, useState, useSyncExternalStore } from "react";

import { ChecklistTool } from "./ChecklistTool";
import { ContextTool } from "./ContextTool";
import { PowerWatchTool } from "./PowerWatchTool";
import { ProcessesTool } from "./ProcessesTool";
import { PromptsTool } from "./PromptsTool";
import { ProjectExplorer } from "./ProjectExplorer";
import { Tooltip } from "./Tooltip";
import { WorktreesTool, type WorktreeThread } from "./WorktreesTool";
import * as checklist from "../lib/checklist";
import * as powerWatch from "../lib/powerWatch";
import type { ProcessSnapshot, Worktree } from "../lib/ipc";
import type { EditorReveal, ProjectInfo, ProjectSearchTarget } from "../lib/types";

interface Props {
  project: ProjectInfo | null;
  /** Visible tab. Checklists are filed per tab, and named after it. */
  tabId: string | null;
  tabTitle: string;
  width: number;
  right?: boolean;
  onWidth: (width: number) => void;
  onClose: () => void;
  onInsertPath: (path: string) => void;
  onOpenFolder: (path: string) => void;
  onBrowseProject: () => void;
  onOpenFile: (path: string) => void;
  searchProjects: ProjectSearchTarget[];
  onOpenSearchResult: (projectPath: string, path: string, reveal: EditorReveal) => void;
  /** Every open thread, so a worktree can name who is working in it. */
  threads: readonly WorktreeThread[];
  onShowThread: (id: string) => void;
  /** Start a new thread in a checkout that already exists. */
  onOpenThread: (path: string) => void;
  onNewWorktree: () => void;
  onReviewChanges: (tree: Worktree) => void;
  onShowOwner: (termId: string) => void;
  /** Process owners belonging to the visible thread. */
  ownerNames: ReadonlyMap<string, string>;
  /** Process owners in the project's other threads. */
  otherOwners: ReadonlyMap<string, string>;
  /** Keep app-wide activity chrome current when the Processes tool scans or acts. */
  onProcessSnapshot: (snapshot: ProcessSnapshot) => ReadonlySet<number> | undefined;
  /** Owned by App: the dock unmounts while Settings is up, and the tool the
      user was reading has to still be there when they come back. */
  section: SectionId;
  onSection: (section: SectionId) => void;
}

export const TOOLS_MIN_WIDTH = 190;
export const TOOLS_MAX_WIDTH = 560;

export type SectionId =
  | "files"
  | "worktrees"
  | "prompts"
  | "checklist"
  | "context"
  | "processes"
  | "power";

/**
 * The picker at the top of the panel: every tool the dock holds, named, in one
 * row of clickable chips. Icons alone stop being legible the moment there is
 * more than one of them, and this list is meant to grow.
 */
const SECTIONS: { id: SectionId; label: string; icon: ReactNode }[] = [
  {
    id: "files",
    label: "Files",
    icon: (
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M9 2H4.5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1V5.5z" />
        <path d="M9 2v3.5h3.5" />
      </svg>
    ),
  },
  {
    id: "worktrees",
    label: "Worktrees",
    icon: (
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="4.5" cy="3.5" r="1.5" />
        <circle cx="4.5" cy="12.5" r="1.5" />
        <circle cx="11.5" cy="5.5" r="1.5" />
        <path d="M4.5 5v6M11.5 7c0 2.6-7 1.4-7 4" />
      </svg>
    ),
  },
  {
    id: "checklist",
    label: "Checklist",
    icon: (
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M2.5 4.5l1.5 1.5 2.5-3" />
        <path d="M2.5 11l1.5 1.5 2.5-3" />
        <path d="M8.5 4.5h5M8.5 11h5" />
      </svg>
    ),
  },
  {
    id: "prompts",
    label: "Prompts",
    icon: (
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M3 2.5h10v8H7l-3.5 3v-3H3z" />
        <path d="M5.5 5.5h5M5.5 7.8h3.5" />
      </svg>
    ),
  },
  {
    id: "context",
    label: "Context",
    icon: (
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M8 2.5l5.5 2.7L8 7.9 2.5 5.2z" />
        <path d="M2.5 8L8 10.7 13.5 8" />
        <path d="M2.5 10.8L8 13.5l5.5-2.7" />
      </svg>
    ),
  },
  {
    id: "processes",
    label: "Processes",
    icon: (
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M1.5 8.5h3L6 4l3 8.5 1.5-4h4" />
      </svg>
    ),
  },
  {
    id: "power",
    label: "Power",
    icon: (
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M8 2v5" />
        <path d="M4.9 4.4a5 5 0 1 0 6.2 0" />
      </svg>
    ),
  },
];

/**
 * Warp's left dock: a strip of tools that shares the window with the grid
 * instead of covering it, so a folder can be read while a command runs.
 */
export function ToolsPanel({
  project,
  tabId,
  tabTitle,
  width,
  right = false,
  onWidth,
  onClose,
  onInsertPath,
  onOpenFolder,
  onBrowseProject,
  onOpenFile,
  searchProjects,
  onOpenSearchResult,
  threads,
  onShowThread,
  onOpenThread,
  onNewWorktree,
  onReviewChanges,
  onShowOwner,
  ownerNames,
  otherOwners,
  onProcessSnapshot,
  section,
  onSection,
}: Props) {
  const [dragging, setDragging] = useState(false);
  const start = useRef({ x: 0, width });
  const liveWidth = useRef(width);
  if (!dragging) liveWidth.current = width;

  // Badges on the picker, so a list with work left in it and an armed power
  // watch are both visible from whichever tool happens to be open.
  const readOpenItems = useCallback(() => (tabId ? checklist.openCount(tabId) : 0), [tabId]);
  const openItems = useSyncExternalStore(checklist.subscribe, readOpenItems, readOpenItems);
  const watchPhase = useSyncExternalStore(
    powerWatch.subscribe,
    () => powerWatch.getState().phase,
    () => powerWatch.getState().phase,
  );

  const onResizeDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      const renderedWidth = e.currentTarget.parentElement?.getBoundingClientRect().width ?? width;
      start.current = { x: e.clientX, width: renderedWidth };
      liveWidth.current = renderedWidth;
      setDragging(true);
    },
    [width],
  );

  const onResizeMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
      const next = start.current.width + (right ? -1 : 1) * (e.clientX - start.current.x);
      liveWidth.current = Math.min(TOOLS_MAX_WIDTH, Math.max(TOOLS_MIN_WIDTH, Math.round(next)));
      onWidth(liveWidth.current);
    },
    [onWidth, right],
  );

  const onResizeUp = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      setDragging(false);
      onWidth(liveWidth.current);
    },
    [onWidth],
  );

  const badgeFor = (id: SectionId): ReactNode => {
    if (id === "checklist" && openItems > 0) {
      return <span className="tools-tab-badge">{openItems}</span>;
    }
    if (id === "power" && (watchPhase === "armed" || watchPhase === "countdown")) {
      return (
        <span
          className={`tools-tab-dot ${watchPhase === "countdown" ? "is-hot" : ""}`}
          aria-label="armed"
        />
      );
    }
    return null;
  };

  return (
    // Width comes from `--tools-width` on the motion wrapper, clamped there so
    // the dock cannot take over a small window. Resizing starts from this
    // rendered width so the handle responds immediately when the clamp applies.
    <aside className="tools" data-tour="tools-panel">
      <header className="tools-rail">
        <div className="tools-picker" role="tablist" aria-label="Tools">
          {SECTIONS.map((entry) => (
            <button
              key={entry.id}
              type="button"
              role="tab"
              title={entry.label}
              aria-label={entry.label}
              className={`tools-tab ${section === entry.id ? "is-active" : ""}`}
              aria-selected={section === entry.id}
              onClick={() => onSection(entry.id)}
            >
              {entry.icon}
              <span className="tools-tab-label">{entry.label}</span>
              {badgeFor(entry.id)}
            </button>
          ))}
        </div>
        <Tooltip title="Hide the dock" detail="Return to the full conversation." shortcut="Ctrl+Shift+X">
          <button
            type="button"
            className="tools-hide"
            aria-label="Hide the tools panel"
            onClick={onClose}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
            </svg>
          </button>
        </Tooltip>
      </header>

      <div className="tools-body">
        {section === "files" && (
          <ProjectExplorer
            project={project}
            onInsertPath={onInsertPath}
            onOpenFolder={onOpenFolder}
            onBrowseProject={onBrowseProject}
            onOpenFile={onOpenFile}
            searchProjects={searchProjects}
            onOpenSearchResult={onOpenSearchResult}
          />
        )}
        {section === "checklist" && <ChecklistTool scope={tabId} scopeLabel={tabTitle} />}
        {section === "prompts" && <PromptsTool />}
        {section === "context" && <ContextTool project={project} onOpenFile={onOpenFile} />}
        {section === "processes" && (
          <ProcessesTool
            ownerNames={ownerNames}
            otherOwners={otherOwners}
            onSnapshot={onProcessSnapshot}
            onShowOwner={onShowOwner}
          />
        )}
        {section === "power" && <PowerWatchTool />}
        {section === "worktrees" && (
          <WorktreesTool
            project={project}
            threads={threads}
            onShowThread={onShowThread}
            onOpenThread={onOpenThread}
            onNewWorktree={onNewWorktree}
            onReviewChanges={onReviewChanges}
          />
        )}
      </div>

      <div
        className={`tools-resize ${dragging ? "is-dragging" : ""}`}
        onPointerDown={onResizeDown}
        onPointerMove={onResizeMove}
        onPointerUp={onResizeUp}
        onPointerCancel={onResizeUp}
      />
    </aside>
  );
}
