import { describe, expect, test } from "bun:test";
import { triggerScheduledSends, type ScheduledSend } from "./scheduledSend";
import {
  createRecoveryStore, parseRecovery, recoverySaveDelay,
  RECOVERY_SAVE_INTERVAL_MS, RECOVERY_SAVE_MAX_INTERVAL_MS,
  type RecoverySnapshot,
} from "./workspaceRecovery";

function recoveryHarness() {
  const pending = new Set<() => void>();
  const writes: string[] = [];
  let scheduled = 0;
  const store = createRecoveryStore(
    () => null,
    (snapshot) => { writes.push(snapshot.raw()); },
    (save) => {
      scheduled++;
      pending.add(save);
      return () => { pending.delete(save); };
    },
  );
  return {
    store, writes, pending,
    get scheduled() { return scheduled; },
    tick: () => { for (const save of [...pending]) save(); },
  };
}

describe("workspace crash recovery", () => {
  test("saves drafts and absolute deadlines without needing an exit event", () => {
    const { store: first, writes, tick } = recoveryHarness();
    first.update("claude-pane", { cwd: "H:/project", draft: "Unsent\nwork", timed: { at: 1234 } });
    first.update("other-pane", { scheduled: { targetTermId: "claude-pane", targetLabel: "Claude" } });
    tick();
    const restarted = createRecoveryStore(() => writes.at(-1) ?? null, () => {});
    expect(restarted.get("claude-pane")).toMatchObject({
      cwd: "H:/project", draft: "Unsent\nwork", timed: { at: 1234 },
    });
    expect(restarted.get("other-pane")?.scheduled).toEqual({ targetTermId: "claude-pane", targetLabel: "Claude" });
  });

  test("closing one pane removes its recovery and dependent completion schedules", () => {
    let disk: string | null = null;
    const store = createRecoveryStore(() => disk, (snapshot) => { disk = snapshot.raw(); });
    store.update("a", { draft: "keep", timed: { at: 5000 } });
    store.update("b", { draft: "closed" });
    store.update("a", { scheduled: { targetTermId: "b", targetLabel: "Other agent" } });
    store.flush();
    store.remove("b");
    store.flush();
    expect(parseRecovery(disk).panes.b).toBeUndefined();
    expect(parseRecovery(disk).panes.a).toMatchObject({ draft: "keep", timed: { at: 5000 }, scheduled: null });
  });

  test("restores group progress and cancels only when an unfinished target disappears", () => {
    const { store, writes, tick } = recoveryHarness();
    const targets = ["a", "b", "c"].map(id => ({ targetTermId: id, targetLabel: id }));
    const waiting = triggerScheduledSends(new Map<string, ScheduledSend>([["source", { targets }]]), "b");
    store.update("source", { scheduled: waiting.get("source") });
    store.remove("b");
    tick();
    const restarted = createRecoveryStore(() => writes.at(-1)!, () => {});
    const remaining = restarted.get("source")?.scheduled;
    expect(remaining).toEqual({ targets: [targets[0], targets[2]] });
    const resumed = triggerScheduledSends(new Map([["source", remaining!]]), "c");
    expect(resumed.get("source")?.triggered).toBeFalsy();
    expect(triggerScheduledSends(resumed, "a").get("source")?.triggered).toBeTrue();
    restarted.remove("c");
    expect(restarted.get("source")?.scheduled).toBeNull();
    store.prune(["source", "a"]);
    expect(store.get("source")?.scheduled).toBeNull();
  });

  test("rejects malformed groups instead of sending before every target finishes", () => {
    const a = { targetTermId: "a", targetLabel: "A" };
    const b = { targetTermId: "b", targetLabel: "B" };
    for (const scheduled of [{ targets: [] }, { targets: [a, null] }, { targets: [a, a] },
      { targets: [a, b], triggered: true }, { targets: [a, { targetTermId: "b" }] }]) {
      const saved = JSON.stringify({ version: 1, panes: { source: { scheduled } } });
      expect(parseRecovery(saved).panes.source.scheduled).toBeNull();
    }
  });

  test("shutdown cleanup cannot erase the last live snapshot", () => {
    let disk: string | null = null;
    const store = createRecoveryStore(() => disk, (snapshot) => { disk = snapshot.raw(); });
    store.update("a", { draft: "recover me" });
    store.freeze();
    const saved = disk;
    expect(parseRecovery(saved).panes.a?.draft).toBe("recover me");
    store.update("a", { draft: "" });
    store.remove("a");
    store.prune([]);
    expect(disk).toBe(saved);
  });

  test("typing and simultaneous agent checkpoints share one bounded save", () => {
    const harness = recoveryHarness();
    const { store, writes, pending, tick } = harness;
    for (let edit = 0; edit < 100; edit++) {
      store.update(`pane-${edit % 24}`, { draft: `draft-${edit}` });
      expect(store.get(`pane-${edit % 24}`)?.draft).toBe(`draft-${edit}`);
      expect(pending.size).toBe(1);
    }
    expect(writes).toHaveLength(0);
    expect(harness.scheduled).toBe(1);
    tick();
    expect(writes).toHaveLength(1);
    expect(pending.size).toBe(0);
    expect(Object.keys(parseRecovery(writes[0]).panes)).toHaveLength(24);
    expect(parseRecovery(writes[0]).panes["pane-3"]?.draft).toBe("draft-99");
    store.update("pane-3", { draft: "still typing" });
    tick();
    expect(writes).toHaveLength(2);
    expect(parseRecovery(writes[1]).savedAt).toBeGreaterThan(parseRecovery(writes[0]).savedAt);
  });

  test("unchanged background histories are not serialized again", () => {
    const { store, writes, tick } = recoveryHarness();
    let visits = 0;
    const history = Object.assign(["previous command"], {
      toJSON: () => { visits++; return ["previous command"]; },
    });
    store.update('background-"quoted"', { history });
    store.update("active", { draft: "first" });
    tick();
    store.update("active", { draft: "second" });
    tick();
    expect(visits).toBe(1);
    expect(parseRecovery(writes[1]).panes['background-"quoted"']?.history).toEqual(["previous command"]);
    store.update('background-"quoted"', { history: ["new command"] });
    tick();
    expect(parseRecovery(writes[2]).panes['background-"quoted"']?.history).toEqual(["new command"]);
  });

  test("pruning invalidates cached schedules and does not resurrect closed panes", () => {
    const { store, writes, tick } = recoveryHarness();
    store.update("a", { scheduled: { targetTermId: "b", targetLabel: "B" } });
    store.update("b", { draft: "closed" });
    tick();
    store.prune(["a"]);
    tick();
    expect(parseRecovery(writes[1]).panes).toMatchObject({ a: { scheduled: null } });
    expect(parseRecovery(writes[1]).panes.b).toBeUndefined();
  });

  test("no-op updates and repeated flushes do not write the workspace", () => {
    const { store, writes, pending, tick } = recoveryHarness();
    store.update("a", { draft: "kept" });
    store.flush();
    expect(pending.size).toBe(0);
    store.update("a", { draft: "kept" });
    store.prune(["a"]);
    store.remove("absent");
    store.flush();
    tick();
    expect(writes).toHaveLength(1);
  });

  test("freeze flushes the pending draft and cancels the timer before cleanup", () => {
    const { store, writes, pending, tick } = recoveryHarness();
    store.update("shell-only", { draft: "last keystroke" });
    store.freeze();
    expect(pending.size).toBe(0);
    store.remove("shell-only");
    tick();
    expect(writes).toHaveLength(1);
    expect(parseRecovery(writes[0]).panes["shell-only"]?.draft).toBe("last keystroke");
  });

  test("a committed schedule is written without waiting for the next checkpoint", () => {
    const { store, writes, pending } = recoveryHarness();
    store.update("agent", { draft: "typing" });
    expect(writes).toHaveLength(0);
    const send = { at: Date.now() + 60_000, id: "m1", text: "later", destination: { kind: "shell" as const } };
    store.commit("agent", { timed: null, timedMessages: [send] });
    expect(pending.size).toBe(0);
    expect(writes).toHaveLength(1);
    const pane = parseRecovery(writes[0]).panes.agent;
    expect(pane?.timedMessages).toEqual([send]);
    expect(pane?.draft).toBe("typing");
  });

  test("large snapshots are checkpointed less often", () => {
    const delays: number[] = [];
    const pending = new Set<() => void>();
    const store = createRecoveryStore(() => null, () => {}, (save, delayMs) => {
      delays.push(delayMs);
      pending.add(save);
      return () => { pending.delete(save); };
    });
    const tick = () => { for (const save of [...pending]) save(); };
    store.update("a", { draft: "small" });
    tick();
    store.update("a", { draft: "x".repeat(4_000_000) });
    tick();
    store.update("a", { draft: "y".repeat(4_000_000) });
    expect(delays[0]).toBe(RECOVERY_SAVE_INTERVAL_MS);
    expect(delays[1]).toBe(RECOVERY_SAVE_INTERVAL_MS);
    expect(delays[2]).toBeGreaterThan(1_500);
    expect(recoverySaveDelay(1_000_000_000)).toBe(RECOVERY_SAVE_MAX_INTERVAL_MS);
    // An explicit flush, as on shutdown, never waits for the timer.
    let disk = "";
    const urgent = createRecoveryStore(() => null, (snapshot) => { disk = snapshot.raw(); }, () => () => {});
    urgent.update("a", { draft: "now" });
    urgent.flush();
    expect(parseRecovery(disk).panes.a?.draft).toBe("now");
  });

  test("a checkpoint serializes and names only the panes that changed", () => {
    const stored = JSON.stringify({ version: 1, savedAt: 5, panes: {
      idle: { draft: "x".repeat(2_000) }, busy: { draft: "old" }, closing: { draft: "bye" },
    } });
    const snapshots: RecoverySnapshot[] = [];
    const store = createRecoveryStore(() => stored, (snapshot) => { snapshots.push(snapshot); }, () => () => {});
    store.get("busy");
    const stringify = JSON.stringify;
    const serialized: unknown[] = [];
    JSON.stringify = ((value: unknown) => { serialized.push(value); return stringify(value); }) as typeof JSON.stringify;
    try {
      store.update("busy", { draft: "new" });
      store.flush();
      expect(snapshots[0].ids).toEqual(["idle", "busy", "closing"]);
      expect(snapshots[0].changed).toEqual(["busy"]);
      expect(stringify(parseRecovery(`{"version":1,"panes":{"busy":${snapshots[0].json("busy")}}}`).panes.busy.draft)).toBe('"new"');
      // The untouched transcripts were never walked.
      expect(serialized).toHaveLength(1);

      store.remove("closing");
      store.update("fresh", { draft: "hi" });
      store.flush();
      expect(snapshots[1].ids).toEqual(["idle", "busy", "fresh"]);
      expect(snapshots[1].changed).toEqual(["fresh"]);
      expect(snapshots[1].savedAt).toBeGreaterThan(snapshots[0].savedAt);
    } finally { JSON.stringify = stringify; }
    const whole = snapshots[1].raw();
    expect(snapshots[1].size).toBeGreaterThanOrEqual(whole.length);
    const panes = parseRecovery(whole).panes;
    expect(Object.keys(panes)).toEqual(["idle", "busy", "fresh"]);
    expect(panes.idle.draft).toBe("x".repeat(2_000));
    expect(panes.busy.draft).toBe("new");
    expect(panes.fresh.draft).toBe("hi");
  });

  test("invalid recovery data does not prevent startup", () => {
    expect(parseRecovery("invalid").panes).toEqual({});
    expect(parseRecovery('{"version":2,"panes":{}}').panes).toEqual({});
    const saved = parseRecovery(JSON.stringify({ version: 1, panes: {
      valid: { draft: "kept", timed: { at: "tomorrow" }, agent: { launch: {} } }, invalid: null,
    } }));
    expect(saved.panes.valid).toMatchObject({ draft: "kept", timed: null, agent: null });
    expect(saved.panes.invalid).toBeUndefined();
  });
});

