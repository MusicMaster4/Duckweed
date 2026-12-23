import { describe, expect, test } from "bun:test";

import {
  applyEvent,
  didStatusEnterIdle,
  isAnnounceableTurn,
  isMetaSlashCommand,
  isTurnEnd,
  type TurnAnnounceInput,
  type TurnEndInput,
} from "./events";
import { fallbackModels } from "./slashCatalog";
import { emptyUsage, type AgentSessionState } from "./types";

function blank(): AgentSessionState {
  return {
    termId: "t1",
    agent: "claude",
    program: "claude",
    label: "Claude Code",
    mark: "CC",
    accent: "#d97757",
    status: "idle",
    workStartedAt: null,
    lastWorkedForMs: null,
    cwd: "H:/project",
    model: null,
    effort: null,
    models: [],
    sessionId: null,
    goal: null,
    items: [],
    pending: [],
    permission: null,
    usage: emptyUsage(),
    error: null,
    commands: [],
    started: false,
  };
}

describe("extension inventory state", () => {
  test("distinguishes an unrequested inventory from a loaded empty inventory", () => {
    const loading = applyEvent(blank(), { type: "extensions", loading: true, error: null });
    expect(loading.extensionsLoaded).not.toBe(true);
    expect(loading.extensionsLoading).toBe(true);

    const loaded = applyEvent(loading, {
      type: "extensions",
      extensions: [],
      loading: false,
      error: null,
    });
    expect(loaded.extensionsLoaded).toBe(true);
    expect(loaded.extensionsLoading).toBe(false);
  });
});

describe("tool subagent metadata", () => {
  test("creates and incrementally enriches one task row", () => {
    let state = applyEvent(blank(), {
      type: "tool",
      callId: "child-1",
      name: "Agent",
      tool: "task",
      title: "Inspect parser tests",
      subagent: {
        label: "Inspect parser tests",
        role: "Explore",
        threadId: "thread-child",
      },
    });
    state = applyEvent(state, {
      type: "tool",
      callId: "child-1",
      status: "done",
      subagent: {
        activity: "Found the failing fixture",
      },
    });

    expect(state.items).toHaveLength(1);
    expect(state.items[0]).toMatchObject({
      kind: "tool",
      status: "done",
      subagent: {
        label: "Inspect parser tests",
        role: "Explore",
        threadId: "thread-child",
        activity: "Found the failing fixture",
      },
    });
  });

  test("upserts nested child activity without duplicating tool rows", () => {
    let state = applyEvent(blank(), {
      type: "tool",
      callId: "parent",
      name: "Agent",
      tool: "task",
      subagentItem: {
        kind: "tool",
        id: "child-tool",
        at: 2,
        callId: "read-1",
        name: "Read",
        tool: "read",
        title: "Read parser tests",
        status: "running",
        command: null,
        output: "",
        changes: [],
      },
    });
    state = applyEvent(state, {
      type: "tool",
      callId: "parent",
      subagentItem: {
        kind: "tool",
        id: "child-tool",
        at: 3,
        callId: "read-1",
        name: "Read",
        tool: "read",
        title: "Read parser tests",
        status: "done",
        command: null,
        output: "fixture found",
        changes: [],
      },
    });

    expect(state.items[0]).toMatchObject({
      kind: "tool",
      subagent: {
        items: [
          {
            id: "child-tool",
            status: "done",
            output: "fixture found",
          },
        ],
      },
    });
  });
});

describe("Claude model inventory", () => {
  test("updates the picker when init reports a newer model version", () => {
    const state = blank();
    state.models = fallbackModels("claude");
    const updated = applyEvent(state, { type: "session", model: "claude-opus-5-6-20260923[1m]" });
    expect(updated.model).toBe("claude-opus-5-6-20260923[1m]");
    expect(updated.models.find((model) => model.id === "opus[1m]")?.label).toBe("Opus 5.6 (1M context)");
    expect(updated.models.find((model) => model.id === "opus")?.label).toBe("Opus 5.6");
  });
});

