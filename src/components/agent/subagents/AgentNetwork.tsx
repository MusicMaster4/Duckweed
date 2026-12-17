import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { agentLayout, linkPath, TRUNK_DROP, type AgentGraph, type AgentLink } from "../../../lib/agents/subagentMap";
import { subagentStatusLabel } from "../../../lib/agents/subagents";
import type { AgentSessionState } from "../../../lib/agents/types";
import { AgentProviderIcon } from "../AgentProviderIcon";
import { ThreadIcon } from "../../ThreadIcon";

const tones = ["#93d4be", "#ccafff", "#f5be84", "#91c9f8", "#f39da9", "#c2d880"];

export function agentTone(index: number) {
  return index < 0 ? "var(--map-project)" : tones[index % tones.length];
}

// Paired leaves form a distinct rosette for each worker.
function Rosette({ index }: { index: number }) {
  const petals = 3 + index % 5;
  return <svg viewBox="-16 -16 32 32" aria-hidden="true" className="map-rosette">
    {Array.from({ length: petals }, (_, i) =>
      <path key={i} transform={"rotate(" + (360 * i / petals + index * 17) + ")"}
        d="M0-1C-5-5-5-11 0-15C5-11 5-5 0-1Z" opacity={1 - i * 0.52 / petals} />)}
  </svg>;
}

function Connection({ link, path, highlighted, selected, label, onClick, mountedAt }: {
  mountedAt: number;
  link: AgentLink;
  path: string;
  label: string;
  highlighted: boolean;
  selected: boolean;
  onClick: () => void;
}) {
  const count = link.exchanges.length;
  const last = link.exchanges.at(-1);
  const previous = useRef(last?.id);
  const [pulse, setPulse] = useState<string | undefined>(() =>
    last && last.at > mountedAt ? last.id : undefined);
  useLayoutEffect(() => {
    if (last && previous.current !== last.id && last.at >= Date.now() - 5000) setPulse(last.id);
    previous.current = last?.id;
  }, [last?.id, last?.at]);
  const width = 1.3 + Math.min(6, Math.log2(1 + count) * 0.88);
  return <g className="map-link" data-peer={!link.delegation} data-highlight={highlighted}
    tabIndex={0} role="button" aria-pressed={selected} aria-label={label}
    onClick={onClick} onKeyDown={event => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        onClick();
      }
    }}>
    <title>{label}</title>
    <path d={path} stroke="transparent" strokeWidth={18} />
    <path className="map-trace" d={path} style={{ strokeWidth: width }} />
    {pulse && last?.id === pulse && <path key={pulse} d={path} pathLength={100}
      className="map-pulse" strokeWidth={width + 1} onAnimationEnd={() => setPulse(undefined)}
      style={{ animationDirection: last.from === link.from ? "normal" : "reverse" }} />}
  </g>;
}

