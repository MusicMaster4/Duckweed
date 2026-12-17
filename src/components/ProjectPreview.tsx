import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { AGENT_IDS, AGENTS, agentPresentation } from "../lib/agents/catalog";
import type { ProjectCatalog, ProjectEntry } from "../lib/projectCatalog";
import { loadProjectUsage, type ProjectUsage } from "../lib/projectUsage";
import { projectLabels } from "../lib/recentProjects";
import { projectKey } from "../lib/threads";
import { formatExact, formatTokens } from "../lib/usage";
import { AgentProviderIcon } from "./agent/AgentProviderIcon";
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

export function ProjectUsageBreakdown({ usage }: { usage: ProjectUsage }) {
  if (!usage.agents.length) return <p className="project-preview-note">No local agent history for this folder.</p>;

  const { agents } = usage;
  return <div className="project-usage">
    <div className="project-usage-title">
      <h3>Local history</h3>
      <span>{count(agents.length, "agent")} · {count(usage.threads, "thread")}</span>
    </div>
    {usage.threads > 0 && <div className="project-usage-share" aria-hidden="true">
      {agents.filter(row => row.threads > 0).map(row =>
        <span key={row.agent} style={{ flex: row.threads, backgroundColor: provider(row.agent)?.accent ?? "var(--text-faint)" }} />
      )}
    </div>}
    <table aria-label="Agent usage by thread count">
      <thead>
        <tr><th>Agent</th><th aria-sort="descending">Threads</th><th>Tokens</th></tr>
      </thead>
      <tbody>{agents.map(row => {
        const agent = provider(row.agent);
        return <tr key={row.agent}>
          <th scope="row"><span>
            {agent ? <AgentProviderIcon agent={agent.id} program={row.agent} /> : <ThreadIcon name="terminal" />}
            {agent?.label ?? row.agent}
          </span></th>
          <td>{formatExact(row.threads)}</td>
          <td title={row.tokens > 0 ? formatExact(row.tokens) : undefined}>
            {row.tokens > 0 ? formatTokens(row.tokens) : <span>Unavailable</span>}
          </td>
        </tr>;
      })}</tbody>
    </table>
    {usage.tokens > 0 && <div className="project-token-rank">
      <span title={formatExact(usage.tokens)}>{formatTokens(usage.tokens)} recorded tokens</span>
      {usage.rank != null && <span>#{formatExact(usage.rank)} of {count(usage.projects, "project")} by tokens</span>}
    </div>}
  </div>;
}

function Usage({ path }: { path: string }) {
  const [usage, setUsage] = useState<ProjectUsage | null>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    void loadProjectUsage(path).then(
      data => { if (active) setUsage(data); },
      () => { if (active) setUsage(null); },
    );
    return () => { active = false; };
  }, [path, attempt]);

  if (usage === undefined) return <p role="status" className="project-preview-note">Loading local history…</p>;
  if (!usage) return <div role="status" className="project-preview-note">
    Couldn’t load local history.
    <button type="button" onClick={() => { setUsage(undefined); setAttempt(attempt + 1); }}>Retry</button>
  </div>;
  return <ProjectUsageBreakdown usage={usage} />;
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
      <Usage key={path} path={path} />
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