describe("renderer memory bounds", () => {
  test("never removes parent conversation rows", () => {
    let state = blank();
    for (let index = 0; index < 450; index += 1) {
      state = applyEvent(state, {
        type: "notice",
        tone: "info",
        text: `row ${index}`,
      });
    }

    expect(state.items).toHaveLength(450);
    expect(state.items[0]).toMatchObject({ kind: "notice", text: "row 0" });
    expect(state.items.at(-1)).toMatchObject({ kind: "notice", text: "row 449" });
  });

  test("bounds independently recoverable subagent detail", () => {
    let state = { ...blank(), termId: "subagent:child-1" };
    for (let index = 0; index < 200; index += 1) {
      state = applyEvent(state, {
        type: "notice",
        tone: "info",
        text: `child row ${index}`,
      });
    }

    expect(state.items).toHaveLength(160);
    expect(state.items[0]).toMatchObject({ kind: "notice", text: "child row 40" });
    expect(state.items.at(-1)).toMatchObject({ kind: "notice", text: "child row 199" });
  });

  test("bounds child detail embedded in a root tool without removing parent messages", () => {
    let state = applyEvent(blank(), { type: "user", text: "Keep the parent conversation" });
    state = applyEvent(state, { type: "assistant-snapshot", id: "root-answer", text: "Parent response" });
    for (let index = 0; index < 240; index++) {
      state = applyEvent(state, {
        type: "tool", callId: "child", subagentItem: {
          kind: "assistant", id: `child-${index}`, at: index, text: "x".repeat(10_000), streaming: false,
        },
      });
    }
    expect(state.items).toHaveLength(3);
    expect(state.items[0]).toMatchObject({ kind: "user", text: "Keep the parent conversation" });
    expect(state.items[1]).toMatchObject({ kind: "assistant", text: "Parent response" });
    const tool = state.items[2];
    if (tool.kind !== "tool") throw new Error("Missing child tool");
    expect(tool.subagent?.items).toHaveLength(100);
    expect(tool.subagent?.items?.at(-1)?.id).toBe("child-239");
    state = applyEvent(state, {
      type: "tool", callId: "child", subagent: { items: Array.from({ length: 200 }, (_, index) => ({
        kind: "notice" as const, id: `snapshot-${index}`, at: index, tone: "info" as const, text: "child row",
      })) },
    });
    const snapshot = state.items[2];
    if (snapshot.kind !== "tool") throw new Error("Missing child snapshot");
    expect(snapshot.subagent?.items).toHaveLength(160);
    expect(snapshot.subagent?.items?.[0].id).toBe("snapshot-40");
    expect(state.items[0]).toMatchObject({ text: "Keep the parent conversation" });
  });

  test("bounds a single embedded Claude tool result even when it is the newest row", () => {
    const state = applyEvent(blank(), {
      type: "tool", callId: "parent", subagentItem: {
        kind: "tool", id: "nested", callId: "read", at: 1, name: "Read",
        tool: "read", title: "Read", status: "done", command: null, changes: [],
        output: "x".repeat(2_000_000) + "last line",
      },
    });
    const parent = state.items[0];
    const child = parent.kind === "tool" && parent.subagent?.items?.[0];
    if (!child || child.kind !== "tool") throw new Error("Missing tool result");
    expect(child.output.length).toBe(20_001);
    expect(child.output.endsWith("last line")).toBeTrue();
  });

  test("caps a single streamed response", () => {
    const state = applyEvent(blank(), {
      type: "assistant-delta",
      id: "large-answer",
      text: "x".repeat(200_000),
    });
    const answer = state.items[0];
    expect(answer?.kind).toBe("assistant");
    if (answer?.kind === "assistant") {
      expect(answer.text.length).toBe(160_001);
      expect(answer.text.startsWith("…")).toBe(true);
    }
  });
});

