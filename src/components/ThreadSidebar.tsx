import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type MutableRefObject } from "react";
import { inboxRows, reviewRemaining } from "../lib/inbox";
import { useThreads, type ThreadSource } from "../hooks/useThreads";
import * as bus from "../lib/bus";
import { matchesScheduleDestination, type TimedSend } from "../lib/scheduledSend";
import { timeAgo } from "../lib/agents/history";
import { ProjectGlyph } from "./ProjectEditor";
import { tabColorHex } from "../lib/tabColors";
import { projectKey, type ProjectColors, inFilter, threadGroups, type Thread, type ThreadFilter } from "../lib/threads";
import { isSupportedAgent } from "../lib/agents/launch";
import { AgentProviderIcon } from "./agent/AgentProviderIcon";
import { ThreadFollowUp, canFollowUp } from "./ThreadFollowUp";
import { ProjectActions, type ProjectControls } from "./ProjectActions";
import { ThreadIcon } from "./ThreadIcon";
import "./ThreadSidebar.css";

interface Props extends ThreadSource {
  inboxOrder: MutableRefObject<readonly string[] | null>;
  /** How long a read thread stays in the Inbox after you leave it. */
  reviewMs: number;
  projects: ProjectControls;
  active: string | null;
  highlighted: string | null;
  colors: ProjectColors;
  onRename: (id: string, title: string) => void;
  onPin: (tabId: string) => void;
  onClose: (tabId: string) => void;
  onNew: () => void;
  onBrowse: () => void;
  onQuickTerminal: () => void;
  onCommands: () => void;
  onPower: () => void;
  onCancel: (term: string, id?: string) => void;
  schedule: (term: string, message: TimedSend) => boolean;
  onCancelAfter: (term: string) => void;
  power: boolean;
}

function projectTint(color?: string) {
  return color ? { "--thread-project-color": color } as CSSProperties : undefined;
}

function stateText(row: Thread) {
  if (row.status === "waiting") return "Needs you";
  if (row.status === "starting") return "Starting";
  if (row.status === "working") return row.pending ? `Running +${row.pending}` : "Running";
  if (row.status === "error") return "Error";
  if (row.status === "exited") return "Exited";
  if (row.unread) return "";
  return timeAgo(row.at).replace("just now", "").replace(" ago", "");
}

function minutesLeft(ms: number) {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

// Countdown for a read Inbox thread. It starts full when you leave the
// thread and drains until the thread leaves the Inbox.
function InboxTimer({ until, span }: { until: number; span: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!Number.isFinite(until)) return;
    setNow(Date.now());
    const step = Math.min(15_000, Math.max(1000, span / 200));
    const timer = window.setInterval(() => setNow(Date.now()), step);
    return () => window.clearInterval(timer);
  }, [until, span]);
  const remaining = reviewRemaining(until, now, span);
  const label = Number.isFinite(until)
    ? `Leaves the Inbox in ${minutesLeft(until - now)}`
    : `Leaves the Inbox ${minutesLeft(span)} after you close it`;
  return <span className="thread-inbox-timer" role="img" aria-label={label} title={label}
    style={{ "--remaining": remaining } as CSSProperties} />;
}

function reveal(termId: string) {
  bus.emit("term:reveal", { termId });
}

const filters: ThreadFilter[] = ["All", "Running", "Inbox", "Scheduled"];

const filterKey = "duckweed:thread-filter";

function savedFilter(): ThreadFilter {
  try {
    const saved = localStorage.getItem(filterKey);
    return filters.find(name => name === saved) ?? "All";
  } catch {
    return "All";
  }
}

// Slide the remaining rows into the freed space without keeping a dead
// button mounted. Measure layout offsets so scrolling never triggers motion.
function useInboxMotion(list: { current: HTMLDivElement | null }, terms: string[] | null, query: string) {
  const last = useRef<Map<HTMLElement, number>>();
  const signature = terms?.join("\0");
  useLayoutEffect(() => {
    const container = list.current;
    if (!container || signature === undefined || query || matchMedia("(prefers-reduced-motion: reduce)").matches) {
      last.current = undefined;
      return;
    }
    const positions = new Map<HTMLElement, number>();
    for (const el of container.querySelectorAll<HTMLElement>(".thread-group, .thread-entry")) {
      positions.set(el, el.offsetTop);
    }
    const before = last.current;
    last.current = positions;
    if (!before) return;
    for (const [el, y] of positions) {
      const old = before.get(el);
      if (old === y) continue;
      el.animate(old == null
        ? [{ opacity: 0, transform: "translateX(-9px)" }, { opacity: 1, transform: "none" }]
        : [{ transform: "translateY(" + (old - y) + "px)" }, { transform: "none" }],
      { duration: 215, easing: "cubic-bezier(.18,.72,.18,1)" });
    }
  }, [list, signature, query]);
}

