import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { agentGraph, type AgentGraph } from "../../../lib/agents/subagentMap";
import type { SubagentInteraction } from "../../../lib/agents/subagentInteractions";
import { subagentFleetStatusLabel, subagentStatusLabel, type SubagentSummary } from "../../../lib/agents/subagents";
import type { AgentSessionState } from "../../../lib/agents/types";
import { ThreadIcon } from "../../ThreadIcon";
import { AgentNetwork, agentTone } from "./AgentNetwork";
import { SubagentFocus } from "./SubagentFocus";
import "./SubagentMap.css";

export interface MapThread {
  session: AgentSessionState;
  title?: string;
  project?: string;
  color?: string;
  running?: number;
}

interface MapProps {
  threads: MapThread[];
  initialTerm?: string;
  initialCall?: string;
  projectName?: (path: string) => string;
  inspect?: (termId: string, worker: SubagentSummary) => void;
  offline?: boolean;
  onClose: () => void;
}

const time = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" });
const kind = { assignment: "Task", result: "Result", message: "Message" };
const folderName = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

function Entry({ event, graph, lead, choose }: {
  event: SubagentInteraction;
  graph: AgentGraph;
  lead: string;
  choose: (id: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const long = event.text.length > 320 || event.text.split("\n", 8).length > 7;
  function participant(id: string) {
    const worker = graph.byId.get(id);
    const title = worker?.label ?? lead;
    return <button onClick={() => choose(id)} title={title}
      style={{ color: agentTone(worker ? graph.fleet.indexOf(worker) : -1) }}>{title}</button>;
  }
  return <article className="map-entry">
    <div>{participant(event.from)}<span aria-hidden="true">→</span>{participant(event.to)}
      <small>{kind[event.kind]}</small>
      {event.at > 0 && <time title={new Date(event.at).toLocaleString()}>{time.format(event.at)}</time>}
    </div>
    {event.text ? <p className={long && !expanded ? "is-short" : ""}>{event.text}</p> :
      <p><em>Message content unavailable</em></p>}
    {long && <button aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? "Show less" : "Show more"}</button>}
  </article>;
}

function NetworkView({ thread, initialCall, inspect, projectName = folderName, offline }: Pick<MapProps,
  "initialCall" | "inspect" | "projectName" | "offline"> & { thread: MapThread }) {
  const { session } = thread;
  const graph = useMemo(() => agentGraph(session.items), [session.items]);
  const [selectedId, setSelected] = useState(initialCall ?? "root");
  const detail = useRef<HTMLElement>(null);
  const inspected = useRef<string>();
  const [pairId, setPair] = useState<string>();
  const [transcript, setTranscript] = useState(false);
  const [count, setCount] = useState(40);
  const worker = graph.byId.get(selectedId);
  const selected = worker?.callId ?? "root";
  const pair = pairId ? graph.links.get(pairId) : undefined;
  const path = worker?.item.subagent?.cwd || thread.project || session.cwd;
  const feed = pair?.exchanges ?? (worker ? graph.exchanges.filter(event =>
    event.from === selected || event.to === selected) : graph.exchanges);
  const name = (id: string) => graph.byId.get(id)?.label ?? session.label;
  const title = pair ? name(pair.from) + " ↔ " + name(pair.to) : worker?.label ?? "All exchanges";
  function choose(id: string) {
    setSelected(id);
    setPair(undefined);
    setTranscript(false);
    setCount(40);
    detail.current?.scrollTo(0, 0);
  }
  useLayoutEffect(() => {
    if (worker && inspected.current !== worker.callId) inspect?.(session.termId, worker);
    inspected.current = worker?.callId;
  }, [session.termId, worker, inspect]);
  function connect(id: string) {
    detail.current?.scrollTo(0, 0);
    setPair(id);
    setTranscript(false);
    setCount(40);
  }
  return <div className="map-body">
    <section className="map-graph" aria-label="Agent relationships">
      <div className="map-summary">
        <div title={thread.project || session.cwd}><ThreadIcon name="folder" />
          <strong>{projectName(thread.project || session.cwd) || "Workspace"}</strong></div>
        <span>{offline ? "Last known activity" : subagentFleetStatusLabel(graph.fleet)}</span>
      </div>
      <AgentNetwork graph={graph} session={session} selected={selected} pair={pair} choose={choose} connect={connect} />
    </section>
    <section ref={detail} className="map-detail" aria-label="Agent conversations">
      <div className="map-detail-title">
        <div>
          {(pair || worker) && <button aria-label="All exchanges" onClick={() => choose("root")}><ThreadIcon name="back" /></button>}
          <strong title={title}>{title}</strong>
          <label className="map-picker" title="Select an agent">
            <ThreadIcon name="chevron" />
            <select aria-label="Select an agent" value={selected} onChange={e => choose(e.target.value)}>
              <option value="root">All exchanges</option>
              {graph.fleet.map((child, i) => <option value={child.callId} key={child.callId}>
                {i + 1}. {child.label} ({subagentStatusLabel(child.status)})</option>)}
            </select>
          </label>
        </div>
        {worker && !pair && <>
          <p>{[subagentStatusLabel(worker.status), worker.role, worker.model].filter(Boolean).join(" · ")}</p>
          <p title={path}><ThreadIcon name="folder" />{projectName(path) || "Workspace"}{worker.item.subagent?.cwd ? "" : " (thread)"}</p>
          <p className="map-activity">{worker.activity}</p>
          <nav aria-label="Agent details">
            <button aria-pressed={!transcript} onClick={() => setTranscript(false)}>Exchanges ({feed.length})</button>
            <button aria-pressed={transcript} onClick={() => setTranscript(true)}>Transcript</button>
          </nav>
        </>}
      </div>
      <div className="map-messages" key={JSON.stringify([selected, pairId, transcript])}>
        {worker && !pair && transcript ?
          <SubagentFocus agent={session.agent} parentLabel={session.label} parentWorking={false}
            subagent={worker} now={Date.now()} onBack={() => setTranscript(false)} showBack={false} compact /> :
          <>
            {feed.length === 0 && <p className="map-empty">No exchanges reported by {session.label}.</p>}
            {feed.slice(-count).reverse().map(event =>
              <Entry key={event.id} event={event} graph={graph} lead={session.label} choose={choose} />)}
            {feed.length > count && <button className="map-earlier" onClick={() => setCount(count + 40)}>Show earlier exchanges</button>}
          </>}
      </div>
    </section>
  </div>;
}

export function SubagentMap({ threads, initialTerm, initialCall, projectName = folderName, inspect, offline, onClose }: MapProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [term, setTerm] = useState(() => threads.find(t => t.session.termId === initialTerm)?.session.termId
    ?? threads.find(t => t.running)?.session.termId ?? threads[0]?.session.termId);
  const current = threads.find(t => t.session.termId === term);
  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return createPortal(<dialog className="subagent-map" ref={dialog} aria-label="Agent map"
    style={{ "--map-project": current?.color ?? "var(--accent)", "--agent-accent": current?.session.accent } as CSSProperties}
    data-offline={!!offline} onCancel={onClose} onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <header>
      <ThreadIcon name="network" /><h2>Agent map</h2>
      {threads.length > 0 && <label className="map-source">
        <span>{current ? current.title || current.session.label : "Choose a thread"}</span>
        {(threads.length > 1 || !current) && <>
          <ThreadIcon name="chevron" />
          <select aria-label="Project and thread" value={current ? term : ""} onChange={e => setTerm(e.target.value)}>
            {!current && <option value="" disabled>Choose a thread</option>}
            {threads.map(({ session, project, title, running }) =>
              <option key={session.termId} value={session.termId}>
                {projectName(project || session.cwd)} / {title || session.label}{running ? " · " + running + " active" : ""}
              </option>)}
          </select>
        </>}
      </label>}
      <button aria-label="Close agent map" onClick={onClose}><ThreadIcon name="close" /></button>
    </header>
    {current ? <NetworkView key={current.session.termId + ":" + current.session.sessionId}
      initialCall={current.session.termId === initialTerm ? initialCall : undefined} thread={current}
      projectName={projectName} inspect={inspect} offline={offline} /> :
      <p className="map-empty">No subagents available for this thread.</p>}
  </dialog>, document.body);
}