describe("plans", () => {
  test("starts a fresh live checklist when a later user turn updates the plan", () => {
    let state = applyEvent(blank(), { type: "user", text: "First turn" });
    state = applyEvent(state, {
      type: "plan",
      steps: [{ text: "Inspect", status: "running" }],
    });
    state = applyEvent(state, { type: "user", text: "Second turn" });
    state = applyEvent(state, {
      type: "plan",
      planType: "workflow",
      steps: [
        { text: "Inspect", status: "done" },
        { text: "Fix", status: "running" },
      ],
    });

    const plans = state.items.filter((item) => item.kind === "plan");
    expect(plans).toHaveLength(2);
    expect(state.items.at(-1)).toMatchObject({
      kind: "plan",
      planType: "workflow",
      steps: [
        { text: "Inspect", status: "done" },
        { text: "Fix", status: "running" },
      ],
    });
  });
});

describe("resumed", () => {
  test("replaces the current pane with a restored transcript", () => {
    let state = applyEvent(blank(), { type: "user", text: "Current conversation" });
    state = applyEvent(state, {
      type: "transcript",
      items: [
        { kind: "user", id: "old-user", at: 1, text: "Past prompt" },
        {
          kind: "assistant",
          id: "old-answer",
          at: 2,
          text: "Past answer",
          streaming: false,
        },
      ],
    });

    expect(state.started).toBe(true);
    expect(state.items.map((item) => item.id)).toEqual(["old-user", "old-answer"]);
    expect(state.usage).toEqual(emptyUsage());
  });

  test("marks the transcript and adopts the resumed session id", () => {
    const state = applyEvent(blank(), {
      type: "resumed",
      sessionId: "abc-123",
      title: "Fix the parser",
    });
    expect(state.sessionId).toBe("abc-123");
    // The empty state invites a first prompt; a continued conversation is not
    // one, even before the agent has said anything back.
    expect(state.started).toBe(true);
    expect(state.items).toEqual([
      expect.objectContaining({ kind: "notice", tone: "info", text: "Resumed “Fix the parser”" }),
    ]);
  });

  test("automatic recovery adopts the resumed session without adding a notice", () => {
    const before = blank();
    const state = applyEvent(before, {
      type: "resumed", sessionId: "abc-123", title: "", silent: true,
    });
    expect(state.sessionId).toBe("abc-123");
    expect(state.started).toBe(true);
    expect(state.items).toBe(before.items);
  });

  test("still says something when the store had no title", () => {
    const state = applyEvent(blank(), { type: "resumed", sessionId: "abc-123", title: "" });
    expect(state.items[0]).toMatchObject({
      kind: "notice",
      text: "Resumed the previous session",
    });
  });
});

describe("goal state", () => {
  test("stores provider updates and clears stale goals with a replacement transcript", () => {
    let state = applyEvent(blank(), {
      type: "goal",
      goal: { objective: "Ship the release", status: "active" },
    });
    expect(state.goal).toEqual({ objective: "Ship the release", status: "active" });

    state = applyEvent(state, { type: "transcript" });
    expect(state.goal).toBeNull();
  });
});

describe("queued follow-ups", () => {
  test("removes the requested prompt without disturbing the rest of the queue", () => {
    let state = applyEvent(blank(), {
      type: "queue",
      prompt: { id: "queued-1", text: "first", images: [] },
    });
    state = applyEvent(state, {
      type: "queue",
      prompt: { id: "queued-2", text: "second", images: [] },
    });
    state = applyEvent(state, { type: "unqueue", id: "queued-2" });

    expect(state.pending).toEqual([
      { id: "queued-1", text: "first", images: [] },
    ]);
  });
});