export function ThreadSidebar(props: Props) {
  const rows = useThreads(props);
  const [editing, setEditing] = useState<string | null>(null);
  const appearance = props.projects.appearance;
  const [followUp, setFollowUp] = useState(false);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<ThreadFilter>(savedFilter);
  function chooseFilter(next: ThreadFilter) {
    setFilter(next);
    try { localStorage.setItem(filterKey, next); } catch { /* Storage may be unavailable. */ }
  }
  const [folded, setFolded] = useState<Set<string>>(() => new Set());
  const input = useRef<HTMLInputElement>(null);
  const selected = useRef<HTMLButtonElement>(null);
  const previous = useRef<readonly string[]>([]);
  const inbox = inboxRows(previous.current, rows.filter(row => inFilter(row, "Inbox")));
  const running = rows.filter(row => inFilter(row, "Running")).length;
  const counts: Partial<Record<ThreadFilter, number>> = { Running: running, Inbox: inbox.length };
  const groups = threadGroups(filter === "Inbox" ? inbox : rows, query, filter, appearance.name);
  const list = useRef<HTMLDivElement>(null);
  const displayed = filter === "Inbox" ? groups.flatMap(([, group]) => group.map(row => row.term)) : null;
  useInboxMotion(list, displayed, query);
  // Capture the visible order before a reply changes the agent's status.
  // Arrivals only update this list. Navigation is driven by user input.
  useLayoutEffect(() => {
    previous.current = inbox.map(row => row.term);
    props.inboxOrder.current = displayed;
    return () => { props.inboxOrder.current = null; };
  }, [inbox, displayed, props.inboxOrder]);
  const projectNames = new Map<string, Set<string>>();
  for (const { tab, project } of rows) {
    if (!tab.project) continue;
    const name = appearance.name(project).toLowerCase();
    const paths = projectNames.get(name) ?? new Set();
    paths.add(projectKey(project));
    projectNames.set(name, paths);
  }
  const current = rows.find(row => row.term === props.active);
  const path = current?.project || undefined;
  useEffect(() => bus.on("thread:search", () => input.current?.select()), []);
  useEffect(() => {
    if (!current) return;
    const key = current.tab.pinned ? ":pinned" : projectKey(current.project);
    setFolded(prev => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
    const frame = requestAnimationFrame(() => selected.current?.scrollIntoView({ block: "nearest" }));
    return () => cancelAnimationFrame(frame);
  }, [props.active, current?.tab.pinned, current?.project]);
  const open = (mode: "new" | "history", folder = path) => bus.emit("thread:open", { mode, path: folder });

  return (
    <aside className="thread-sidebar" aria-label="Threads">
      <div className="thread-actions">
        <button className="thread-new" onClick={props.onNew} title={props.active ? "Choose a project (Ctrl+Shift+N)" : "New thread in the last project (Ctrl+Shift+D)"}>
          <ThreadIcon name="new" />New thread
        </button>
        {rows.some(row => row.hasSubagents) && <button className="thread-btn" aria-label="Agent map" title="Agent map"
          onClick={() => bus.emit("agent:map", { termId: current?.term })}><ThreadIcon name="network" /></button>}
        {props.active !== null && <button className="thread-btn" aria-label="Open project" title="Open project" onClick={props.onBrowse}>
          <ThreadIcon name="addFolder" />
        </button>}
        <button className="thread-btn" aria-label="Quick terminal" title="Quick terminal" onClick={props.onQuickTerminal}>
          <ThreadIcon name="terminal" />
        </button>
        <button className="thread-btn" aria-label="Resume a conversation" title="Resume a conversation" onClick={() => open("history")}>
          <ThreadIcon name="history" />
        </button>
      </div>
      <div className="thread-search">
        <ThreadIcon name="search" />
        <input ref={input} placeholder="Search threads" aria-label="Search open threads" value={query}
          onChange={e => setQuery(e.target.value)}
          onKeyDown={e => {
            if (e.key === "Escape") { setQuery(""); input.current?.blur(); }
            if (e.key === "Enter" && groups.length) reveal(groups[0][1][0].term);
          }} />
        {query && <button aria-label="Clear search" onClick={() => setQuery("")}><ThreadIcon name="close" /></button>}
      </div>
      <div className="thread-filters">
        {filters.map(name => (
          <button key={name} data-thread-filter={name} aria-pressed={filter === name} onClick={() => chooseFilter(name)}
            title={name === "Inbox" ? `Approvals, errors and completed threads. Read threads stay for ${minutesLeft(props.reviewMs)} after you leave.` : undefined}>
            {name}{!!counts[name] && <i>{counts[name]}</i>}
          </button>
        ))}
      </div>
      <div className="thread-list" ref={list}>
        {groups.map(([key, group]) => {
          const { project } = group[0];
          const pinned = key === ":pinned";
          const color = tabColorHex(props.colors[projectKey(project)]) ?? undefined;
          const name = project ? appearance.name(project) : "Workspace";
          const parent = (projectNames.get(name.toLowerCase())?.size ?? 0) > 1
            ? project.split(/[\\/]/).filter(Boolean).at(-2) : undefined;
          const expanded = !folded.has(key) || query.trim() !== "" || filter !== "All";
          return (
            <section key={key} data-thread-group={key} style={pinned ? undefined : projectTint(color)}>
              <div className="thread-group" onContextMenu={event => {
                if (!project || pinned) return;
                event.preventDefault();
                appearance.edit(project);
              }}>
                {project && !pinned && <button className="thread-project-color" style={{ color }}
                  aria-label={`Edit project ${name}`} title="Edit project name, icon and color"
                  onClick={() => appearance.edit(project)}>
                  <ProjectGlyph icon={appearance.saved.get(projectKey(project))?.icon} />
                </button>}
                <button className="thread-group-toggle" title={pinned ? "Pinned threads" : project} aria-expanded={expanded}
                  disabled={!!query.trim() || filter !== "All"}
                  onClick={() => setFolded(prev => {
                    const next = new Set(prev);
                    if (next.has(key)) next.delete(key); else next.add(key);
                    return next;
                  })}>
                  {(pinned || !project) && <ThreadIcon name={pinned ? "pin" : "folder"} />}
                  <b>{pinned ? "Pinned" : name}</b>
                  {parent && !pinned && <small>{parent}</small>}
                  <ThreadIcon name="chevron" />
                </button>
                {project && !pinned && <ProjectActions path={project} controls={props.projects} />}
                {project && !pinned && <button className="thread-btn" aria-label={`New thread in ${name}`}
                  title="New thread in this project" onClick={() => open("new", project)}><ThreadIcon name="plus" /></button>}
              </div>
              {expanded && group.map(row => {
                const active = row.term === props.active;
                const until = props.reviews?.get(row.term);
                const timer = filter === "Inbox" && until !== undefined && !row.unread && row.status === "idle";
                const status = timer ? "" : stateText(row);
                const description = row.unread ? `${status || "Completed"}, unread` : status;
                const scheduled = inFilter(row, "Scheduled");
                const conversation = row.agent ? { agent: row.agent, sessionId: row.sessionId } : null;
                const provider = row.agent ?? (isSupportedAgent(row.label) ? row.label : null);
                const rowColor = pinned ? tabColorHex(props.colors[projectKey(row.project)]) : undefined;
                if (editing === row.term) return (
                  <input key={row.term} className="thread-rename" autoFocus maxLength={110} aria-label="Rename thread"
                    defaultValue={row.title} onFocus={e => e.target.select()}
                    onBlur={e => {
                      const title = e.target.value.trim();
                      if (title && title !== row.title) props.onRename(row.tab.id, title);
                      setEditing(null);
                    }} onKeyDown={e => {
                      if (e.key === "Enter") e.currentTarget.blur();
                      if (e.key === "Escape") { e.currentTarget.value = ""; e.currentTarget.blur(); }
                    }} />
                );
                return (
                  <div className="thread-entry" key={row.term} style={projectTint(rowColor ?? undefined)}
                    data-highlight={props.highlighted === row.term} data-state={row.status} data-unread={row.unread}>
                    <button className="thread-row" data-thread-term={row.term} ref={active ? selected : undefined}
                      aria-current={active ? "page" : undefined}
                      aria-label={[pinned && row.project && appearance.name(row.project), row.title, description, scheduled && "Scheduled"].filter(Boolean).join(", ")}
                      title={[row.title, row.label, row.project, description].filter(Boolean).join("\n")}
                      onClick={() => reveal(row.term)} onDoubleClick={() => setEditing(row.term)}
                      onKeyDown={e => { if (e.key === "F2") setEditing(row.term); }}>
                      {provider ? <AgentProviderIcon agent={provider} program={row.program} /> : <ThreadIcon name="terminal" />}
                      <span className="thread-row-title">
                        {pinned && row.tab.project && <small>{appearance.name(row.project)}</small>}
                        <span className="thread-title-text">{row.title}</span>
                      </span>
                      <span className="thread-row-state">
                        {scheduled && <ThreadIcon name="clock" />}{status}
                        {timer && <InboxTimer until={until} span={props.reviewMs} />}
                      </span>
                    </button>
                    <div className="thread-row-actions">
                      <button className="thread-btn" title="Rename thread (F2)" aria-label="Rename thread"
                        onClick={() => setEditing(row.term)}><ThreadIcon name="new" /></button>
                      <button className="thread-btn" title={row.tab.pinned ? "Unpin thread" : "Pin thread"}
                        aria-label={row.tab.pinned ? "Unpin thread" : "Pin thread"} onClick={() => props.onPin(row.tab.id)}>
                        <ThreadIcon name="pin" />
                      </button>
                      <button className="thread-btn" title="Close thread"
                        aria-label="Close thread" onClick={() => props.onClose(row.tab.id)}><ThreadIcon name="close" /></button>
                    </div>
                    {filter === "Scheduled" && <>
                      {row.after && <div className="thread-queue">
                        <span title={row.after.targetLabel}>
                          After {row.after.targetLabel}
                          {!matchesScheduleDestination(row.after, conversation, row.rawAgent)
                            ? <small>Paused until the original thread resumes</small>
                            : row.after.triggered && <small>Waiting to send</small>}
                        </span>
                        <button aria-label={"Cancel trigger for " + row.title}
                          onClick={() => props.onCancelAfter(row.term)}>Cancel</button>
                      </div>}
                      {row.scheduled.map((message, i) =>
                        <div className="thread-queue" key={message.id ?? i}>
                          <span title={message.text}>
                            {new Date(message.at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}
                            {message.repeat && ` · ${message.repeat.remaining} left`}
                            {!matchesScheduleDestination(message, conversation, row.rawAgent) && <small>Paused until the original thread resumes</small>}
                            <small>{message.text || "Current draft"}</small>
                          </span>
                          <button onClick={() => props.onCancel(row.term, message.id)}>Cancel</button>
                        </div>)}
                    </>}
                  </div>
                );
              })}
            </section>
          );
        })}
        {!groups.length && <div className="thread-none">
          {query ? "No matching threads." : filter === "Inbox" ? "You’re all caught up." :
            filter === "Scheduled" ? "No scheduled messages." : filter === "Running" ? "No running threads." : "No open threads."}
          {query && <button onClick={() => open("history")}>Search history</button>}
        </div>}
      </div>
      <div className="thread-bottom">
        <button aria-pressed={props.power} onClick={props.onPower}><ThreadIcon name="power" />{props.power ? "Power watch on" : "Power watch"}</button>
        {rows.some(canFollowUp) && <button className="thread-btn thread-multi" title="Schedule a follow-up for selected threads"
          onClick={() => setFollowUp(true)}><ThreadIcon name="send" />Follow up</button>}
        <button className="thread-btn" title="Command palette (Ctrl+Shift+P)" aria-label="Command palette" onClick={props.onCommands}>
          <ThreadIcon name="commands" />
        </button>
      </div>
      {followUp && <ThreadFollowUp projectName={appearance.name} threads={rows} active={props.active}
        schedule={props.schedule} onClose={() => setFollowUp(false)} />}
    </aside>
  );
}
