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

// Columns fit the widest wrapped label; rows leave room for two label lines
// and the trunk and bus between a delegator and its delegates.
const COLUMN = 168;
const ROW = 176;
const MARGIN_X = 92;
const MARGIN_TOP = 52;
const MARGIN_BOTTOM = 92;
/** Distance below an agent's center where its delegation trunk starts, clearing the label. */
export const TRUNK_DROP = { lead: 86, agent: 76 };

// Top-down tree: the lead sits at the top, every delegate one row below the
// agent that started it, so delegation always reads downward like a pyramid.
export function agentLayout(parents: Map<string, string>) {
  const points = new Map<string, Point>();
  const children = new Map<string, string[]>();
  for (const [id, parent] of parents) {
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent)!.push(id);
  }

  // Give each leaf its own column, then center ancestors over their children.
  // Iterative traversal also works on deeply nested restored transcripts.
  const pending = [{ id: "root", depth: 0 }];
  const branches: string[] = [];
  let column = 0;
  let maxDepth = 0;
  while (pending.length) {
    const { id, depth } = pending.pop()!;
    maxDepth = Math.max(maxDepth, depth);
    const branch = children.get(id);
    points.set(id, { x: MARGIN_X + column * COLUMN, y: MARGIN_TOP + depth * ROW });
    if (!branch) column++;
    else {
      branches.push(id);
      for (let i = branch.length - 1; i >= 0; i--) pending.push({ id: branch[i], depth: depth + 1 });
    }
  }
  for (const id of branches.reverse()) {
    const branch = children.get(id)!;
    points.get(id)!.x = (points.get(branch[0])!.x + points.get(branch.at(-1)!)!.x) / 2;
  }
  return {
    points,
    width: MARGIN_X * 2 + (column - 1) * COLUMN,
    height: MARGIN_TOP + maxDepth * ROW + MARGIN_BOTTOM,
  };
}

export function linkPath(a: Point, b: Point, delegation: boolean, drop = 0) {
  const end = " " + b.x + "," + b.y;
  if (!delegation) {
    const mx = (a.x + b.x) / 2;
    const my = (a.y + b.y) / 2;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    // Bend peer traffic upward, away from the labels under each agent, so it
    // cannot look like a delegation or run through siblings on the same row.
    const k = (dx > 0 ? -1 : 1) * Math.min(0.4, 144 / Math.hypot(dx, dy));
    return "M" + a.x + "," + a.y + " Q" + (mx - dy * k) + "," + (my + dx * k) + end;
  }
  // Org chart routing: a trunk leaves the delegator below its label, a bus
  // runs just above the delegates, and each delegate gets a short drop. All
  // delegates of one agent share the trunk and bus, so the chart reads as a
  // pyramid without wires crossing any names.
  const top = Math.min(a.y + drop, b.y);
  const dx = b.x - a.x;
  if (!dx) return "M" + a.x + "," + top + " L" + end;
  const bus = (top + b.y - 24) / 2;
  const r = Math.min(14, Math.abs(dx) / 2, Math.max(0, bus - top));
  const s = Math.sign(dx);
  return "M" + a.x + "," + top + " L" + a.x + "," + (bus - r) +
    " Q" + a.x + "," + bus + " " + (a.x + s * r) + "," + bus +
    " L" + (b.x - s * r) + "," + bus +
    " Q" + b.x + "," + bus + " " + b.x + "," + (bus + r) + " L" + end;
}
