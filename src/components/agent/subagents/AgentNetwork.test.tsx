import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { agentGraph, pairId } from "../../../lib/agents/subagentMap";
import type { AgentItem, AgentSessionState, SubagentMeta, ToolItem } from "../../../lib/agents/types";
import { AgentNetwork } from "./AgentNetwork";

const task = (id: string, status: ToolItem["status"], subagent: SubagentMeta = {}, at = 1): ToolItem => ({
  kind: "tool", id, callId: id, at, tool: "task", name: "Agent", title: id, command: null,
  changes: [], status, output: "", subagent: { label: "Agent " + id, ...subagent },
});
const say = (id: string, sender: string, to: string, at: number): ToolItem => ({
  ...task(id, "done", {}, at), tool: "other", subagent: undefined, subagentMessage: { text: "Note " + id, sender, recipients: [to] },
});
const fleet = [
  task("model", "running"), task("sound", "done"), task("render", "pending"), task("facts", "error", { parentCallId: "sound" }),
  task("lost", "running", { statusUnavailable: true }), say("one", "model", "sound", 2), say("two", "sound", "render", 3),
];

function draw(items: AgentItem[], selected = "root", pair?: string) {
  const graph = agentGraph(items);
  const session = { items, label: "Claude Code", agent: "claude", program: "claude", status: "working" } as AgentSessionState;
  return renderToStaticMarkup(<AgentNetwork graph={graph} session={session} selected={selected}
    pair={pair ? graph.links.get(pair) : undefined} choose={() => {}} connect={() => {}} />);
}
const count = (html: string, text: string) => html.split(text).length - 1;

describe("agent map drawing", () => {
  test("gives every agent a desk and every delegation an arrow from its delegator", () => {
    const html = draw(fleet);
    expect(count(html, 'class="map-desk"')).toBe(6);
    expect(count(html, 'class="map-order"')).toBe(5);
    expect(html).toContain('aria-label="Claude Code delegated to Agent sound"');
    expect(html).toContain('aria-label="Agent sound delegated to Agent facts"');
    expect(html).not.toMatch(/NaN|Infinity|undefined/);
    for (const label of ["Agent model, Running", "Agent sound, Completed", "Agent render, Queued", "Agent facts, Failed",
      "Agent lost, Status unavailable", "Claude Code, Lead"]) expect(html).toContain('aria-label="' + label + '"');
  });

  test("only shows the newest message until an agent is selected", () => {
    const overview = draw(fleet);
    expect(overview).toContain("Note two");
    expect(overview).not.toContain("Agent model and Agent sound, 1 exchange");
    expect(count(overview, 'data-faded="true"')).toBe(0);

    const selected = draw(fleet, "sound");
    expect(selected).toContain("Agent model and Agent sound, 1 exchange");
    // Model, render and lost each dim a desk, a name and an arrow.
    expect(count(selected, 'data-faded="true"')).toBe(9);
  });

  test("an open conversation shows its own line without dimming anyone", () => {
    const html = draw(fleet, "root", pairId("model", "sound"));
    expect(html).toContain("Agent model and Agent sound, 1 exchange");
    expect(html).not.toContain("Agent sound and Agent render, 1 exchange");
    expect(count(html, 'data-faded="true"')).toBe(0);
  });

  test("draws the arrow of an open delegation again above every other arrow", () => {
    expect(draw(fleet)).not.toContain('class="map-order-lit"');
    const html = draw(fleet, "root", pairId("root", "model"));
    expect(count(html, 'class="map-order-lit"')).toBe(1);
    expect(html.indexOf('class="map-order-lit"')).toBeGreaterThan(html.lastIndexOf('class="map-order"'));
  });

  test("answers the pointer with the nearest arrow that still has to reach its desk", () => {
    const html = draw(Array.from({ length: 6 }, (_, i) => task("s" + i, "running")));
    const arrows = [...html.matchAll(/class="map-hit" d="([^"]+)".*?class="map-order-line" d="([^"]+)"/g)].map(([, hit, line]) => ({
      hit, whole: hit === line, start: Number(/M([\d.]+)/.exec(hit)![1]), end: Number(/ ([\d.]+),[\d.]+ V[\d.]+$/.exec(hit)![1]),
    }));
    expect(arrows).toHaveLength(6);
    // The nearest arrow on each side keeps the trunk.
    expect(arrows.map(arrow => arrow.whole)).toEqual([false, false, true, true, false, false]);
    // Every other one starts where its inner neighbor turned off, on both sides.
    expect(arrows[0].start).toBe(arrows[1].end);
    expect(arrows[1].start).toBe(arrows[2].end);
    expect(arrows[4].start).toBe(arrows[3].end);
    expect(arrows[5].start).toBe(arrows[4].end);
  });

  test("keeps messages across a large fleet inside the map", () => {
    const wide = Array.from({ length: 78 }, (_, i) => task("w" + i, "running"));
    for (const [sender, recipient] of [["w5", "w60"], ["w77", "w0"], ["w0", "root"], ["root", "w77"]]) {
      const flights = [...draw([...wide, say("far", sender, recipient, 2)]).matchAll(/class="map-flight" d="([^"]+)"/g)];
      expect(flights).toHaveLength(1);
      const [from, a, b, to] = [...flights[0][1].matchAll(/,(-?[\d.]+)/g)].map(match => Number(match[1]));
      const heights = Array.from({ length: 101 }, (_, i) => i / 100).map(t =>
        (1 - t) ** 3 * from + 3 * t * (1 - t) ** 2 * a + 3 * t * t * (1 - t) * b + t ** 3 * to);
      expect(Math.min(...heights)).toBeGreaterThan(11);
    }
  });

  test("only lights the rug of an agent that is working", () => {
    // The lead, model. Lost is running but its status is unknown.
    expect(count(draw(fleet), 'class="desk-shimmer"')).toBe(2);
  });

  test("draws a lone lead, a silent delegate and a deep or large fleet", () => {
    const deep = Array.from({ length: 12 }, (_, i) => task("d" + i, "running", { parentCallId: i ? "d" + (i - 1) : undefined }));
    const wide = Array.from({ length: 60 }, (_, i) => task("w" + i, "running"));
    for (const items of [[], [task("solo", "running")], deep, wide]) {
      const html = draw(items);
      expect(count(html, 'class="map-desk"')).toBe(items.length + 1);
      expect(html).not.toMatch(/NaN|Infinity|undefined/);
    }
  });
});
