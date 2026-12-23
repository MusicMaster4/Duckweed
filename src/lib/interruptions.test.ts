import { expect, test } from "bun:test";
import {
  clearInterrupted, findInterrupted, getInterrupted, markInterrupted, restoreInterrupted, subscribeInterrupted,
} from "./interruptions";
import { parseRecovery, workspaceRecovery, type AgentRecovery, type PaneRecovery } from "./workspaceRecovery";

function pane(agent: Partial<AgentRecovery> = {}, state?: Record<string, unknown>): PaneRecovery {
  return { agent: {
    launch: { agent: "claude", program: "claude", env: {}, args: [], wrapperArgs: [], forwardArgs: [] },
    cwd: "/app", sessionId: "s", draft: "", images: [], history: [], queued: [], usage: {},
    items: [{ id: "u", at: 50, kind: "user", text: "Fix it" }],
    activeWork: true,
    ...(state ? { runtime: { instanceId: "i", sequence: 1, adapter: {}, userInitiatedTurn: true, interrupted: false,
      state: { agent: "claude", ...state } } } : {}),
    ...agent,
  } as unknown as AgentRecovery };
}

const found = (value: PaneRecovery, live: string[] = []) =>
  [...findInterrupted([["a", value]], new Set(live), 99)];

test("only threads whose work was cut short count as interrupted", () => {
  expect(found(pane({}, { status: "working" }))).toEqual([["a", 50]]);
  expect(found(pane({}, { status: "waiting" }))).toEqual([["a", 50]]);
  // Providers without a runtime checkpoint still record that they were busy.
  expect(found(pane())).toEqual([["a", 50]]);
  // The reply was ready, but the build it was waiting on died with the app.
  expect(found(pane({}, { status: "idle", hasBackgroundProcess: true }))).toEqual([["a", 50]]);

  expect(found(pane({ activeWork: undefined }, { status: "idle" }))).toEqual([]);
  // An unfinished to-do list is not running work.
  expect(found(pane({}, { status: "idle", runtimeTasks: [{ id: "1", kind: "task", status: "pending" }] }))).toEqual([]);
  expect(found(pane({ items: [] }, { status: "working" }))).toEqual([]);
  expect(found({ cwd: "/app" })).toEqual([]);
  // The page reloaded around an agent that is still going.
  expect(found(pane({}, { status: "working" }), ["a"])).toEqual([]);
});

test("a mark survives another restart and ends when the thread is answered", () => {
  let changes = 0;
  const stop = subscribeInterrupted(() => { changes++; });
  try {
    workspaceRecovery.update("mark-a", pane({}, { status: "working" }));
    workspaceRecovery.update("mark-b", pane({}, { status: "working" }));
    markInterrupted(new Map([["mark-a", 50], ["mark-b", 60]]));
    expect([...getInterrupted()]).toEqual([["mark-a", 50], ["mark-b", 60]]);

    const saved = parseRecovery(JSON.stringify({ version: 1, savedAt: 1,
      panes: { "mark-a": workspaceRecovery.get("mark-a"), broken: { ...pane(), interruptedAt: "soon" } } }));
    expect(saved.panes["mark-a"].interruptedAt).toBe(50);
    expect(saved.panes.broken.interruptedAt).toBeNull();

    clearInterrupted("mark-a");
    expect(changes).toBe(2);
    restoreInterrupted(["mark-a", "mark-b", "closed"]);
    expect([...getInterrupted().keys()]).toEqual(["mark-b"]);

    // Closing a thread must not bring its record back.
    workspaceRecovery.remove("mark-b");
    clearInterrupted("mark-b");
    expect(workspaceRecovery.get("mark-b")).toBeUndefined();
    expect(getInterrupted().size).toBe(0);
  } finally {
    stop();
    workspaceRecovery.remove("mark-a");
    workspaceRecovery.remove("mark-b");
    restoreInterrupted([]);
  }
});
