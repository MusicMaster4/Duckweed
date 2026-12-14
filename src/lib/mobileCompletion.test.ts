import { describe, expect, test } from "bun:test";

import {
  completionDetailsFromState,
  mobileCompletionDelay,
  nextMobileCompletionSeq,
} from "./mobileCompletion";
import { emptyUsage, type AgentSessionState } from "./agents/types";

test("receipt boundaries survive rapid finishes and restored terminal ids", () => {
  const first = nextMobileCompletionSeq(undefined, 1_000_000);
  const second = nextMobileCompletionSeq(first, 1_000_000);
  expect(second).toBeGreaterThan(first);
  expect(nextMobileCompletionSeq(second, 999_000)).toBeGreaterThan(second);
  expect(nextMobileCompletionSeq(undefined, 1_001_000)).toBeGreaterThan(second);
});

function state(): AgentSessionState {
  return {
    termId: "term-1",
    agent: "codex",
    program: "codex",
    label: "Codex",
    mark: "CX",
    accent: "#7be05a",
    status: "idle",
    workStartedAt: null,
    lastWorkedForMs: 12_500,
    cwd: "H:/projects/duckweed",
    model: null,
    effort: null,
    models: [],
    sessionId: null,
    goal: null,
    items: [
      { id: "u1", at: 1, kind: "user", text: "Old request" },
      { id: "a1", at: 2, kind: "assistant", text: "Old response", streaming: false },
      { id: "u2", at: 3, kind: "user", text: "Implement notifications" },
      { id: "a2", at: 4, kind: "assistant", text: "I will inspect the app.", streaming: false },
      {
        id: "tool",
        at: 5,
        kind: "tool",
        callId: "call-1",
        name: "Read",
        tool: "read",
        title: "Inspect settings",
        status: "done",
        command: null,
        output: "",
        changes: [],
      },
      { id: "a3", at: 6, kind: "assistant", text: "  Notifications are ready.  ", streaming: false },
    ],
    pending: [],
    permission: null,
    usage: emptyUsage(),
    error: null,
    commands: [],
    started: true,
  };
}

describe("mobile completion details", () => {
  test("uses only the final response from the newest user turn", () => {
    expect(completionDetailsFromState(state())).toEqual({
      agent: "codex",
      label: "Codex",
      response: "Notifications are ready.",
      needsAttention: false,
      durationMs: 12_500,
    });
  });

  test("marks a session waiting for the user as needing attention", () => {
    const waiting = state();
    waiting.status = "waiting";
    expect(completionDetailsFromState(waiting).needsAttention).toBe(true);
  });
});

describe("delayed mobile completion delivery", () => {
  test("uses thirty seconds for unread marks and one minute for selected terminals", () => {
    expect(mobileCompletionDelay(true)).toBe(30_000);
    expect(mobileCompletionDelay(false)).toBe(60_000);
  });
});
