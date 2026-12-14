import * as bus from "../lib/bus";
import type { DiffStats, Tab } from "../lib/types";
import { ThreadIcon } from "./ThreadIcon";

interface Props {
  tab: Tab;
  projectName?: string;
  term: string;
  title: string;
  home: boolean;
  onHome: () => void;
  color: string | null;
  scheduled: boolean;
  changes: DiffStats | null;
  onChanges: () => void;
  onTerminal: () => void;
  toolsOpen: boolean;
  toolsActive: boolean;
  onTools: () => void;
}

export function ThreadHeader({ tab, projectName, term, title, home, onHome, color, scheduled, changes, onChanges, onTerminal, toolsOpen, toolsActive, onTools }: Props) {
  const project = tab.project;
  return (
    <div className="thread-heading" data-tauri-drag-region>
      {home ? <strong data-tauri-drag-region>Projects</strong> : <>
        <button className="thread-btn" title="Projects (Ctrl+Shift+N)" aria-label="Projects" onClick={onHome}>
          <ThreadIcon name="back" />
        </button>
        {project && <span className="thread-breadcrumb" style={{ color: color ?? undefined }} title={project.path} data-tauri-drag-region>{projectName ?? project.name}<i>/</i></span>}
        <strong title={title} data-tauri-drag-region>{title}</strong>
      </>}
      <div className="thread-spacer" data-tauri-drag-region />
      {!home && project && <>
        <button className="thread-btn" data-thread-schedule data-scheduled={scheduled} title="Schedule messages and manage triggers" aria-label="Schedule messages"
          onClick={e => {
            const { right, bottom } = e.currentTarget.getBoundingClientRect();
            bus.emit("thread:schedule", { termId: term, right, bottom });
          }}><ThreadIcon name="clock" /></button>
        {project.is_git && <button className="thread-btn" title="Review changes (Ctrl+Shift+G)" aria-label="Review changes" onClick={onChanges}>
          <ThreadIcon name="diff" />
          {!!changes?.files && <span className="thread-stats">+{changes.insertions} <i>-{changes.deletions}</i></span>}
        </button>}
        <button className="thread-btn" aria-label="New terminal in this folder" title="New terminal in this folder (Ctrl+Shift+E)" onClick={onTerminal}>
          <ThreadIcon name="terminal" />
        </button>
      </>}
      <button className="thread-btn" aria-label="Tools panel" title={toolsActive && !toolsOpen ? "Tools panel, activity running (Ctrl+Shift+X)" : "Tools panel (Ctrl+Shift+X)"} aria-pressed={toolsOpen} onClick={onTools}>
        <ThreadIcon name="tools" />{toolsActive && !toolsOpen && <span className="tools-trigger-activity" />}
      </button>
    </div>
  );
}
