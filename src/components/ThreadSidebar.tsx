import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type MutableRefObject } from "react";
import { inboxRows, reviewRemaining } from "../lib/inbox";
import { useThreads, type ThreadSource } from "../hooks/useThreads";
import * as bus from "../lib/bus";
import { completionLabel, completionTooltip, matchesScheduleDestination, repeatLabel, type TimedSend } from "../lib/scheduledSend";
import { timeAgo } from "../lib/agents/history";
import { ProjectGlyph } from "./ProjectEditor";
import { tabColorHex } from "../lib/tabColors";
import { projectKey, recentFirst, type ProjectColors, inFilter, threadGroups, type Thread, type ThreadFilter } from "../lib/threads";
import { isSupportedAgent } from "../lib/agents/launch";
import { AgentProviderIcon } from "./agent/AgentProviderIcon";
import { ThreadFollowUp, canFollowUp } from "./ThreadFollowUp";
import { ProjectActions, type ProjectControls } from "./ProjectActions";
import { ThreadIcon } from "./ThreadIcon";
import { settleThread } from "../lib/settleThread";
import "./ThreadSidebar.css";

interface Props extends ThreadSource {
  inboxOrder: MutableRefObject<readonly string[] | null>;
  /** Show threads waiting on background work in the Inbox instead of Running. */
  backgroundWaitInInbox: boolean;
  /** How long a read thread stays in the Inbox after you leave it. */
  reviewMs: number;
  projects: ProjectControls;
  active: string | null;
  highlighted: string | null;
  colors: ProjectColors;
  /** Mark a finished thread as read and take it out of the Inbox. */
  onSettle: (term: string) => void;
  /** Put a read thread back in the Inbox as unread, to come back to later. */
  onMarkUnread: (term: string) => void;
  onPin: (tabId: string) => void;
  onClose: (tabId: string) => void;
  onNew: () => void;
  onNewInProject: (path: string) => void;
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
  if (row.interrupted && row.status !== "working" && row.status !== "error") return "Interrupted";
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
  return (
    <span className="thread-inbox-timer" role="img" aria-label={label} title={label}
      style={{ "--remaining": `${remaining * 100}%` } as CSSProperties}>
      <svg width="13" height="13" viewBox="0 0 12 12" aria-hidden="true">
        <circle className="thread-inbox-track" cx="6" cy="6" r="6" fill="currentColor" stroke="none" />
        <circle cx="6" cy="6" r="3" strokeWidth="6" strokeLinecap="butt" transform="rotate(-90 6 6)"
          pathLength="1" strokeDasharray={`${remaining} 1`} />
      </svg>
    </span>
  );
}

function reveal(termId: string) {
  bus.emit("term:reveal", { termId });
}

// Split panes of one tab move together, as recent as their newest pane.
function recentRows(rows: Thread[], pinnedProjects: Iterable<string>) {
  const tabs = new Map<string, number>();
  for (const row of rows) tabs.set(row.tab.id, Math.max(tabs.get(row.tab.id) ?? 0, row.activeAt ?? 0));
  return recentFirst(rows, row => row.tab.pinned ? ":pinned" : projectKey(row.project),
    row => tabs.get(row.tab.id) ?? 0, pinnedProjects);
}