export function AgentNetwork({ graph, session, selected, pair, choose, connect }: {
  graph: AgentGraph;
  session: AgentSessionState;
  selected: string;
  pair?: AgentLink;
  choose: (id: string) => void;
  connect: (id: string) => void;
}) {
  const { points, width, height } = useMemo(() => agentLayout(graph.parents), [graph.parents]);
  const viewport = useRef<HTMLDivElement>(null);
  const [mountedAt] = useState(Date.now);
  const [space, setSpace] = useState({ width: 0, height: 0 });
  const [zoom, setZoom] = useState<number>();
  const scale = zoom ?? Math.max(0.65, Math.min(space.width / width, space.height / height, 1.15));
  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  // Map point and screen offset to keep fixed through the next zoom render.
  const anchor = useRef<{ x: number; y: number; left: number; top: number }>();
  const [panning, setPanning] = useState(false);
  function zoomTo(next: number, clientX?: number, clientY?: number) {
    const el = viewport.current!;
    const box = el.getBoundingClientRect();
    const bounds = (el.firstElementChild as HTMLElement).getBoundingClientRect();
    const left = clientX === undefined ? box.width / 2 : clientX - box.left;
    const top = clientY === undefined ? box.height / 2 : clientY - box.top;
    const current = scaleRef.current;
    anchor.current = {
      x: (box.left + left - bounds.left) / current, y: (box.top + top - bounds.top) / current, left, top,
    };
    setZoom(Math.round(Math.min(2, Math.max(0.45, next)) * 1000) / 1000);
  }
  const ids = ["root", ...graph.byId.keys()];
  const name = (id: string) => graph.byId.get(id)?.label ?? session.label;
  const active = pair ? [pair.from, pair.to] : [selected];
  useLayoutEffect(() => {
    const el = viewport.current!;
    const observer = new ResizeObserver(() => setSpace({ width: el.clientWidth, height: el.clientHeight }));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const el = viewport.current!;
    const wheel = (event: WheelEvent) => {
      if (!event.deltaY) return;
      event.preventDefault();
      const delta = event.deltaMode === 1 ? event.deltaY * 33 : event.deltaY;
      zoomTo(scaleRef.current * Math.exp(-Math.max(-120, Math.min(120, delta)) * 0.0022),
        event.clientX, event.clientY);
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, []);
  const center = points.get(selected);
  useLayoutEffect(() => {
    const el = viewport.current;
    if (!el || !center) return;
    el.scrollTo({ left: center.x * scale - el.clientWidth / 2, top: center.y * scale - el.clientHeight / 2 });
  }, [selected, zoom === undefined && scale, space.width, space.height, center?.x, center?.y]);
  useLayoutEffect(() => {
    const el = viewport.current;
    const at = anchor.current;
    if (!el || !at) return;
    anchor.current = undefined;
    const bounds = el.firstElementChild as HTMLElement;
    el.scrollTo({ left: bounds.offsetLeft + at.x * scale - at.left, top: bounds.offsetTop + at.y * scale - at.top });
  }, [scale]);

  // Hold the middle button anywhere, or the left button on empty space, to pan.
  function pan(event: ReactPointerEvent<HTMLDivElement>) {
    const el = event.currentTarget;
    const blank = event.button === 0 && !(event.target as Element).closest(".map-node, .map-link");
    if (event.button !== 1 && !blank) return;
    event.preventDefault();
    el.setPointerCapture(event.pointerId);
    const start = { x: event.clientX, y: event.clientY, left: el.scrollLeft, top: el.scrollTop };
    setPanning(true);
    const move = (e: PointerEvent) => el.scrollTo({ left: start.left - e.clientX + start.x, top: start.top - e.clientY + start.y });
    const end = () => {
      setPanning(false);
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", end);
      el.removeEventListener("pointercancel", end);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", end);
    el.addEventListener("pointercancel", end);
  }

  const links = [...graph.links.values()];
  return <div className="map-canvas">
    <div className="map-viewport" ref={viewport} data-panning={panning} onPointerDown={pan}
      onMouseDown={event => { if (event.button === 1) event.preventDefault(); }}>
      <div className="map-bounds" style={{ width: width * scale, height: height * scale }}>
        <div className="map-plane" style={{ width, height, transform: "scale(" + scale + ")",
          "--map-label": Math.min(16, Math.max(12, 11 / scale)) + "px" } as CSSProperties}>
          <svg className="map-lines" width={width} height={height} aria-label="Agent connections">
            {links.map(link => {
              const a = points.get(link.from);
              const b = points.get(link.to);
              if (!a || !b) return null;
              const n = link.exchanges.length;
              return <Connection key={link.id} link={link} mountedAt={mountedAt} path={linkPath(a, b, link.delegation, link.from === "root" ? TRUNK_DROP.lead : TRUNK_DROP.agent)}
                highlighted={pair ? pair === link : selected !== "root" && (selected === link.from || selected === link.to)}
                selected={pair === link} onClick={() => connect(link.id)}
                label={name(link.from) + " and " + name(link.to) + ", " +
                  (n === 1 ? "1 exchange" : n + " exchanges")} />;
            })}
          </svg>
          {ids.map((id, i) => {
            const worker = graph.byId.get(id);
            const pos = points.get(id)!;
            const status = worker?.status ?? (session.status === "working" ? "running" : session.status);
            const label = worker ? subagentStatusLabel(worker.status) : "Lead";
            const detail = worker ? label + " · " + worker.activity : label;
            const title = name(id);
            return <button key={id} type="button" className="map-node" data-state={status}
              aria-pressed={active.includes(id)} aria-label={title + ", " + label} title={title + "\n" + detail}
              style={{ left: pos.x, top: pos.y, "--node-color": agentTone(i - 1) } as CSSProperties}
              onClick={() => choose(id)}>
              <span className="map-avatar">
                {worker ? <Rosette index={i - 1} /> : <AgentProviderIcon agent={session.agent} program={session.program} />}
                {worker && status !== "running" && <i aria-hidden="true">{
                  status === "done" ? "✓" : status === "error" ? "!" : status === "pending" ? "…" : "?"
                }</i>}
              </span>
              <span className="map-name"><span>{title}</span></span>
            </button>;
          })}
        </div>
      </div>
    </div>
    <div className="map-controls">
      <div className="map-key">
        <span>Delegation</span>{links.some(link => !link.delegation) && <span>Direct messages</span>}
      </div>
      <div className="map-zoom">
        <button aria-label="Zoom out" disabled={scale <= 0.45} onClick={() => zoomTo(scale - .15)}>−</button>
        <button aria-label="Reset zoom" onClick={() => setZoom(undefined)}>{Math.round(scale * 100)}%</button>
        <button aria-label="Zoom in" disabled={scale >= 2} onClick={() => zoomTo(scale + .15)}><ThreadIcon name="plus" /></button>
      </div>
    </div>
  </div>;
}
