import { useEffect, useRef, useState } from "react";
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
  onRename: (tabId: string, title: string) => void;
}

let pendingRename: string | null = null;

export function ThreadHeader({ tab, projectName, term, title, home, onHome, color, scheduled, changes, onChanges, onTerminal, toolsOpen, toolsActive, onTools, onRename }: Props) {
  const project = tab.project;
  const [editing, setEditing] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // F2 in the sidebar reveals the thread first, so the request can arrive
    // before this header shows it.
    setEditing(pendingRename === term);
    pendingRename = null;
  }, [term]);
  useEffect(() => bus.on("thread:rename", ({ termId }) => {
    if (termId === term) setEditing(true);
    else pendingRename = termId;
  }), [term]);
  return (
    <div className="thread-heading" data-tauri-drag-region>
      {home ? <strong data-tauri-drag-region>Projects</strong> : <>
        <button className="thread-btn" title="Projects (Ctrl+Shift+N)" aria-label="Projects" onClick={onHome}>
          <ThreadIcon name="back" />
        </button>
        {project && <span className="thread-breadcrumb" style={{ color: color ?? undefined }} title={project.path} data-tauri-drag-region>{projectName ?? project.name}<i>/</i></span>}
        {editing ? <input ref={input} className="thread-rename" autoFocus maxLength={110} aria-label="Thread title"
          defaultValue={title} onFocus={e => e.target.select()}
          onBlur={e => {
            const next = e.target.value.trim();
            if (next && next !== title) onRename(tab.id, next);
            setEditing(false);
          }} onKeyDown={e => {
            if (e.key === "Enter") e.currentTarget.blur();
            if (e.key === "Escape") { e.currentTarget.value = ""; e.currentTarget.blur(); }
          }} />
          : <strong title={title} data-tauri-drag-region onDoubleClick={() => setEditing(true)}>{title}</strong>}
      </>}
      <div className="thread-spacer" data-tauri-drag-region />
      {!home && <button className="thread-btn" title="Rename thread" aria-label="Rename thread"
        aria-pressed={editing} onMouseDown={e => { if (editing) e.preventDefault(); }}
        onClick={() => editing ? input.current?.blur() : setEditing(true)}><ThreadIcon name="pencil" /></button>}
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
