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

export function agentLayout(parents: Map<string, string>) {
  const points = new Map<string, Point>();
  const children = new Map<string, string[]>();
  for (const [id, parent] of parents) {
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent)!.push(id);
  }
  const n = parents.size;
  if (n <= 8 && children.size <= 1) {
    const width = n > 6 ? 640 : 570;
    const height = n <= 2 ? 220 : n > 5 ? 528 : 456;
    const cx = width / 2;
    const cy = height / 2 - 18;
    points.set("root", { x: n === 1 ? 165 : cx, y: cy });
    let i = 0;
    for (const id of parents.keys()) {
      const angle = (i++ * 2 * Math.PI) / n + (n % 2 ? -Math.PI / 2 : 0);
      points.set(id, n === 1 ? { x: width - 165, y: cy } : {
        x: cx + (cx - 90) * Math.cos(angle), y: cy + (cy - 63) * Math.sin(angle),
      });
    }
    return { points, width, height, radial: true };
  }

  // Give each leaf its own row, then center ancestors over their children.
  // Iterative traversal also works on deeply nested restored transcripts.
  const pending = [{ id: "root", depth: 0 }];
  const branches: string[] = [];
  let row = 0;
  let maxDepth = 0;
  while (pending.length) {
    const { id, depth } = pending.pop()!;
    maxDepth = Math.max(maxDepth, depth);
    const branch = children.get(id);
    points.set(id, { x: 102 + depth * (children.size === 1 ? 302 : 215), y: 48 + row * 122 });
    if (!branch) row++;
    else {
      branches.push(id);
      for (let i = branch.length - 1; i >= 0; i--) pending.push({ id: branch[i], depth: depth + 1 });
    }
  }
  for (const id of branches.reverse()) {
    const branch = children.get(id)!;
    points.get(id)!.y = (points.get(branch[0])!.y + points.get(branch.at(-1)!)!.y) / 2;
  }
  return { points, width: 204 + maxDepth * (children.size === 1 ? 302 : 215), height: row * 122 + 16, radial: false };
}

export function linkPath(a: Point, b: Point, radial: boolean, delegation: boolean, root?: Point) {
  const start = "M" + a.x + "," + a.y;
  const end = " " + b.x + "," + b.y;
  const mx = (a.x + b.x) / 2;
  const my = (a.y + b.y) / 2;
  if (!delegation) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    // Bend peer traffic away from the lead so it cannot look like a
    // delegation or disappear under the central icon.
    const side = radial && root && dx * (root.y - my) - dy * (root.x - mx) > 0 ? -1 : 1;
    const k = side * Math.min(0.4, 144 / Math.hypot(dx, dy));
    return start + " Q" + (mx - dy * k) + "," + (my + dx * k) + end;
  }
  return radial ? start + " L" + end : start + " C" + mx + "," + a.y + " " + mx + "," + b.y + end;
}