describe("transient notices", () => {
  test("picker confirmations disappear when real work starts", () => {
    const configured = applyEvent(blank(), {
      type: "notice",
      tone: "info",
      transient: true,
      text: "Effort set to high.",
    });
    const prompted = applyEvent(configured, { type: "user", text: "Explain this repo" });

    expect(prompted.items).toHaveLength(1);
    expect(prompted.items[0]).toMatchObject({ kind: "user", text: "Explain this repo" });
  });

  test("a notice leaves the empty welcome so app-owned commands are visible", () => {
    const state = applyEvent(blank(), {
      type: "notice",
      tone: "info",
      text: "Usage this session · 1.2k input · 300 output · 1.5k total",
    });
    expect(state.started).toBe(true);
    expect(state.items).toEqual([
      expect.objectContaining({
        kind: "notice",
        tone: "info",
        text: "Usage this session · 1.2k input · 300 output · 1.5k total",
      }),
    ]);
  });

  test("dismisses exit hints without removing durable errors", () => {
    let state = applyEvent(blank(), {
      type: "notice",
      tone: "error",
      text: "A durable failure",
    });
    state = applyEvent(state, {
      type: "notice",
      tone: "info",
      transient: true,
      text: "Press Ctrl+C again to exit.",
    });
    state = applyEvent(state, { type: "dismiss-transient-notices" });

    expect(state.items).toHaveLength(1);
    expect(state.items[0]).toMatchObject({ tone: "error", text: "A durable failure" });
  });
});

describe("work duration", () => {
  test("records one turn from the working transition through completion", () => {
    const originalNow = Date.now;
    try {
      Date.now = () => 1_000;
      let state = applyEvent(blank(), { type: "status", status: "working" });
      expect(state.workStartedAt).toBe(1_000);
      expect(state.lastWorkedForMs).toBe(null);

      Date.now = () => 84_000;
      state = applyEvent(state, { type: "turn-end" });
      expect(state.workStartedAt).toBe(null);
      expect(state.lastWorkedForMs).toBe(83_000);
    } finally {
      Date.now = originalNow;
    }
  });

  test("keeps the original start while a turn waits for the user", () => {
    const originalNow = Date.now;
    try {
      Date.now = () => 2_000;
      let state = applyEvent(blank(), { type: "status", status: "working" });
      state = applyEvent(state, { type: "status", status: "waiting" });

      Date.now = () => 7_000;
      state = applyEvent(state, { type: "status", status: "working" });
      expect(state.workStartedAt).toBe(2_000);
    } finally {
      Date.now = originalNow;
    }
  });
});

describe("streaming resume", () => {
  test("marks a settled stream as live again when more deltas arrive", () => {
    let state = applyEvent(blank(), {
      type: "assistant-delta",
      id: "a1",
      text: "The repo is ",
    });
    state = applyEvent(state, { type: "assistant-end", id: "a1" });
    expect(state.items[0]).toMatchObject({ text: "The repo is ", streaming: false });

    state = applyEvent(state, {
      type: "assistant-delta",
      id: "a1",
      text: "Expo/RN.",
    });
    expect(state.items[0]).toMatchObject({
      kind: "assistant",
      text: "The repo is Expo/RN.",
      streaming: true,
    });
    expect(state.items).toHaveLength(1);
  });
});

describe("assistant snapshots", () => {
  test("replaces a partial stream with the provider's complete text", () => {
    let state = applyEvent(blank(), {
      type: "assistant-delta",
      id: "answer-1",
      text: "Partial",
    });
    state = applyEvent(state, {
      type: "assistant-snapshot",
      id: "answer-1",
      text: "Partial response, now complete.",
    });

    expect(state.items[0]).toMatchObject({
      kind: "assistant",
      text: "Partial response, now complete.",
      streaming: false,
    });
  });
});

