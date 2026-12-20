import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { AGENT_IDS, AGENTS, agentPresentation } from "../lib/agents/catalog";
import type { ProjectCatalog, ProjectEntry } from "../lib/projectCatalog";
import { projectLabels } from "../lib/recentProjects";
import { projectKey } from "../lib/threads";
import { ThreadIcon } from "./ThreadIcon";
import { useBackdropDismiss } from "../lib/dialogBackdrop";
import "./ProjectPreview.css";

interface Props {
  path: string;
  color: string;
  name?: string;
  onEdit?: () => void;
  catalog: ProjectCatalog;
  children: ReactNode;
  onClose: () => void;
  onOpen: (path: string) => void;
}

export function folderProblem(entry?: ProjectEntry) {
  if (entry?.status === "missing") return "Folder not found.";
  if (entry?.status === "unavailable") return "Duckweed can’t access this folder.";
  return "";
}

function provider(agent: string) {
  if (agent === "claudex") return { id: "claude" as const, ...agentPresentation("claude", agent) };
  const id = AGENT_IDS.find(id => id === agent);
  return id ? AGENTS[id] : undefined;
}

const formatExact = new Intl.NumberFormat("en-US").format;

function count(value: number, unit: string) {
  return formatExact(value) + " " + unit + (value === 1 ? "" : "s");
}

function Description({ entry, enabled }: { entry?: ProjectEntry; enabled: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const text = entry?.description?.trim() || entry?.readme?.trim();
  if (!text) {
    if (folderProblem(entry)) return null;
    return <p className="project-preview-note">
      {enabled ? "No description saved yet." : "Project indexing is off in Settings."}
    </p>;
  }

  const source = !entry?.description ? "README excerpt" : entry.agent && (provider(entry.agent)?.label ?? entry.agent);
  const date = entry?.indexedAt && new Date(entry.indexedAt).toLocaleDateString("en", { dateStyle: "medium" });
  const credit = [source, entry?.model, date].filter(Boolean).join(" · ");
  const long = text.length > 460;
  const intro = text.slice(0, 460);
  const excerpt = intro.match(/^[\s\S]{200,}[.!?。！？](?=\s|$)/u)?.[0] ?? intro.replace(/\s+\S*$/, "") + "…";
  return <div className="project-description">
    <p dir="auto">{long && !expanded ? excerpt : text}</p>
    {(credit || long) && <div className="project-description-source">
      {long && <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? "Show less" : "Read more"}
      </button>}
      {credit && <span>{credit}</span>}
    </div>}
  </div>;
}

export function ProjectPreview({ path, name, onEdit, color, catalog, onClose, onOpen, children }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [requested, setRequested] = useState(false);
  const key = projectKey(path);
  const entry = catalog.entries.get(key);
  const problem = folderProblem(entry);
  const languages = entry?.languages ?? [];

  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  useEffect(() => {
    if (!requested) return;
    const timer = window.setTimeout(() => setRequested(false), 2500);
    return () => window.clearTimeout(timer);
  }, [requested]);

  function dismiss() {
    dialog.current?.close();
    onClose();
  }
  const backdrop = useBackdropDismiss(dismiss);

  return <dialog ref={dialog} aria-labelledby={titleId} className={"thread-dialog project-preview" + (problem ? " is-unavailable" : "")}
    style={{ "--folder-color": color } as CSSProperties}
    onCancel={event => { event.preventDefault(); dismiss(); }}
    {...backdrop}>
    <header>
      {children}
      <div>
        <h2 id={titleId}>{name ?? projectLabels(path).name}</h2>
        <p title={path}>{path}</p>
      </div>
      {onEdit && <button type="button" aria-label="Edit project" title="Edit project name, icon and color"
        onClick={onEdit}><ThreadIcon name="new" /></button>}
      <button type="button" aria-label="Close preview" onClick={dismiss}><ThreadIcon name="close" /></button>
    </header>
    <div className="project-preview-body" role="region" aria-label="Project details" tabIndex={0}>
      {problem && <p className="project-preview-problem" role="status">{problem}</p>}
      <div className="project-facts">
        <span>{count(catalog.openThreads.get(key) ?? 0, "open thread")}</span>
        {entry?.fileCount != null && <span>
          {entry.truncated ? formatExact(entry.fileCount) + "+ files" : count(entry.fileCount, "file")}
        </span>}
        {languages.length > 0 && <span title={languages.map(language => language.name + " (" + formatExact(language.count) + ")").join(", ")}>
          {languages.slice(0, 3).map(language => language.name).join(", ")}
        </span>}
      </div>
      <Description key={entry?.indexedAt} entry={entry} enabled={catalog.enabled} />
    </div>
    <footer className="thread-dialog-actions">
      {(catalog.enabled || problem) && <button type="button" disabled={requested} onClick={() => {
        catalog.refresh(path);
        setRequested(true);
      }}>
        <ThreadIcon name="history" />
        {requested ? "Refresh requested" : problem ? "Check folder" : "Refresh description"}
      </button>}
      <button type="button" className="primary" onClick={() => { dismiss(); onOpen(path); }}>
        <ThreadIcon name="terminal" />Open terminal
      </button>
    </footer>
  </dialog>;
}
