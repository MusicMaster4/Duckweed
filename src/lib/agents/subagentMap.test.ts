import { describe, expect, test } from "bun:test";
import { agentGraph, agentLayout, agentTree, LINE_DROP, linkPath, pairId } from "./subagentMap";
import type { SubagentMeta, ToolItem } from "./types";

function task(callId: string, subagent: SubagentMeta = {}): ToolItem {
  return {
    kind: "tool", id: callId, callId, at: 1, tool: "task", name: "Agent", title: callId,
    command: null, changes: [], status: "running", output: "", subagent,
  };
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
    const { points } = agentLayout(graph.parents);
    expect(points.get("manager")!.y).toBeGreaterThan(points.get("root")!.y);
    expect(points.get("deep")!.y).toBeGreaterThan(points.get("manager")!.y);
    expect(points.get("deep")!.x).toBe(points.get("manager")!.x);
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
    const { points } = agentLayout(parents);
    expect(points.size).toBe(5);
    expect(parents.get("orphan")).toBe("root");
    expect(parents.get("loop")).toBe("root");
  });

  test("lays out every fleet as a top-down tree without collisions", () => {
    for (const size of [1, 2, 3, 4, 5, 6, 7, 8, 9, 26, 128]) {
      const { parents } = agentTree(Array.from({ length: size }, (_, i) => task(String(i))));
      const { width, height, points } = agentLayout(parents);
      expect(points.size).toBe(size + 1);
      const root = points.get("root")!;
      const nodes = Array.from(points.values());
      for (const [index, a] of nodes.entries()) {
        expect(a.x >= 75 && a.x <= width - 75 && a.y >= 33 && a.y <= height - 70).toBe(true);
        expect(nodes.slice(index + 1).every(b => Math.abs(a.x - b.x) >= 148 || Math.abs(a.y - b.y) >= 96)).toBe(true);
        if (index) {
          expect(a.y).toBeGreaterThan(root.y);
          expect(linkPath(root, a, true)).not.toContain("NaN");
        }
      }
    }
  });

  test("centers each delegator above its delegates", () => {
    const { parents } = agentTree([task("lead-a"), task("lead-b"),
      task("a1", { parentCallId: "lead-a" }), task("a2", { parentCallId: "lead-a" }), task("b1", { parentCallId: "lead-b" })]);
    const { points } = agentLayout(parents);
    const at = (id: string) => points.get(id)!;
    expect(at("lead-a").x).toBe((at("a1").x + at("a2").x) / 2);
    expect(at("lead-b").x).toBe(at("b1").x);
    expect(at("root").x).toBe((at("lead-a").x + at("lead-b").x) / 2);
    expect(at("a1").y).toBe(at("b1").y);
    expect(at("lead-a").y).toBeLessThan(at("a1").y);
  });

  test("curves each delegation from below the delegator's label straight into the delegate", () => {
    expect(linkPath({ x: 300, y: 50 }, { x: 132, y: 226 }, true, 86)).toBe("M300,136 C300,181 132,181 132,226");
    expect(linkPath({ x: 300, y: 50 }, { x: 300, y: 226 }, true, 86)).not.toContain("NaN");
  });

  test("bends peer links downward, below the labels and away from delegation lines", () => {
    const control = (a: { x: number; y: number }, b: { x: number; y: number }) =>
      linkPath(a, b, false).split(" Q")[1].split(" ")[0].split(",").map(Number);
    for (const [a, b] of [[{ x: 0, y: 200 }, { x: 300, y: 200 }], [{ x: 300, y: 200 }, { x: 0, y: 200 }]]) {
      const [, y] = control(a, b);
      // A quadratic peaks halfway to its control point.
      expect((y - 200) / 2).toBeGreaterThan(LINE_DROP.agent);
    }
    expect(control({ x: 0, y: 200 }, { x: 168, y: 376 })[1]).toBeGreaterThan(288);
    expect(linkPath({ x: 5, y: 5 }, { x: 5, y: 5 }, false)).not.toContain("NaN");
  });
});
