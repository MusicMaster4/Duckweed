import { describe, expect, test } from "bun:test";
import { agentGraph, agentLayout, agentRows, agentTree, flightPath, noteSpot, orderPath, pairId } from "./subagentMap";
import type { SubagentMeta, ToolItem } from "./types";

function task(callId: string, subagent: SubagentMeta = {}): ToolItem {
  return {
    kind: "tool", id: callId, callId, at: 1, tool: "task", name: "Agent", title: callId,
    command: null, changes: [], status: "running", output: "", subagent,
  };
}

/** Highest point of a message line, walking its curve. */
function peak(d: string) {
  const ys = [...d.matchAll(/,(-?[\d.]+)/g)].map(match => Number(match[1]));
  return Math.min(...Array.from({ length: 401 }, (_, i) => {
    let points = ys;
    while (points.length > 1) points = points.slice(1).map((y, n) => points[n] + (y - points[n]) * i / 400);
    return points[0];
  }));
}

describe("agent map", () => {
  test("deduplicates nested calls and uses the top-level copy of a child", () => {
    const deep = task("deep", { prompt: "Run tests" });
    const parent = task("manager", { items: [deep] });
    const graph = agentGraph([parent, { ...deep, status: "done", output: "Passed" }]);
    expect(graph.fleet).toHaveLength(2);
    expect(graph.parents.get("deep")).toBe("manager");
    expect(graph.links.get(pairId("manager", "deep"))?.exchanges.map(e => e.kind))
      .toEqual(["assignment", "result"]);
    expect(graph.byId.get("deep")?.status).toBe("done");
    const { seats } = agentLayout(graph.parents);
    expect(seats.get("manager")!.y).toBeGreaterThan(seats.get("root")!.y);
    expect(seats.get("deep")!.y).toBeGreaterThan(seats.get("manager")!.y);
    expect(seats.get("deep")!.x).toBe(seats.get("manager")!.x);
  });

  test("combines both directions on one peer line without reparenting either side", () => {
    const send = (id: string, sender: string, to: string) => ({
      ...task(id), status: "done" as const, tool: "other" as const,
      subagentMessage: { text: id, sender, recipients: [to] },
    });
    const graph = agentGraph([task("left"), task("right"), send("a", "left", "right"), send("b", "right", "left")]);
    expect(graph.links.size).toBe(3);
    expect(graph.links.get(pairId("right", "left"))).toMatchObject({
      delegation: false, exchanges: [{ text: "a" }, { text: "b" }],
    });
    expect([...graph.parents.values()]).toEqual(["root", "root"]);
  });

  test("keeps missing parent and cyclic metadata reachable", () => {
    const { parents } = agentTree([task("a", { parentCallId: "b" }), task("b", { parentCallId: "a" }),
      task("orphan", { parentCallId: "old" }), task("loop", { parentCallId: "loop" })]);
    const { seats } = agentLayout(parents);
    expect(seats.size).toBe(5);
    expect(parents.get("orphan")).toBe("root");
    expect(parents.get("loop")).toBe("root");
  });

  test("lays out every fleet as a top-down staircase without collisions", () => {
    for (const size of [1, 2, 3, 4, 5, 6, 7, 8, 9, 26, 128]) {
      const { parents } = agentTree(Array.from({ length: size }, (_, i) => task(String(i))));
      const { width, height, seats, steps } = agentLayout(parents);
      expect(seats.size).toBe(size + 1);
      expect(steps).toBe(2);
      const root = seats.get("root")!;
      const nodes = Array.from(seats.values());
      for (const [index, a] of nodes.entries()) {
        expect(a.x >= 90 && a.x <= width - 90 && a.y >= 97 && a.y <= height - 90).toBe(true);
        expect(nodes.slice(index + 1).every(b => Math.abs(a.x - b.x) >= 170 || Math.abs(a.y - b.y) >= 200)).toBe(true);
        if (index) {
          expect(a.y).toBeGreaterThan(root.y);
          expect(orderPath(root, a, a.y - 40)).not.toContain("NaN");
        }
      }
    }
  });

  test("centers each delegator above its delegates", () => {
    const { parents } = agentTree([task("lead-a"), task("lead-b"),
      task("a1", { parentCallId: "lead-a" }), task("a2", { parentCallId: "lead-a" }), task("b1", { parentCallId: "lead-b" })]);
    const { seats } = agentLayout(parents);
    const at = (id: string) => seats.get(id)!;
    expect(at("lead-a").x).toBe((at("a1").x + at("a2").x) / 2);
    expect(at("lead-b").x).toBe(at("b1").x);
    expect(at("root").x).toBe((at("lead-a").x + at("lead-b").x) / 2);
    expect(at("a1").y).toBe(at("b1").y);
    expect(at("lead-a").y).toBeLessThan(at("a1").y);
  });

  test("draws a delegation as one right-angled turn, or straight down when aligned", () => {
    expect(orderPath({ x: 300, y: 50 }, { x: 100, y: 200 }, 180))
      .toBe("M300,50 V166 Q300,180 286,180 H114 Q100,180 100,194 V200");
    const straight = orderPath({ x: 300, y: 50 }, { x: 300, y: 200 }, 180);
    expect(straight).not.toContain("NaN");
    expect(straight.match(/-?\d+(?=,)/g)!.every(x => x === "300")).toBe(true);
  });

  test("messages bow upward in both directions and stop short of both heads", () => {
    const a = { x: 0, y: 200 };
    const b = { x: 300, y: 200 };
    for (const [from, to] of [[a, b], [b, a]]) {
      const { d, rest } = flightPath(from, to);
      expect(rest.y).toBeLessThan(200);
      // It rests past the middle, closer to the recipient.
      expect(Math.abs(rest.x - to.x)).toBeLessThan(150);
      const [start] = d.slice(1).split(",").map(Number);
      expect(Math.abs(start - from.x)).toBeGreaterThan(15);
    }
    expect(flightPath(a, a).d).not.toContain("NaN");
  });

  test("a message never rises past its ceiling, however far it goes", () => {
    const low = { x: 0, y: 277 };
    for (const distance of [176, 700, 1500, 4000, 14000, 60000]) {
      for (const y of [277, 41, 749]) {
        const far = { x: distance, y };
        const ceiling = Math.min(low.y, y) === 41 ? 12 : 209;
        for (const [from, to] of [[low, far], [far, low]]) {
          const { d, rest } = flightPath(from, to, ceiling);
          expect(d).not.toMatch(/NaN|Infinity/);
          expect(rest.y).toBeGreaterThanOrEqual(ceiling);
          expect(rest.x).toBeGreaterThan(0);
          expect(rest.x).toBeLessThan(distance);
          expect(peak(d)).toBeGreaterThanOrEqual(ceiling - 0.2);
          // A flattened bow uses all the height it has.
          if (d.includes("C")) expect(peak(d)).toBeLessThan(ceiling + 1);
        }
      }
    }
    // Close agents keep the bow they had, distant ones get a flatter one.
    expect(flightPath(low, { x: 352, y: 277 }, 209)).toEqual(flightPath(low, { x: 352, y: 277 }));
    const { d, rest } = flightPath(low, { x: 14000, y: 277 }, 209);
    expect(d).toContain(" C");
    expect(rest.x / 14000).toBeCloseTo(0.58, 2);
  });

  test("places the note inside the map and off whatever it can avoid", () => {
    const bounds = { width: 600, height: 400 };
    const above = { x: 200, y: 100, w: 200, h: 90 };
    const spot = noteSpot({ x: 300, y: 210 }, 180, 48, bounds, [above]);
    expect(spot.x + 180 <= above.x || spot.x >= above.x + above.w || spot.y + 48 <= above.y || spot.y >= above.y + above.h).toBe(true);
    const corner = noteSpot({ x: 0, y: 0 }, 180, 48, bounds, []);
    expect(corner.x).toBeGreaterThanOrEqual(0);
    expect(corner.y).toBeGreaterThanOrEqual(0);
  });
});

