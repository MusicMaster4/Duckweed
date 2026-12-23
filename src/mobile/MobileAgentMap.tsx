import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { AgentDesk, agentTone } from "../components/agent/subagents/AgentDesk";
import { stepsTaken } from "../components/agent/subagents/AgentNetwork";
import { SubagentFocus } from "../components/agent/subagents/SubagentFocus";
import { MapEntry } from "../components/agent/subagents/SubagentMap";
import { ThreadIcon } from "../components/ThreadIcon";
import { formatWorkDuration, workStatusLabel } from "../lib/agentWorkDuration";
import { agentGraph, agentRows, type AgentGraph, type AgentRow } from "../lib/agents/subagentMap";
import type { SubagentInteraction } from "../lib/agents/subagentInteractions";
import { subagentResultLine, subagentStatusCounts, subagentStatusLabel, type SubagentSummary } from "../lib/agents/subagents";
import type { AgentSessionState } from "../lib/agents/types";
import "../components/agent/subagents/SubagentMap.css";
import "./agentMap.css";

type Status = SubagentSummary["status"];
const STATUSES: Status[] = ["running", "pending", "error", "done", "unknown"];
const PAGE = 40;

/** Counts while the agent works, then keeps the time it took. */
function Elapsed({ worker, live }: { worker: SubagentSummary; live: boolean }) {
  const [now, setNow] = useState(Date.now);
  const active = worker.status === "running" || worker.status === "pending";
  useEffect(() => {
    if (!active || !live) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active, live]);
  const end = active ? (live ? now : undefined) : worker.item.completedAt;
  return end && end > worker.startedAt ? <span>{formatWorkDuration(end - worker.startedAt)}</span> : null;
}

function Desk({ graph, session, id, pile }: { graph: AgentGraph; session: AgentSessionState; id: string; pile: number }) {
  const worker = graph.byId.get(id);
  const index = worker ? graph.fleet.indexOf(worker) : -1;
  return <svg className="amap-desk" viewBox="-92 -100 184 156" aria-hidden="true" style={{ color: agentTone(index) }}>
    <AgentDesk index={index} worker={worker} session={session} pile={pile}
      status={worker?.status ?? (session.status === "working" ? "running" : session.status)} />
  </svg>;
}

function Status({ worker, session, live }: { worker?: SubagentSummary; session: AgentSessionState; live: boolean }) {
  return <span className="amap-status" data-state={worker?.status ?? "lead"}>
    <b>{worker ? subagentStatusLabel(worker.status) : live ? "Lead · " + workStatusLabel(session, Date.now()) : "Lead"}</b>
    {worker && <Elapsed worker={worker} live={live} />}
  </span>;
}

function Feed({ events, graph, lead, choose }: {
  events: SubagentInteraction[]; graph: AgentGraph; lead: string; choose: (id: string) => void;
}) {
  const [count, setCount] = useState(PAGE);
  if (!events.length) return <p className="amap-empty">No messages reported by {lead}.</p>;
  return <>
    {events.slice(-count).reverse().map(event =>
      <MapEntry key={event.id} event={event} graph={graph} lead={lead} choose={choose} />)}
    {events.length > count && <button className="amap-more" onClick={() => setCount(count + PAGE)}>Show earlier messages</button>}
  </>;
}