describe("streaming caret cleanup", () => {
  test("status idle clears a streaming assistant that never got a closing frame", () => {
    let state = applyEvent(blank(), { type: "status", status: "working" });
    state = applyEvent(state, {
      type: "assistant-delta",
      id: "answer-1",
      text: "Halfway",
    });
    expect(state.items[0]).toMatchObject({ streaming: true });

    state = applyEvent(state, { type: "status", status: "idle" });
    expect(state.status).toBe("idle");
    expect(state.items[0]).toMatchObject({
      kind: "assistant",
      text: "Halfway",
      streaming: false,
    });
  });

  test("turn-end still clears streaming the same way", () => {
    let state = applyEvent(blank(), { type: "status", status: "working" });
    state = applyEvent(state, {
      type: "thinking-delta",
      id: "think-1",
      text: "Planning",
    });
    state = applyEvent(state, { type: "turn-end" });
    expect(state.items[0]).toMatchObject({ streaming: false });
    expect(state.status).toBe("idle");
  });
});

describe("double Ctrl+C exit", () => {
  test("arms and disarms without adding chat timeline content", () => {
    const armed = applyEvent(blank(), { type: "exit-armed", armed: true });
    expect(armed.exitArmed).toBe(true);
    expect(armed.items).toEqual([]);

    const disarmed = applyEvent(armed, { type: "exit-armed", armed: false });
    expect(disarmed.exitArmed).toBe(false);
    expect(disarmed.items).toEqual([]);
  });
});

const turn = (overrides: Partial<TurnEndInput> = {}): TurnEndInput => ({
  before: "working",
  after: "idle",
  permission: false,
  releasingQueued: false,
  interrupted: false,
  ...overrides,
});

const announce = (overrides: Partial<TurnAnnounceInput> = {}): TurnAnnounceInput => ({
  ...turn(),
  usedTools: false,
  userText: "fix the build",
  userInitiated: true,
  ...overrides,
});

describe("turn completion", () => {
  test("a finished turn is worth coming back to", () => {
    expect(isTurnEnd(turn())).toBe(true);
    // Answering a permission prompt and then finishing.
    expect(isTurnEnd(turn({ before: "waiting" }))).toBe(true);
  });

  test("a session becoming blocked on the user needs attention", () => {
    expect(isTurnEnd(turn({ after: "waiting", permission: true }))).toBe(true);
    // A second permission inside the same blocked stretch is one nudge, not two.
    expect(isTurnEnd(turn({ before: "waiting", after: "waiting", permission: true }))).toBe(false);
    // Waiting on something that is not a prompt the user can answer.
    expect(isTurnEnd(turn({ after: "waiting", permission: false }))).toBe(false);
  });

  test("the handshake is not a turn", () => {
    expect(isTurnEnd(turn({ before: "starting" }))).toBe(false);
  });

  test("quitting the agent is not a completed turn", () => {
    expect(isTurnEnd(turn({ after: "exited" }))).toBe(false);
    expect(isTurnEnd(turn({ after: "error" }))).toBe(false);
  });

  test("the user stopping the turn is not the agent finishing it", () => {
    expect(isTurnEnd(turn({ interrupted: true }))).toBe(false);
  });

  test("a queued follow-up leaving means the agent is still working", () => {
    expect(isTurnEnd(turn({ releasingQueued: true }))).toBe(false);
  });

  test("mid-turn status changes are not completions", () => {
    expect(isTurnEnd(turn({ before: "idle", after: "working" }))).toBe(false);
    expect(isTurnEnd(turn({ before: "working", after: "working" }))).toBe(false);
  });

  test("echoing a prompt while idle keeps ownership of the turn", () => {
    // Adapters emit the user item before their working status. That item
    // changes the transcript, not the status, so it must not clear the flag
    // that makes the eventual turn end announceable.
    expect(didStatusEnterIdle("idle", "idle")).toBe(false);
    expect(didStatusEnterIdle("idle", "working")).toBe(false);
    expect(didStatusEnterIdle("working", "idle")).toBe(true);
    expect(didStatusEnterIdle("waiting", "idle")).toBe(true);
    expect(didStatusEnterIdle("starting", "idle")).toBe(true);
  });
});

