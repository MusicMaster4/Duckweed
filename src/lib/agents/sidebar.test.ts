import { describe, expect, test } from "bun:test";
import type { AgentSessionState } from "./types";
import { agentRowFields, sameAgentRow } from "./sidebar";

describe("agent sidebar invalidation", () => {
  const user = { kind: "user" as const, id: "u", at: 1, text: "Fix tests" };
  const reply = { kind: "assistant" as const, id: "a", at: 2, text: "Checking", streaming: true };
  const state = {
    status: "working", items: [user, reply], pending: [], agent: "codex",
    program: "codex", label: "Codex", sessionId: "s",
  } as AgentSessionState;
  const row = agentRowFields(state, "working", false);

  test("streamed text and new response blocks do not redraw the list", () => {
    const items = [user, reply, { ...reply, id: "b", at: 3, text: "Running tests" }];
    expect(sameAgentRow(row, agentRowFields({ ...state, items }, "working", false))).toBeTrue();
  });

  test("status, draft, queue, authentication, title and ordering remain reactive", () => {
    for (const next of [
      agentRowFields(state, "waiting", false),
      agentRowFields(state, "working", true),
      agentRowFields({ ...state, pending: [{ id: "q", text: "Next" }] }, "working", false),
      agentRowFields({ ...state, authenticationRequired: true }, "working", false),
      agentRowFields({ ...state, items: [{ ...user, text: "New title" }] }, "working", false),
      agentRowFields({ ...state, items: [user, reply, { ...user, at: 4 }] }, "working", false),
      null,
    ]) expect(sameAgentRow(row, next)).toBeFalse();
  });

  test("idle timestamps, suspension and background work still refresh the row", () => {
    const idle = { ...state, status: "idle" as const };
    const base = agentRowFields(idle, "idle", false);
    expect(base.at).toBe(2);
    expect(sameAgentRow(base, agentRowFields(idle, null, false))).toBeFalse();
    expect(sameAgentRow(base, agentRowFields({ ...idle, hasBackgroundProcess: true }, "idle", false))).toBeFalse();
    expect(sameAgentRow(base, agentRowFields({ ...idle, items: [user] }, "idle", false))).toBeFalse();
  });
});
