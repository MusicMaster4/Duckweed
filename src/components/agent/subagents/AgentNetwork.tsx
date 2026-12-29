import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { agentLayout, flightPath, noteSpot, orderPath, pairId, type AgentGraph, type AgentLink, type Area, type Point } from "../../../lib/agents/subagentMap";
import { subagentStatusLabel } from "../../../lib/agents/subagents";
import type { AgentItem, AgentSessionState } from "../../../lib/agents/types";
import { ThreadIcon } from "../../ThreadIcon";
import { AgentDesk, agentTone, DESK_HEAD, DESK_HEAD_RADIUS } from "./AgentDesk";

/** Finished and running tool calls, which set the height of the paper stack. */
export const stepsTaken = (items: AgentItem[]) => items.reduce((sum, item) =>
  sum + (item.kind === "tool" && item.tool !== "task" ? 1 : 0), 0);

/** The selected agent, everyone above it and everyone it set to work. */
function chainOf(graph: AgentGraph, children: Map<string, string[]>, selected: string) {
  const chain = new Set<string>();
  for (let id: string | undefined = selected; id; id = graph.parents.get(id)) chain.add(id);
  const below = [selected];
  while (below.length) {
    const id = below.pop()!;
    chain.add(id);
    below.push(...children.get(id) ?? []);
  }
  return chain;
}

function pressable(action: () => void) {
  return {
    role: "button", tabIndex: 0, onClick: action,
    onKeyDown: (event: KeyboardEvent) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      action();
    },
  };
}