describe("completion announcements are only for real tasks", () => {
  test("a normal finished prompt is announceable", () => {
    expect(isAnnounceableTurn(announce())).toBe(true);
    expect(isAnnounceableTurn(announce({ usedTools: true }))).toBe(true);
  });

  test("provider-owned goal work is announceable", () => {
    expect(isMetaSlashCommand("/goal finish the migration")).toBe(false);
    expect(
      isAnnounceableTurn(
        announce({ userText: "/goal finish the migration", userInitiated: true }),
      ),
    ).toBe(true);
  });

  test("a permission prompt is announceable even without tools", () => {
    expect(
      isAnnounceableTurn(
        announce({ after: "waiting", permission: true, userText: null, usedTools: false }),
      ),
    ).toBe(true);
  });

  test("/effort and other meta slash commands are not tasks", () => {
    expect(isMetaSlashCommand("/effort high")).toBe(true);
    expect(isMetaSlashCommand("/model sonnet")).toBe(true);
    expect(isMetaSlashCommand("/status")).toBe(true);
    expect(isMetaSlashCommand("fix the build")).toBe(false);
    expect(isMetaSlashCommand("/review the auth module")).toBe(false);

    expect(isAnnounceableTurn(announce({ userText: "/effort high" }))).toBe(false);
    expect(isAnnounceableTurn(announce({ userText: "/model opus" }))).toBe(false);
    expect(isAnnounceableTurn(announce({ userText: "/compact" }))).toBe(false);
    // A slash that actually ran tools is real work.
    expect(isAnnounceableTurn(announce({ userText: "/compact", usedTools: true }))).toBe(true);
  });

  test("synthetic working stretches (resume/load) stay silent", () => {
    expect(
      isAnnounceableTurn(announce({ userInitiated: false, userText: null, usedTools: false })),
    ).toBe(false);
  });

  test("interrupted and queued ends are still not announceable", () => {
    expect(isAnnounceableTurn(announce({ interrupted: true }))).toBe(false);
    expect(isAnnounceableTurn(announce({ releasingQueued: true }))).toBe(false);
  });

  test("defers turn completion while subagents are active and announces when the last subagent finishes", () => {
    // Parent stops while a subagent is still running: not done yet.
    expect(
      isAnnounceableTurn(
        announce({
          before: "working",
          after: "idle",
          hasActiveSubagents: true,
        }),
      ),
    ).toBe(false);

    // Permission prompts still announce immediately even if subagents are running.
    expect(
      isAnnounceableTurn(
        announce({
          before: "working",
          after: "waiting",
          permission: true,
          hasActiveSubagents: true,
        }),
      ),
    ).toBe(true);

    // Last subagent finishes while parent is already idle: announce now.
    expect(
      isAnnounceableTurn(
        announce({
          before: "idle",
          after: "idle",
          beforeHadActiveSubagents: true,
          hasActiveSubagents: false,
          usedTools: true,
        }),
      ),
    ).toBe(true);

    // Work timing stays active across parent idle until subagents finish.
    let state = applyEvent(blank(), { type: "status", status: "working" });
    state = applyEvent(state, {
      type: "tool",
      callId: "sub-1",
      name: "Agent",
      tool: "task",
      status: "running",
    });
    const startedAt = state.workStartedAt;
    expect(startedAt).not.toBeNull();
    state = applyEvent(state, { type: "turn-end" });
    expect(state.status).toBe("idle");
    expect(state.workStartedAt).toBe(startedAt);
    expect(state.lastWorkedForMs).toBeNull();

    state = applyEvent(state, { type: "tool", callId: "sub-1", status: "done" });
    expect(state.workStartedAt).toBeNull();
    expect(state.lastWorkedForMs).not.toBeNull();
  });
});
