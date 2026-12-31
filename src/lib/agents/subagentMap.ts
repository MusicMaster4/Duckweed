import { subagentRosters, type SubagentSummary } from "./subagents";
import { subagentInteractions, type SubagentInteraction } from "./subagentInteractions";
import type { AgentItem } from "./types";

export type Point = { x: number; y: number };
export interface AgentLink {
  id: string;
  from: string;
  to: string;
  delegation: boolean;
  exchanges: SubagentInteraction[];
}

export function pairId(a: string, b: string) {
  return JSON.stringify(a < b ? [a, b] : [b, a]);
}

// A child can be both a row in the parent stream and a nested task. Prefer
// the top-level record, retaining the nesting if its parent was not reported.
export function agentTree(items: AgentItem[]) {
  const byId = new Map<string, SubagentSummary>();
  const parents = new Map<string, string>();
  const queue = [{ items, owner: "root" }];
  for (const part of queue) {
    for (const roster of subagentRosters(part.items)) {
      for (const worker of roster.subagents) {
        const id = worker.callId;
        if (id === "root") continue;
        if (!byId.has(id)) {
          byId.set(id, worker);
          if (worker.items.length) queue.push({ items: worker.items, owner: id });
        }
        if (!parents.has(id) || parents.get(id) === "root") {
          parents.set(id, worker.parentCallId ?? part.owner);
        }
      }
    }
  }
  // Incomplete history and cyclic provider references must still produce
  // a finite, reachable tree.
  const settled = new Set(["root"]);
  for (const id of byId.keys()) {
    const path = new Set<string>();
    let cursor = id;
    while (!settled.has(cursor)) {
      path.add(cursor);
      const next = parents.get(cursor)!;
      if (next !== "root" && (!byId.has(next) || path.has(next))) {
        parents.set(cursor, "root");
        break;
      }
      cursor = next;
    }
    for (const entry of path) settled.add(entry);
  }
  return { byId, parents };
}

export function agentGraph(items: AgentItem[]) {
  const { byId, parents } = agentTree(items);
  const fleet = Array.from(byId.values());
  const exchanges = subagentInteractions(items, fleet);
  const links = new Map<string, AgentLink>();
  function connect(from: string, to: string, delegation: boolean) {
    const id = pairId(from, to);
    if (!links.has(id)) links.set(id, { id, from, to, delegation, exchanges: [] });
    return links.get(id)!;
  }
  for (const [to, from] of parents) connect(from, to, true);
  for (const event of exchanges) connect(event.from, event.to, false).exchanges.push(event);
  return { byId, parents, fleet, exchanges, links };
}

export type AgentGraph = ReturnType<typeof agentGraph>;

// One desk with its name takes a column; a row also holds the arrow above it.
const COLUMN = 176;
const ROW = 236;
const MARGIN_X = 20;
/** From the top of a step to the floor under its desks. */
const MARGIN_TOP = 117;

export interface Seat extends Point { depth: number }

// Top-down staircase: the lead sits on the top step, every delegate one step
// below the agent that started it, so delegation always reads downward.
export function agentLayout(parents: Map<string, string>) {
  const seats = new Map<string, Seat>();
  const children = new Map<string, string[]>();
  for (const [id, parent] of parents) {
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent)!.push(id);
  }

  // Give each leaf its own column, then center ancestors over their children.
  // Iterative traversal also works on deeply nested restored transcripts.
  const pending = [{ id: "root", depth: 0 }];
  const branches: string[] = [];
  let columns = 0;
  let maxDepth = 0;
  while (pending.length) {
    const { id, depth } = pending.pop()!;
    maxDepth = Math.max(maxDepth, depth);
    const branch = children.get(id);
    seats.set(id, { x: MARGIN_X + (columns + 0.5) * COLUMN, y: MARGIN_TOP + depth * ROW, depth });
    if (!branch) columns++;
    else {
      branches.push(id);
      for (let i = branch.length - 1; i >= 0; i--) pending.push({ id: branch[i], depth: depth + 1 });
    }
  }
  for (const id of branches.reverse()) {
    const branch = children.get(id)!;
    seats.get(id)!.x = (seats.get(branch[0])!.x + seats.get(branch.at(-1)!)!.x) / 2;
  }
  return { seats, children, steps: maxDepth + 1, width: MARGIN_X * 2 + columns * COLUMN, height: (maxDepth + 1) * ROW };
}

export interface AgentRow {
  id: string;
  depth: number;
  /** The last delegate of its parent, where the parent's line ends. */
  last: boolean;
  /** Ancestors above the parent whose line still runs past this row. */
  through: { id: string; depth: number }[];
}

/** The same delegation tree as one column of rows, for screens too narrow for the staircase. */
export function agentRows(parents: Map<string, string>): AgentRow[] {
  const children = new Map<string, string[]>();
  for (const [id, parent] of parents) {
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent)!.push(id);
  }
  const rows: AgentRow[] = [];
  const pending: AgentRow[] = [{ id: "root", depth: 0, last: true, through: [] }];
  while (pending.length) {
    const row = pending.pop()!;
    rows.push(row);
    const branch = children.get(row.id) ?? [];
    const above = rows.length > 1 && !row.last
      ? [...row.through, { id: parents.get(row.id)!, depth: row.depth - 1 }] : row.through;
    for (let i = branch.length - 1; i >= 0; i--) {
      pending.push({ id: branch[i], depth: row.depth + 1, last: i === branch.length - 1, through: above });
    }
  }
  return rows;
}

const round = (value: number) => Math.round(value * 10) / 10;

