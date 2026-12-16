import { describe, expect, test } from "bun:test";

import type { AgentSessionState } from "./types";
import { isAgentTooling } from "../agentProcesses";
import { agentHasUnfinishedWork, agentHasCloseBlockingWork, waitingForBackgroundWork } from "./activity";

describe("agent close activity", () => {
  test("warns while an agent turn is unfinished", () => {
    expect(agentHasUnfinishedWork("starting")).toBe(true);
    expect(agentHasUnfinishedWork("working")).toBe(true);
    expect(agentHasUnfinishedWork("waiting")).toBe(true);
  });

  test("does not warn after the agent has finished working", () => {
    expect(agentHasUnfinishedWork("idle")).toBe(false);
    expect(agentHasUnfinishedWork("exited")).toBe(false);
    expect(agentHasUnfinishedWork("error")).toBe(false);
  });

  test("treats active subagents as unfinished work even when the parent is idle", () => {
    const runningTask = {
      kind: "tool" as const,
      id: "t-1",
      at: 1,
      callId: "c-1",
      name: "Agent",
      tool: "task" as const,
      title: "Research",
      status: "running" as const,
      command: null,
      output: "",
      changes: [],
    };
    const pendingTask = { ...runningTask, id: "t-2", callId: "c-2", status: "pending" as const };
    const unavailableTask = {
      ...runningTask,
      id: "t-3",
      callId: "c-3",
      subagent: { statusUnavailable: true },
    };
    const doneTask = { ...runningTask, id: "t-4", callId: "c-4", status: "done" as const };

    expect(agentHasUnfinishedWork("idle", [runningTask])).toBe(true);
    expect(agentHasUnfinishedWork("idle", [pendingTask])).toBe(true);
    expect(agentHasUnfinishedWork("idle", [unavailableTask])).toBe(false);
    expect(agentHasUnfinishedWork("idle", [doneTask])).toBe(false);
    expect(agentHasUnfinishedWork("exited", [runningTask])).toBe(false);
    expect(agentHasUnfinishedWork("error", [runningTask])).toBe(false);
  });
});

test("a pending Claude checklist is distinct from live shell work", () => {
  const state = {
    agent: "claude", status: "idle", items: [],
    runtimeTasks: [{ kind: "task", status: "pending", id: "todo", title: "Check the build" }],
  } as AgentSessionState;
  expect(waitingForBackgroundWork(state)).toBeFalse();
  expect(agentHasCloseBlockingWork(state)).toBeFalse();
  state.runtimeTasks!.push({ kind: "terminal", status: "running", id: "build", title: "Running build" });
  expect(waitingForBackgroundWork(state)).toBeTrue();
  expect(agentHasCloseBlockingWork(state)).toBeTrue();
  for (const status of ["working", "waiting", "starting", "exited", "error"] as const) {
    expect(waitingForBackgroundWork({ ...state, status })).toBeFalse();
  }
});

test("a command started just after a launch prompt is protected even inside the helper grace period", () => {
  const job = { name: "python.exe", command: "python render.py", owner_kind: "agent" as const,
    pid: 22, parent: 20, depth: 0, owner_id: "test", owner_started_at: 500, started_at: 1000 };
  const prompt = { kind: "user" as const, at: 700, id: "prompt", text: "Render" };
  expect(isAgentTooling(job, false, [prompt])).toBeFalse();
  expect(isAgentTooling(job, false, [{ ...prompt, at: 10 }])).toBeTrue();
  expect(isAgentTooling({ ...job, command: "python mcp-server.py" }, false, [prompt])).toBeTrue();
});