test("recovers independent messages alongside a terminal draft", () => {
  const { store, writes, tick } = recoveryHarness();
  const messages = [
    { id: "one", at: 1000, text: "Saved terminal draft", source: "terminal" as const },
    { id: "two", at: 2000, text: "Custom message", source: "custom" as const },
  ];
  store.update("pane", { draft: "Still writing", timedMessages: messages });
  tick();
  const recovered = parseRecovery(writes.at(-1)!).panes.pane;
  expect(recovered.timedMessages).toEqual(messages);
  expect(recovered.draft).toBe("Still writing");
});

test("restores large and unlimited repeat counts without treating null as unlimited", () => {
  const messages = [10_000, "unlimited", null].map((remaining, index) => ({
    id: String(index), at: 1000, text: "Continue",
    repeat: { minutes: 5, remaining, agent: "codex", sessionId: "original" },
  }));
  const recovered = parseRecovery(JSON.stringify({ version: 1, panes: { pane: { timedMessages: messages } } }));
  expect(recovered.panes.pane.timedMessages).toEqual(messages.slice(0, 2));
});

test("keeps a legacy live draft when persisted alongside new messages", () => {
  const recovered = parseRecovery(JSON.stringify({ version: 1, panes: {
    pane: { timedMessages: [
      { id: "legacy", at: 1000 },
      { id: "new", at: 2000, text: "Independent" },
    ] },
  } }));
  expect(recovered.panes.pane.timedMessages).toEqual([
    { id: "legacy", at: 1000 }, { id: "new", at: 2000, text: "Independent" },
  ]);
});