/** Right-angled line that leaves a delegator, turns once and drops onto a delegate. */
export function orderPath(from: Point, to: Point, turn: number) {
  const way = Math.sign(to.x - from.x);
  const r = Math.max(0, Math.min(14, Math.abs(to.x - from.x) / 2, turn - from.y, to.y - turn));
  return "M" + round(from.x) + "," + round(from.y) + " V" + round(turn - r) +
    " Q" + round(from.x) + "," + round(turn) + " " + round(from.x + way * r) + "," + round(turn) +
    " H" + round(to.x - way * r) +
    " Q" + round(to.x) + "," + round(turn) + " " + round(to.x) + "," + round(turn + r) + " V" + round(to.y);
}

/** How far along its flight a message comes to rest. Matches the CSS animation. */
const FLIGHT_REST = 0.58;

/**
 * Upward bow between two heads, stopping `gap` short of both. A bow rises with
 * its length, so one that would pass `ceiling` is flattened to stay under it.
 */
export function flightPath(a: Point, b: Point, ceiling = -Infinity, gap = 28) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const length = Math.hypot(dx, dy) || 1;
  const bend = (dx > 0 ? -1 : 1) * (30 + Math.abs(dx) * 0.14);
  const c = { x: (a.x + b.x) / 2 - dy / length * bend, y: (a.y + b.y) / 2 + dx / length * bend };
  const top = Math.min(a.y, b.y);
  const peak = c.y < top ? a.y - (a.y - c.y) ** 2 / (a.y - 2 * c.y + b.y) : top;
  if (peak < ceiling) return lowBow(a, b, Math.min(ceiling, top - gap), gap);
  // Points of the quadratic a, c, b and of any stretch of it (its blossom).
  const mix = (s: number, t: number) => ({
    x: (1 - s) * (1 - t) * a.x + (s + t - 2 * s * t) * c.x + s * t * b.x,
    y: (1 - s) * (1 - t) * a.y + (s + t - 2 * s * t) * c.y + s * t * b.y,
  });
  const cut = Math.min(0.4, gap / (length + Math.abs(bend) / 2));
  const [p, m, q] = [mix(cut, cut), mix(cut, 1 - cut), mix(1 - cut, 1 - cut)];
  const stop = cut + (1 - 2 * cut) * FLIGHT_REST;
  return {
    d: "M" + round(p.x) + "," + round(p.y) + " Q" + round(m.x) + "," + round(m.y) + " " + round(q.x) + "," + round(q.y),
    rest: mix(stop, stop),
  };
}

/** A flatter bow whose highest point just touches `ceiling`. */
function lowBow(a: Point, b: Point, ceiling: number, gap: number) {
  const way = Math.sign(b.x - a.x) || 1;
  const side = gap * Math.SQRT1_2;
  const p = { x: a.x + way * side, y: a.y - side };
  const q = { x: b.x - way * side, y: b.y - side };
  // A parabola in y that meets the ceiling once. Its ends climb faster than a
  // plain one, so it clears the desks next to both agents.
  const pull = ceiling - Math.sqrt((p.y - ceiling) * (q.y - ceiling));
  const reach = (q.x - p.x) * 0.12;
  const c1 = { x: p.x + reach, y: (p.y + 2 * pull) / 3 };
  const c2 = { x: q.x - reach, y: (q.y + 2 * pull) / 3 };
  // CSS moves the courier by distance, so walk the line to find where it rests.
  const line = Array.from({ length: 65 }, (_, i) => {
    const t = i / 64;
    const mix = (k: "x" | "y") => (1 - t) ** 3 * p[k] + 3 * t * (1 - t) ** 2 * c1[k] + 3 * t * t * (1 - t) * c2[k] + t ** 3 * q[k];
    return { x: mix("x"), y: mix("y") };
  });
  const lengths = line.slice(1).map((to, i) => Math.hypot(to.x - line[i].x, to.y - line[i].y));
  let left = lengths.reduce((sum, length) => sum + length, 0) * FLIGHT_REST;
  let i = 0;
  while (i < lengths.length - 1 && left > lengths[i]) left -= lengths[i++];
  const share = lengths[i] ? left / lengths[i] : 0;
  const at = ({ x, y }: Point) => round(x) + "," + round(y);
  return {
    d: "M" + at(p) + " C" + at(c1) + " " + at(c2) + " " + at(q),
    rest: { x: line[i].x + (line[i + 1].x - line[i].x) * share, y: line[i].y + (line[i + 1].y - line[i].y) * share },
  };
}

export interface Area extends Point { w: number; h: number }

/** Top left corner for a note beside `at`, on whichever side hides the least. */
export function noteSpot(at: Point, w: number, h: number, bounds: { width: number; height: number }, avoid: Area[], gap = 18): Point {
  let best = { x: 0, y: 0, cost: Infinity };
  for (const left of [at.x - w / 2, at.x - 20, at.x - w + 20, at.x + gap, at.x - w - gap]) {
    for (const top of [at.y - gap - h, at.y - gap - h * 2, at.y - h / 2, at.y + gap]) {
      const x = Math.min(bounds.width - w - 8, Math.max(8, left));
      const y = Math.min(bounds.height - h - 4, Math.max(4, top));
      const over = (o: Area) => Math.max(0, Math.min(x + w, o.x + o.w) - Math.max(x, o.x)) *
        Math.max(0, Math.min(y + h, o.y + o.h) - Math.max(y, o.y));
      const cost = avoid.reduce((sum, area) => sum + over(area), 0) +
        6 * over({ x: at.x - gap, y: at.y - gap, w: gap * 2, h: gap * 2 }) + Math.hypot(x + w / 2 - at.x, y + h / 2 - at.y);
      if (cost < best.cost) best = { x, y, cost };
    }
  }
  return { x: best.x, y: best.y };
}