describe("agent rows", () => {
  const rows = (...pairs: [string, string][]) => agentRows(new Map(pairs));

  test("lists every agent right below its delegator, in delegation order", () => {
    expect(rows(["a", "root"], ["b", "root"], ["a1", "a"], ["a2", "a"], ["a11", "a1"])
      .map(row => [row.id, row.depth])).toEqual([["root", 0], ["a", 1], ["a1", 2], ["a11", 3], ["a2", 2], ["b", 1]]);
    expect(rows()).toEqual([{ id: "root", depth: 0, last: true, through: [] }]);
  });

  test("runs a delegator's line past a branch only while more delegates follow", () => {
    const byId = new Map(rows(["a", "root"], ["b", "root"], ["a1", "a"], ["a2", "a"], ["a11", "a1"], ["b1", "b"])
      .map(row => [row.id, row]));
    expect(byId.get("a11")!.through).toEqual([{ id: "root", depth: 0 }, { id: "a", depth: 1 }]);
    expect(byId.get("a2")).toMatchObject({ last: true, through: [{ id: "root", depth: 0 }] });
    expect(byId.get("b1")!.through).toEqual([]);
  });

  test("handles a very deep chain", () => {
    const chain = Array.from({ length: 5000 }, (_, i): [string, string] => ["d" + i, i ? "d" + (i - 1) : "root"]);
    expect(rows(...chain).at(-1)).toMatchObject({ id: "d4999", depth: 5000, through: [] });
  });
});