test("legacy agent timers and completion triggers keep their recipient even if it fails to restore", () => {
  const pane = parseRecovery(JSON.stringify({ version: 1, panes: {
    saved: {
      agent: {
        launch: { agent: "codex", program: "codex", args: [], wrapperArgs: [], forwardArgs: [], env: {} },
        cwd: "/project", sessionId: "original", history: [], items: [], images: [], queued: [], draft: "", usage: {},
      },
      timedMessages: [{ id: "one", at: 42, text: "Continue" }],
      timed: { at: 21 },
      scheduled: { targetTermId: "target", targetLabel: "Claude", triggered: true },
    },
  } })).panes.saved;
  const destination = { kind: "agent", agent: "codex", sessionId: "original" };
  expect(pane.timedMessages?.[0].destination).toEqual(destination);
  expect(pane.timed?.destination).toEqual(destination);
  expect(pane.scheduled?.destination).toEqual(destination);
});

test("restored remote triggers own their payload independently of any local draft", () => {
  const scheduled = {
    targetTermId: "remote", targetLabel: "Claude", triggered: true,
    destination: { kind: "agent", agent: "codex", sessionId: "old" },
    payload: { text: "From mobile", images: [] },
  };
  const panes = parseRecovery(JSON.stringify({ version: 1, panes: {
    saved: { scheduled, draft: "Local" },
    invalid: { scheduled: { ...scheduled, payload: { text: 12, images: [] } } },
    invalidImage: { scheduled: { ...scheduled, payload: { text: "", images: [{}] } } },
    invalidTrigger: { scheduled: { ...scheduled, triggered: "false" } },
  } })).panes;
  expect(panes.saved.scheduled).toEqual(scheduled);
  expect(panes.saved.draft).toBe("Local");
  expect(panes.invalid.scheduled).toBeNull();
  expect(panes.invalidImage.scheduled).toBeNull();
  expect(panes.invalidTrigger.scheduled).toBeNull();
});