export function AgentNetwork({ graph, session, selected, pair, choose, connect }: {
  graph: AgentGraph;
  session: AgentSessionState;
  selected: string;
  pair?: AgentLink;
  choose: (id: string) => void;
  connect: (id: string) => void;
}) {
  const layout = useMemo(() => agentLayout(graph.parents), [graph.parents]);
  const viewport = useRef<HTMLDivElement>(null);
  const [space, setSpace] = useState({ width: 0, height: 0 });
  const [zoom, setZoom] = useState<number>();
  const fit = Math.max(0.65, Math.min(space.width / layout.width, space.height / layout.height, 1.15));
  const scale = zoom ?? fit;
  // The steps fill the whole window when the fleet is small.
  const width = Math.max(layout.width, space.width / fit);
  const height = Math.max(layout.height, space.height / fit);
  const step = height / layout.steps;
  const at = (id: string): Point => {
    const { x, y, depth } = layout.seats.get(id)!;
    return { x: x + (width - layout.width) / 2, y: y + depth * (height - layout.height) / layout.steps };
  };
  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  // Map point and screen offset to keep fixed through the next zoom render.
  const anchor = useRef<{ x: number; y: number; left: number; top: number }>();
  const [panning, setPanning] = useState(false);
  const [pointed, setPointed] = useState<string>();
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
  const tone = (id: string) => agentTone(ids.indexOf(id) - 1);
  const active = pair ? [pair.from, pair.to] : [selected];
  const chain = useMemo(() => pair || selected === "root" ? undefined : chainOf(graph, layout.children, selected),
    [graph, layout, pair, selected]);
  const faded = (id: string) => !!chain && !chain.has(id);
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
  const center = at(selected);
  useLayoutEffect(() => {
    const el = viewport.current;
    if (!el) return;
    el.scrollTo({ left: center.x * scale - el.clientWidth / 2, top: center.y * scale - el.clientHeight / 2 });
  }, [selected, zoom === undefined && scale, space.width, space.height, center.x, center.y]);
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
    const blank = event.button === 0 && !(event.target as Element).closest("[data-hit]");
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

  const taken = new Map(ids.map(id => [id, stepsTaken(graph.byId.get(id)?.items ?? session.items)]));
  const most = Math.max(1, ...taken.values());
  const head = (id: string) => ({ x: at(id).x + DESK_HEAD.x, y: at(id).y + DESK_HEAD.y });
  // Over two or more columns there is room for the name beside the desk,
  // which leaves the space below it to the arrows.
  const beside = (id: string) => id === "root" || (layout.children.get(id)?.length ?? 0) > 1;
  // A worker's name starts lower, under the messages that reach its head.
  const besideTop = (id: string) => id === "root" ? -97 : -84;
  const label = Math.min(16, Math.max(12, 11 / scale));

  const orders = [...graph.parents].flatMap(([id, boss]) => {
    const link = graph.links.get(pairId(boss, id));
    if (!link) return [];
    const from = at(boss);
    const to = head(id);
    const y = to.y - DESK_HEAD_RADIUS - 3;
    const end = { x: to.x, y: y - 9 };
    const d = orderPath({ x: from.x, y: from.y + (beside(boss) ? 54 : 56 + 2.4 * label) }, end, y - 22);
    // Arrows to one side overlap, so each only answers for its own stretch: from
    // where the delegate before it turned off. The nearest one keeps the trunk.
    const way = Math.sign(to.x - from.x);
    const team = layout.children.get(boss)!;
    const before = team[team.indexOf(id) - way];
    const turned = way && before ? head(before).x : undefined;
    return [{ id, boss, link, d,
      hit: turned !== undefined && (turned - from.x) * way >= 0 ? orderPath({ x: turned, y: y - 22 }, end, y - 22) : d,
      tip: "M" + (to.x - 9) + " " + (y - 12) + "h18l-9 12Z" }];
  });

  // Only the newest message flies, so talk never competes with delegation.
  // An open conversation, or those of the selected agent, are drawn as well.
  const last = graph.exchanges.at(-1);
  // Messages stay on the map, and below the desks and names of the step above.
  const fly = (from: string, to: string) => {
    const upper = layout.seats.get(from)!.depth < layout.seats.get(to)!.depth ? from : to;
    return flightPath(head(from), head(to), layout.seats.get(upper)!.depth ? at(upper).y - step + 92 : 12);
  };
  const flight = last && fly(last.from, last.to);
  const talks = [...graph.links.values()].filter(link => !link.delegation && (pair ? pair === link :
    selected !== "root" && (link.from === selected || link.to === selected)))
    // Long ones can run close together, so the shorter ones go on top to stay in reach.
    .sort((a, b) => Math.abs(at(b.from).x - at(b.to).x) - Math.abs(at(a.from).x - at(a.to).x));
  const note = last && flight && { w: 15.2 * label, h: 4 * label, text: last.text.replace(/\s+/g, " ").trim() };
  const spot = note?.text ? noteSpot(flight!.rest, note.w, note.h, { width, height }, ids.flatMap((id): Area[] => {
    const p = at(id);
    return [
      { x: p.x - 60, y: p.y - 97, w: 120, h: 130 },
      beside(id) ? { x: p.x + 48, y: p.y + besideTop(id), w: 122, h: 4 * label } : { x: p.x - 86, y: p.y + 52, w: 172, h: 3 * label },
      // Keep clear of the arrow that brings the work in.
      { x: p.x - 88, y: p.y - 131, w: 176, h: 20 },
    ];
  })) : undefined;

  return <div className="map-canvas">
    <div className="map-viewport" ref={viewport} data-panning={panning} onPointerDown={pan}
      onMouseDown={event => { if (event.button === 1) event.preventDefault(); }}>
      <div className="map-bounds" style={{ width: width * scale, height: height * scale }}>
        <div className="map-plane" style={{ width, height, transform: "scale(" + scale + ")",
          "--map-label": label + "px" } as CSSProperties}>
          <svg className="map-lines" width={width} height={height} aria-label="Who delegated to whom">
            {Array.from({ length: layout.steps }, (_, i) => <g key={i} className="map-step">
              <rect y={step * i} width={width} height={step} opacity={Math.min(1, 0.5 + i * 0.5)} />
              <path d={"M0 " + (step * (i + 1) - 1.5) + "H" + width} />
            </g>)}
            {ids.map((id, i) => {
              const p = at(id);
              const worker = graph.byId.get(id);
              return <g key={id} className="map-desk" data-hit data-active={active.includes(id)} data-faded={faded(id)}
                transform={"translate(" + p.x + " " + p.y + ")"} style={{ color: agentTone(i - 1) }} onClick={() => choose(id)}>
                <AgentDesk index={i - 1} worker={worker} session={session} pile={taken.get(id)! / most}
                  status={worker?.status ?? (session.status === "working" ? "running" : session.status)} /></g>;
            })}
            {orders.map(({ id, link, boss, d, hit, tip }) => <g key={id} className="map-order" data-hit data-state={graph.byId.get(id)!.status}
              data-faded={faded(id)} aria-pressed={pair === link} aria-label={name(boss) + " delegated to " + name(id)}
              style={{ color: tone(boss) }} {...pressable(() => connect(link.id))}
              onPointerEnter={() => setPointed(id)} onPointerLeave={() => setPointed(undefined)}
              onFocus={event => { if (event.currentTarget.matches(":focus-visible")) setPointed(id); }} onBlur={() => setPointed(undefined)}>
              <path className="map-hit" d={hit} /><path className="map-order-line" d={d} /><path className="map-order-tip" d={tip} />
            </g>)}
            {/* Arrows share their trunk, so the lit ones are drawn again above all others. */}
            {orders.filter(({ id, link }) => id === pointed || link === pair).map(({ id, d, tip }) =>
              <g key={id} className="map-order-lit" data-state={graph.byId.get(id)!.status} aria-hidden>
                <path className="map-order-line" d={d} /><path className="map-order-tip" d={tip} />
              </g>)}
          </svg>
          {ids.map((id, i) => {
            const worker = graph.byId.get(id);
            const p = at(id);
            const status = worker ? subagentStatusLabel(worker.status) : "Lead";
            const title = name(id);
            return <button key={id} type="button" className="map-name" data-hit data-beside={beside(id)} data-faded={faded(id)}
              data-state={worker?.status}
              aria-pressed={active.includes(id)} aria-label={title + ", " + status}
              title={title + "\n" + status + (worker ? " · " + worker.activity : "")}
              style={{ left: p.x + (beside(id) ? 48 : 0), top: p.y + (beside(id) ? besideTop(id) : 54),
                maxWidth: id === "root" ? 220 : beside(id) ? 122 : 168, "--tone": agentTone(i - 1) } as CSSProperties}
              onClick={() => choose(id)}><span>{title}</span></button>;
          })}
          <svg className="map-lines map-talk" width={width} height={height}>
            {talks.map(link => {
              const { d } = fly(link.from, link.to);
              const count = link.exchanges.length;
              return <g key={link.id} data-hit aria-pressed={pair === link} style={{ color: tone(link.exchanges.at(-1)!.from) }}
                aria-label={name(link.from) + " and " + name(link.to) + ", " + (count === 1 ? "1 exchange" : count + " exchanges")}
                {...pressable(() => connect(link.id))}><path className="map-hit" d={d} /><path className="map-flight" d={d} /></g>;
            })}
            {last && flight && <g key={last.id} style={{ color: tone(last.from) }}>
              <path className="map-flight" d={flight.d} />
              <g className="map-courier" style={{ offsetPath: "path('" + flight.d + "')" }}>
                <path d="M13 0-11-9-6 0-11 9Z" /><path d="M13 0H-6" /></g>
            </g>}
          </svg>
          {last && note && spot && <button key={last.id} type="button" className="map-note" data-hit
            aria-label={"Latest: " + name(last.from) + " to " + name(last.to)} title={last.text}
            style={{ left: spot.x, top: spot.y, width: note.w, "--tone": tone(last.from) } as CSSProperties}
            onClick={() => connect(pairId(last.from, last.to))}><span>{note.text}</span></button>}
        </div>
      </div>
    </div>
    <div className="map-controls">
      <p>Each arrow has the color of whoever delegated.</p>
      <div className="map-zoom">
        <button aria-label="Zoom out" disabled={scale <= 0.45} onClick={() => zoomTo(scale - .15)}>−</button>
        <button aria-label="Reset zoom" onClick={() => setZoom(undefined)}>{Math.round(scale * 100)}%</button>
        <button aria-label="Zoom in" disabled={scale >= 2} onClick={() => zoomTo(scale + .15)}><ThreadIcon name="plus" /></button>
      </div>
    </div>
  </div>;
}