const filters: ThreadFilter[] = ["All", "Drafts", "Running", "Inbox", "Scheduled"];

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
    // A settled row already closed its own gap, so its neighbors are where
    // they belong even though the positions saved before the settle disagree.
    for (const el of before.keys()) if (!el.isConnected && "settling" in el.dataset) return;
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
  const inbox = inboxRows(previous.current, rows.filter(row => inFilter(row, "Inbox", props.backgroundWaitInInbox)));
  const runningRows = rows.filter(row => inFilter(row, "Running", props.backgroundWaitInInbox));
  const drafts = rows.filter(row => inFilter(row, "Drafts")).length;
  const counts: Partial<Record<ThreadFilter, number>> = { Drafts: drafts, Running: runningRows.length, Inbox: inbox.length };
  // A count turns amber while one of its threads shows the background-work triangle.
  const backgroundWaiting: Partial<Record<ThreadFilter, boolean>> = {
    Running: runningRows.some(row => row.backgroundWait),
    Inbox: inbox.some(row => row.backgroundWait),
  };
  // The Inbox keeps arrival order. Every other view lists the most recent
  // project first and the most recent thread first inside it.
  const groups = threadGroups(filter === "Inbox" ? inbox : recentRows(rows, props.projects.pinned), query, filter,
    appearance.name, props.backgroundWaitInInbox);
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
  const openHistory = () => bus.emit("thread:open", { mode: "history", path });

  return (
    <aside className="thread-sidebar" aria-label="Threads" data-tour="sidebar">
      <div className="thread-actions">
        <button className="thread-new" data-tour="new-thread" onClick={props.onNew} title={props.active ? "Choose a project (Ctrl+Shift+N)" : "New thread in the last project (Ctrl+Shift+D)"}>
          <ThreadIcon name="new" />New thread
        </button>
        {props.active !== null && <button className="thread-btn" data-tour="open-project" aria-label="Open project" title="Open project" onClick={props.onBrowse}>
          <ThreadIcon name="addFolder" />
        </button>}
        <button className="thread-btn" aria-label="Quick terminal" title="Quick terminal" onClick={props.onQuickTerminal}>
          <ThreadIcon name="terminal" />
        </button>
        <button className="thread-btn" aria-label="Resume a conversation" title="Resume a conversation" onClick={openHistory}>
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
      <div className="thread-filters" data-tour="thread-filters">
        {filters.map(name => (
          <button key={name} data-thread-filter={name} aria-pressed={filter === name} onClick={() => chooseFilter(name)}>
            {name}{!!counts[name] && <i data-background-wait={backgroundWaiting[name] || undefined}>{counts[name]}</i>}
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
                  title="New thread in this project" onClick={() => props.onNewInProject(project)}><ThreadIcon name="plus" /></button>}
              </div>
              {expanded && group.map(row => {
                const active = row.term === props.active;
                const until = props.reviews?.get(row.term);
                const timer = filter === "Inbox" && until !== undefined && !row.unread && row.status === "idle" && !row.backgroundWait && !row.interrupted;
                const status = timer || (row.backgroundWait && !row.interrupted) ? "" : stateText(row);
                const label = row.backgroundWait && !row.interrupted ? "Waiting for background work (suspension paused)" : status;
                const description = row.unread ? `${label || "Completed"}, unread` : label;
                const scheduled = inFilter(row, "Scheduled");
                const conversation = row.agent
                  ? { agent: row.agent, sessionId: row.sessionId, draftThreadId: row.draftThreadId }
                  : null;
                const provider = row.agent ?? (isSupportedAgent(row.label) ? row.label : null);
                const rowColor = pinned ? tabColorHex(props.colors[projectKey(row.project)]) : undefined;
                // Waiting and failed threads stay in the Inbox until they are answered.
                const reviewable = inFilter(row, "Inbox", props.backgroundWaitInInbox) && row.status !== "waiting" && row.status !== "error";
                const settle = reviewable && !row.backgroundWait;
                return (
                  <div className="thread-entry" key={row.term} style={projectTint(rowColor ?? undefined)}
                    data-highlight={props.highlighted === row.term} data-state={row.status} data-unread={row.unread}
                    data-sleeping={row.sleeping || undefined}
                    data-interrupted={status === "Interrupted" || undefined}
                    data-settle={settle || undefined}>
                    <button className="thread-row" data-thread-term={row.term} ref={active ? selected : undefined}
                      aria-current={active ? "page" : undefined}
                      aria-label={[pinned && row.project && appearance.name(row.project), row.title, description, row.sleeping && "Suspended", scheduled && "Scheduled"].filter(Boolean).join(", ")}
                      title={[row.title, row.label, row.project, description, row.sleeping && "Suspended to save memory (click to resume)"].filter(Boolean).join("\n")}
                      onClick={() => reveal(row.term)}
                      onKeyDown={e => {
                        if (e.key !== "F2") return;
                        reveal(row.term);
                        bus.emit("thread:rename", { termId: row.term });
                      }}>
                      {provider ? <AgentProviderIcon agent={provider} program={row.program} /> : <ThreadIcon name="terminal" />}
                      <span className="thread-row-title">
                        {pinned && row.tab.project && <small>{appearance.name(row.project)}</small>}
                        <span className="thread-title-text">{row.title}</span>
                      </span>
                      <span className="thread-row-state">
                        {scheduled && <ThreadIcon name="clock" />}{status}
                        {row.backgroundWait && <svg className="thread-background-wait" width="15" height="15"
                          viewBox="0 0 16 16" aria-hidden="true" fill="currentColor" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
                          <path d="M7 2.5a1.15 1.15 0 0 1 2 0l5.5 10a1.1 1.1 0 0 1-1 1.6h-11a1.1 1.1 0 0 1-1-1.6Z" />
                        </svg>}
                        {timer && <InboxTimer until={until} span={props.reviewMs} />}
                      </span>
                    </button>
                    <div className="thread-row-actions">
                      {settle && <button className="thread-btn" title="Settle: mark as read and remove from the Inbox"
                        aria-label={"Settle " + row.title} onClick={event => settleThread(event.currentTarget, filter === "Inbox", () => props.onSettle(row.term))}>
                        <ThreadIcon name="check" /></button>}
                      {filter === "Inbox"
                        ? reviewable && !row.unread && <button className="thread-btn" title="Mark as unread"
                          aria-label={"Mark " + row.title + " as unread"} onClick={() => props.onMarkUnread(row.term)}>
                          <ThreadIcon name="unread" />
                        </button>
                        : <button className="thread-btn" title={row.tab.pinned ? "Unpin thread" : "Pin thread"}
                          aria-label={row.tab.pinned ? "Unpin thread" : "Pin thread"} onClick={() => props.onPin(row.tab.id)}>
                          <ThreadIcon name="pin" />
                        </button>}
                      <button className="thread-btn" title="Close thread"
                        aria-label="Close thread" onClick={() => props.onClose(row.tab.id)}><ThreadIcon name="close" /></button>
                    </div>
                    {filter === "Scheduled" && <>
                      {row.after && <div className="thread-queue">
                        <span title={completionTooltip(row.after)}>
                          After {completionLabel(row.after)}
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
                            {message.repeat && ` · ${repeatLabel(message.repeat.remaining)}`}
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
            filter === "Scheduled" ? "No scheduled messages." : filter === "Drafts" ? "No unsent drafts." : filter === "Running" ? "No running threads." : "No open threads."}
          {query && <button onClick={openHistory}>Search history</button>}
        </div>}
      </div>
      <div className="thread-bottom">
        <button aria-pressed={props.power} onClick={props.onPower}><ThreadIcon name="power" />{props.power ? "Power watch on" : "Power watch"}</button>
        {rows.some(canFollowUp) && <button className="thread-btn thread-multi" title="Schedule a follow-up for selected threads"
          onClick={() => setFollowUp(true)}><ThreadIcon name="send" />Follow up</button>}
        <button className="thread-btn" data-tour="command-palette" title="Command palette (Ctrl+Shift+P)" aria-label="Command palette" onClick={props.onCommands}>
          <ThreadIcon name="commands" />
        </button>
      </div>
      {followUp && <ThreadFollowUp projectName={appearance.name} threads={rows} active={props.active}
        schedule={props.schedule} onClose={() => setFollowUp(false)} />}
    </aside>
  );
}
