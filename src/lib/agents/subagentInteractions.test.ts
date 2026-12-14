import { describe, expect, test } from "bun:test";
import { readSubagentMessage, subagentInteractions } from "./subagentInteractions";
import { subagentsForTurn } from "./subagents";
import type { AgentItem, ToolItem } from "./types";

function tool(callId: string, overrides: Partial<ToolItem> = {}): ToolItem {
  return {
    kind: "tool", id: callId, at: 1, callId, name: "Agent", title: "Review", tool: "task",
    status: "done", command: null, output: "", changes: [], ...overrides,
  };
}

const message = (id: string, targets: string[], overrides: Partial<ToolItem> = {}) => tool(id, {
  name: "SendMessage", tool: "other", at: 3,
  subagentMessage: { recipients: targets, text: "Check boundaries" }, ...overrides,
});

describe("protocol messages", () => {
  test("reads targeted sends, ignoring broadcasts, controls, ordinary tools and incomplete input", () => {
    const expected = { recipients: ["a"], text: "Check" };
    expect(readSubagentMessage("SendMessage", { to: "a", message: "Check" })).toEqual(expected);
    expect(readSubagentMessage("SendMessage", { type: "message", recipient: "a", content: "Check" })).toEqual(expected);
    expect(readSubagentMessage("Run send_message", { Recipient: "a", Message: "Check" })).toEqual(expected);
    for (const input of [
      { type: "broadcast", to: "a", content: "Check" },
      { type: "shutdown_request", recipient: "a", content: "Check" },
      { to: "*", message: "Check" }, { to: "a", message: " " }, { recipient: 2, content: "Check" },
    ]) expect(readSubagentMessage("SendMessage", input)).toBeUndefined();
    expect(readSubagentMessage("Bash", { to: "a", message: "Check" })).toBeUndefined();
  });

  test("routes explicit sender, recipient aliases, nested owners and results with stable IDs", () => {
    const grandchild = tool("worker", { at: 2, output: "Finished", completedAt: 8,
      subagent: { prompt: "Test edges", taskId: "task-worker", agentPath: "reviewer" } });
    const parent = tool("manager", { status: "running", subagent: {
      items: [grandchild, message("followup", ["task-worker", "reviewer"])],
      prompt: "Manage the review", threadId: "thread-manager",
    } });
    const items = [parent, message("report", [], { at: 5, subagentMessage: {
      sender: "reviewer", recipients: ["thread-manager", "/root"], text: "Found two bugs",
    } })];
    const fleet = subagentsForTurn([parent, grandchild]);
    const events = subagentInteractions(items, fleet);
    expect(events).toMatchObject([
      { from: "root", to: "manager", kind: "assignment", text: "Manage the review", at: 1 },
      { from: "manager", to: "worker", kind: "assignment", text: "Test edges", at: 2 },
      { from: "manager", to: "worker", kind: "message", text: "Check boundaries", at: 3 },
      { from: "worker", to: "manager", kind: "message", text: "Found two bugs", at: 5 },
      { from: "worker", to: "root", kind: "message", text: "Found two bugs", at: 5 },
      { from: "worker", to: "manager", kind: "result", text: "Finished", at: 8 },
    ]);
    expect(new Set(events.map(event => event.id)).size).toBe(6);
    expect(subagentInteractions(items, fleet)).toEqual(events);
  });

  test("does not guess based on a label, duplicate path, unknown sender, failed or incomplete send", () => {
    const items = [
      tool("first", { subagent: { label: "tests", agentPath: "shared" } }),
      tool("second", { subagent: { agentPath: "shared", items: [message("loop", ["second"])] } }),
      message("unknown", ["tests", "shared", "missing", "root"]),
      message("failed", ["first"], { status: "error" }),
      message("started", ["first"], { status: "running" }),
      message("sender", [], { subagentMessage: { sender: "missing", recipients: ["first"], text: "Hello" } }),
    ];
    expect(subagentInteractions(items, subagentsForTurn(items))).toEqual([]);
  });

  test("uses explicit reports or settled assistant text without surfacing logs, acknowledgements or stale output", () => {
    const childText: AgentItem = { kind: "assistant", id: "last", at: 6, text: "All good", streaming: false };
    const codex = { name: "collab/spawnAgent", output: "Model: GPT\nThreads: abc\nPrompt: Check" };
    const items = [
      tool("a", { ...codex, subagent: { result: "Completed review" }, completedAt: 4 }),
      tool("b", { ...codex, subagent: { items: [childText] } }),
      tool("c", { ...codex, subagent: { items: [{ ...childText, streaming: true }] } }),
      tool("d", { ...codex, subagent: { items: [childText, tool("more")] } }),
      tool("e", { output: "Async agent launched successfully\nagentId: 123" }),
      tool("f", { status: "running", output: "Previous result" }),
      tool("g", { output: "Started", subagent: { statusUnavailable: true } }),
      tool("h", { status: "error", output: "Stopped" }),
    ];
    expect(subagentInteractions(items, subagentsForTurn(items))).toMatchObject([
      { from: "a", to: "root", kind: "result", text: "Completed review", at: 4 },
      { from: "b", to: "root", kind: "result", text: "All good", at: 6 },
    ]);
  });

  test("reads older Codex send records only for the known protocol shapes", () => {
    const detail = "Model: GPT\nThreads: a\nPrompt: Check\nthe build\na \u00b7 running \u00b7 Reading";
    const note = { tool: "other" as const, output: detail };
    const items = [
      tool("one", { subagent: { threadId: "a", role: "/root/dev" } }),
      tool("mail", { ...note, name: "collab/sendInput" }),
      tool("peer", { ...note, name: "collab/message", title: "Messaged /root/dev" }),
      tool("wait", { ...note, name: "collab/wait" }),
      tool("shell", { ...note, name: "Bash" }),
      tool("fake", { ...note, name: "collab/sendInput", output: "Some log\n" + detail }),
    ];
    expect(subagentInteractions(items, subagentsForTurn(items))).toMatchObject([
      { from: "root", to: "one", kind: "message", text: "Check\nthe build" },
      { from: "root", to: "one", kind: "message", text: "" },
    ]);
  });
});
