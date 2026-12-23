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
