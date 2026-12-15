import { describe, expect, test } from "bun:test";
import { agentGraph, agentLayout, agentTree, linkPath, pairId } from "./subagentMap";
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
    expect(agentLayout(graph.parents).radial).toBe(false);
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

  test("places small groups in a circle and large groups in a scrollable tree without collisions", () => {
    for (const size of [1, 2, 3, 4, 5, 6, 7, 8, 9, 26, 128]) {
      const { parents } = agentTree(Array.from({ length: size }, (_, i) => task(String(i))));
      const { width, height, points, radial } = agentLayout(parents);
      expect(radial).toBe(size <= 8);
      expect(points.size).toBe(size + 1);
      const nodes = Array.from(points.values());
      for (const [index, a] of nodes.entries()) {
        expect(a.x >= 75 && a.x <= width - 75 && a.y >= 33 && a.y <= height - 70).toBe(true);
        expect(nodes.slice(index + 1).every(b => Math.abs(a.x - b.x) >= 148 || Math.abs(a.y - b.y) >= 96)).toBe(true);
        if (index) expect(linkPath(nodes[0], a, radial, true)).not.toContain("NaN");
      }
    }
  });
});
