import { useEffect, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import * as history from "../lib/agents/history";
import * as agents from "../lib/agents/session";
import { AGENTS } from "../lib/agents/catalog";
import type { AgentId } from "../lib/agents/types";
import { HANDOFFS, continuationPrompt, handoffContext, projectKey, promptTitle, type ThreadRequest, type ThreadStart } from "../lib/threads";
import { AgentProviderIcon } from "./agent/AgentProviderIcon";
import { ThreadIcon } from "./ThreadIcon";
import { useBackdropDismiss } from "../lib/dialogBackdrop";

const providers: AgentId[] = ["claude", "codex", "antigravity", "grok"];
const historyProviders: AgentId[] = ["claude", "codex", "antigravity", "grok", "opencode", "cursor"];
type PastThread = history.AgentSessionSummary & { agent: AgentId };
interface Props {
  request: ThreadRequest;
  projects: string[];
  enabled: Record<AgentId, boolean>;
  onStart: (start: ThreadStart) => Promise<void>;
  onClose: () => void;
}

export function ThreadLauncher({ request, projects, enabled, onStart, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [path, setPath] = useState(request.path || projects[0] || "");
  const past = request.mode === "history";
  const handoff = request.mode === "handoff";
  const [source] = useState(() => request.term ? agents.get(request.term) : null);
  const [agent, setAgent] = useState<AgentId>(() => {
    const last = localStorage.getItem("duckweed:last-provider");
    return request.agent ?? (handoff ? source?.agent === "codex" ? "claude" : "codex" :
      providers.find(id => id === last && enabled[id]) ?? providers.find(id => enabled[id]) ?? "claude");
  });
  const isolate = request.mode === "worktree";
  const [branch, setBranch] = useState("");
  const [destination, setDestination] = useState("");
  const [targets] = useState(() => handoff && source ? agents.activeTermIds().flatMap(term => {
    const other = agents.get(term);
    if (term === request.term || !other?.sessionId || projectKey(other.cwd) !== projectKey(source.cwd) ||
      !["idle", "working"].includes(other.status)) return [];
    const first = other.items.find(item => item.kind === "user");
    return [{ term, sessionId: other.sessionId, agent: other.agent, title: first ? promptTitle(first.text) : other.label }];
  }) : []);
  const target = targets.find(other => other.term === destination);
  const [draft, setDraft] = useState("");
  const [context, setContext] = useState(() => handoff && source ? handoffContext(source.items) : "");
  const [goal, setGoal] = useState<keyof typeof HANDOFFS>("Continue");
  const [query, setQuery] = useState("");
  const [historyAgent, setHistoryAgent] = useState<AgentId | "">("");
  const [rows, setRows] = useState<PastThread[]>([]);
  const [failed, setFailed] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [available, setAvailable] = useState<Set<string> | null>(null);
  const text = handoff ? continuationPrompt(
    [HANDOFFS[goal], draft.trim()].filter(Boolean).join("\n\n"),
    { label: source?.label ?? "agent", text: context },
  ) : draft;
  const blocked = (id: AgentId) => !enabled[id] ? "Enable Custom Agent UI for " + AGENTS[id].label + " in Settings." :
    available?.size && !AGENTS[id].binaries.some(name => available.has(name)) ? AGENTS[id].label + " was not found on PATH." : "";
  const backdrop = useBackdropDismiss(() => { if (!busy) onClose(); });
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    el.querySelector<HTMLElement>("[data-autofocus]")?.focus();
    void agents.probeAvailability().then(setAvailable);
    return () => el.close();
  }, []);
  useEffect(() => {
    if (!past || !path) return;
    let disposed = false;
    setLoading(true);
    setFailed([]);
    setRows([]);
    const ids = historyProviders.filter(history.canResume);
    // Read one chosen folder on demand. Switching folders invalidates older results.
    void Promise.allSettled(ids.map(id => history.list(id, path))).then(results => {
      if (disposed) return;
      const missing: string[] = [];
      const merged = results.flatMap((result, i) => {
        if (result.status === "rejected") {
          missing.push(AGENTS[ids[i]].label);
          return [];
        }
        return result.value.map(row => ({ ...row, agent: ids[i] }));
      });
      setRows(merged.sort((a, b) => b.updatedAt - a.updatedAt));
      setFailed(missing);
      setLoading(false);
    });
    return () => { disposed = true; };
  }, [past, path, revision]);

  async function start(options: ThreadStart) {
    if (busy || !path) return;
    if (options.agent && blocked(options.agent)) {
      setError(blocked(options.agent));
      return;
    }
    if (isolate && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,59}$/.test(branch)) {
      setError("Enter a worktree name with letters, numbers, dashes or underscores.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await onStart({ ...options, worktree: isolate ? branch : undefined, destination: target });
      if (options.agent) localStorage.setItem("duckweed:last-provider", options.agent);
      onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      setBusy(false);
    }
  }
  const matches = rows.filter(row => (!historyAgent || row.agent === historyAgent) &&
    [row.title, AGENTS[row.agent].label, row.model].join(" ").toLowerCase().includes(query.trim().toLowerCase()));
  const folders = [...new Map([path, ...projects].filter(Boolean).map(folder => [projectKey(folder), folder])).values()];
  return (
    <dialog className="thread-dialog" ref={dialog} aria-labelledby="thread-heading"
      onCancel={e => { e.preventDefault(); if (!busy) onClose(); }} {...backdrop}>
      <div className="thread-dialog-head">
        <h2 id="thread-heading">{handoff ? "Hand off to another agent" : past ? "Resume a thread" : "Create a Git worktree"}</h2>
        <button className="thread-btn" disabled={busy} title="Close" aria-label="Close" onClick={onClose}><ThreadIcon name="close" /></button>
      </div>
      <div className="thread-fields">
        <div className="thread-project">
          <ThreadIcon name="folder" />
          <select aria-label="Project" value={path} disabled={busy || !past || !path}
            onChange={e => { setPath(e.target.value); setError(""); }}>
            {!path && <option value="">Choose a project folder</option>}
            {folders.map(folder => <option value={folder} key={folder}>{folder}</option>)}
          </select>
          {past && <button disabled={busy} onClick={async () => {
            try {
              const chosen = await open({ directory: true, multiple: false, defaultPath: path || undefined });
              if (typeof chosen === "string") { setPath(chosen); setError(""); }
            } catch { setError("Choose a local folder in the desktop app."); }
          }}>Browse</button>}
        </div>
        {past ? <>
          <div className="thread-history-search">
            <input data-autofocus placeholder="Search conversation titles" aria-label="Search history" value={query}
              onChange={e => setQuery(e.target.value)} />
            <select aria-label="Filter history by agent" value={historyAgent}
              onChange={e => setHistoryAgent(e.target.value as AgentId | "")}>
              <option value="">All agents</option>
              {historyProviders.filter(history.canResume).map(id => <option key={id} value={id}>{AGENTS[id].label}</option>)}
            </select>
          </div>
          <div className="thread-history">
            {matches.map(row => (
              <button key={row.agent + row.id} disabled={busy} title={row.title}
                onClick={() => void start({ path, agent: row.agent, resume: row })}>
                <AgentProviderIcon agent={row.agent} />
                <span>{row.title || "Untitled thread"}<small>{[AGENTS[row.agent].label, row.model].filter(Boolean).join(" · ")}</small></span>
                <time>{history.timeAgo(row.updatedAt)}</time>
              </button>
            ))}
            {!matches.length && <p>{!path ? "Choose a folder to see its history." : loading ? "Loading history…" : "No conversations found."}</p>}
          </div>
          {failed.length > 0 && <div role="alert">Could not read {failed.join(", ")}. <button onClick={() => setRevision(n => n + 1)}>Retry</button></div>}
        </> : isolate ? <form className="worktree-form" onSubmit={event => {
          event.preventDefault();
          void start({ path, agent: null });
        }}>
          <label>Worktree name
            <input data-autofocus value={branch} disabled={busy} placeholder="Worktree name" maxLength={60}
              onChange={e => { setBranch(e.target.value); setError(""); }} />
          </label>
          <p>Create duckweed/{branch || "name"} from HEAD in a sibling folder. Uncommitted changes stay here.</p>
          <div className="thread-dialog-actions"><span />
            <button type="submit" className="primary" disabled={busy || !branch || !path}>Create and open terminal</button>
          </div>
        </form> : <>
          <div className="thread-providers">
            {providers.map(id => <button key={id} type="button" disabled={busy}
              aria-pressed={agent === id} title={blocked(id) || AGENTS[id].label}
              onClick={() => { setAgent(id); setDestination(""); setError(""); }}>
              <AgentProviderIcon agent={id} />{AGENTS[id].label}
            </button>)}
          </div>
          {targets.some(other => other.agent === agent) && <label>Destination
            <select value={destination} disabled={busy} onChange={e => setDestination(e.target.value)}>
              <option value="">New thread</option>
              {targets.filter(other => other.agent === agent).map(other =>
                <option key={other.term} value={other.term}>{other.title}</option>)}
            </select>
          </label>}
          <div className="thread-goals">
            {(Object.keys(HANDOFFS) as (keyof typeof HANDOFFS)[]).map(key =>
              <button key={key} aria-pressed={goal === key} onClick={() => setGoal(key)}>{key}</button>)}
          </div>
          <p>{HANDOFFS[goal]}</p>
          <label>Context from {source?.label} · First request and recent messages
            <textarea rows={5} value={context} onChange={e => setContext(e.target.value)} />
          </label>
          <textarea data-autofocus value={draft} aria-label="Instructions" disabled={busy}
            placeholder="Additional instructions (optional)"
            rows={2} onChange={e => setDraft(e.target.value)}
            onKeyDown={e => {
              if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && text.trim())
                void start({ path, agent, draft: text, send: true });
            }} />
          {blocked(agent) && <p role="status">{blocked(agent)}</p>}
          <div className="thread-dialog-actions">
            <span />
            {!target && <button disabled={busy || !path || !!blocked(agent)}
              onClick={() => void start({ path, agent, draft: text })}>
              Open draft
            </button>}
            {text.trim() && <button className="primary" disabled={busy || !path || !!blocked(agent)}
              title="Send to the selected agent (Ctrl+Enter)" onClick={() => void start({ path, agent, draft: text, send: true })}>
              <ThreadIcon name="send" />{target ? "Send to thread" : "Send"}
            </button>}
          </div>
        </>}
        {error && <div role="alert">{error}</div>}
      </div>
    </dialog>
  );
}