function Detail({ graph, session, id, pile, live, choose }: {
  graph: AgentGraph; session: AgentSessionState; id: string; pile: number; live: boolean; choose: (id: string) => void;
}) {
  const worker = graph.byId.get(id);
  const [tab, setTab] = useState<"transcript" | "messages">(worker?.items.length ? "transcript" : "messages");
  const events = graph.exchanges.filter(event => event.from === id || event.to === id);
  const boss = graph.parents.get(id);
  const team = [...graph.parents].filter(([, parent]) => parent === id).map(([child]) => child);
  const person = (other: string) => {
    const agent = graph.byId.get(other);
    return <button key={other} onClick={() => choose(other)}
      style={{ "--tone": agentTone(agent ? graph.fleet.indexOf(agent) : -1) } as CSSProperties}>
      {agent?.label ?? session.label}</button>;
  };
  return <>
    <section className="amap-card">
      <Desk graph={graph} session={session} id={id} pile={pile} />
      <div>
        <Status worker={worker} session={session} live={live} />
        {worker && <p>{subagentResultLine(worker)}</p>}
        {worker && (worker.role || worker.model) &&
          <small>{[worker.role, worker.model].filter(Boolean).join(" · ")}</small>}
      </div>
    </section>
    {boss && <div className="amap-people"><span>From</span>{person(boss)}</div>}
    {team.length > 0 && <div className="amap-people"><span>Delegated to</span>{team.map(person)}</div>}
    {worker && <nav className="amap-tabs is-sticky" aria-label="Agent details">
      <button aria-pressed={tab === "transcript"} onClick={() => setTab("transcript")}>Transcript</button>
      <button aria-pressed={tab === "messages"} onClick={() => setTab("messages")}>Messages ({events.length})</button>
    </nav>}
    {worker && tab === "transcript" ?
      <SubagentFocus agent={session.agent} parentLabel={session.label} parentWorking={false}
        subagent={worker} now={Date.now()} onBack={() => {}} showBack={false} compact /> :
      <Feed events={events} graph={graph} lead={session.label} choose={choose} />}
  </>;
}

/**
 * The desktop staircase needs width a phone does not have. This keeps its desks
 * and colors, but stacks the delegation tree so it only ever scrolls down.
 */
export function MobileAgentMap({ session, offline, onClose }: {
  session: AgentSessionState; offline: boolean; onClose: () => void;
}) {
  const graph = useMemo(() => agentGraph(session.items), [session.items]);
  const rows = useMemo(() => agentRows(graph.parents), [graph]);
  const [trail, setTrail] = useState<string[]>([]);
  const [tab, setTab] = useState<"agents" | "messages">("agents");
  const [filter, setFilter] = useState<Status>();
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const listTop = useRef(0);

  const current = trail.at(-1);
  // A resumed or trimmed history can drop the agent that is open.
  const selected = current === "root" || (current && graph.byId.has(current)) ? current : undefined;
  const choose = useCallback((id: string) => {
    if (!trail.length) listTop.current = body.current?.scrollTop ?? 0;
    setTrail(trail.at(-1) === id ? trail : [...trail, id]);
  }, [trail]);
  const back = useCallback(() => {
    if (selected) setTrail(trail.slice(0, -1));
    else onClose();
  }, [selected, trail, onClose]);

  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    // Without this the first button opens with a focus ring.
    title.current?.focus({ preventScroll: true });
    return () => el.close();
  }, []);
  useEffect(() => {
    window.duckweedMapBack = back;
    return () => { window.duckweedMapBack = () => {}; };
  }, [back]);
  useLayoutEffect(() => {
    body.current?.scrollTo(0, selected ? 0 : listTop.current);
  }, [selected]);

  const live = !offline;
  const counts = subagentStatusCounts(graph.fleet);
  const present = STATUSES.filter(status => counts[status]);
  // The last agent of a status can finish while its filter is on.
  const only = filter && counts[filter] ? filter : undefined;
  const shown: AgentRow[] = only
    ? rows.filter(row => graph.byId.get(row.id)?.status === only).map(row => ({ ...row, depth: 0, through: [] }))
    : rows;
  const unit = Math.min(26, 104 / Math.max(1, ...shown.map(row => row.depth)));
  const tone = (id: string) => {
    const worker = graph.byId.get(id);
    return agentTone(worker ? graph.fleet.indexOf(worker) : -1);
  };
  const name = (id: string) => graph.byId.get(id)?.label ?? session.label;
  const taken = new Map(rows.map(({ id }) => [id, stepsTaken(graph.byId.get(id)?.items ?? session.items)]));
  const most = Math.max(1, ...taken.values());
  const pile = (id: string) => (taken.get(id) ?? 0) / most;
  const bosses = new Set(graph.parents.values());
  const latest = graph.exchanges.at(-1);
  const line = (depth: number) => (depth + .5) * unit;

  return <dialog ref={dialog} className="amap" aria-label="Agent map" data-offline={offline}
    style={{ "--map-project": "var(--accent)", "--agent-accent": session.accent } as CSSProperties}
    onCancel={event => { event.preventDefault(); back(); }}>
    <header>
      {selected ? <button aria-label="Back to all agents" onClick={back}><ThreadIcon name="back" /></button>
        : <ThreadIcon name="network" />}
      <h2 ref={title} tabIndex={-1} style={selected ? { color: tone(selected) } : undefined}>{selected ? name(selected) : "Agent map"}</h2>
      <button aria-label="Close agent map" onClick={onClose}><ThreadIcon name="close" /></button>
    </header>
    {!selected && <nav className="amap-tabs" aria-label="Agent map views">
      <button aria-pressed={tab === "agents"} onClick={() => setTab("agents")}>Agents ({graph.fleet.length})</button>
      <button aria-pressed={tab === "messages"} onClick={() => setTab("messages")}>Messages ({graph.exchanges.length})</button>
    </nav>}
    <div ref={body} className="amap-body">
      {offline && <p className="amap-offline" role="status">Desktop offline. Showing the last known activity.</p>}
      {selected ? <Detail key={selected} graph={graph} session={session} id={selected} pile={pile(selected)}
          live={live} choose={choose} /> :
        tab === "messages" ? <Feed events={graph.exchanges} graph={graph} lead={session.label} choose={choose} /> : <>
          {graph.fleet.length > 1 && <div className="amap-filters" role="group" aria-label="Filter agents by status">
            <button aria-pressed={!only} onClick={() => setFilter(undefined)}>All</button>
            {present.map(status => <button key={status} data-state={status} aria-pressed={only === status}
              onClick={() => setFilter(only === status ? undefined : status)}>
              {subagentStatusLabel(status)} {counts[status]}</button>)}
          </div>}
          <ul className="amap-tree">
            {shown.map(({ id, depth, last, through }) => {
              const worker = graph.byId.get(id);
              const boss = graph.parents.get(id);
              return <li key={id}>
                {!only && <span className="amap-lines" aria-hidden="true">
                  {through.map(above => <i key={above.id} style={{ left: line(above.depth), color: tone(above.id) }} />)}
                  {boss && !last && <i style={{ left: line(depth - 1), color: tone(boss) }} />}
                  {boss && <i className="is-turn" data-state={worker?.status}
                    style={{ left: line(depth - 1), width: unit / 2 + 3, color: tone(boss) }} />}
                  {bosses.has(id) && <i className="is-start" style={{ left: line(depth), color: tone(id) }} />}
                </span>}
                <button style={{ paddingLeft: depth * unit }} onClick={() => choose(id)}>
                  <Desk graph={graph} session={session} id={id} pile={pile(id)} />
                  <span className="amap-copy">
                    <strong style={{ color: tone(id) }}>{name(id)}</strong>
                    <Status worker={worker} session={session} live={live} />
                    {worker && <span className="amap-activity">{subagentResultLine(worker)}</span>}
                    {only && boss && boss !== "root" && <small>From {name(boss)}</small>}
                  </span>
                </button>
              </li>;
            })}
          </ul>
        </>}
    </div>
    {!selected && tab === "agents" && latest && <button className="amap-latest" onClick={() => setTab("messages")}>
      <span><b style={{ color: tone(latest.from) }}>{name(latest.from)}</b><i aria-hidden="true">→</i>
        <b style={{ color: tone(latest.to) }}>{name(latest.to)}</b></span>
      <span>{latest.text.replace(/\s+/g, " ").trim().slice(0, 240) || "Message content unavailable"}</span>
    </button>}
  </dialog>;
}
