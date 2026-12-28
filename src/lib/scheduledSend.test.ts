import { describe, expect, test } from "bun:test";
import {
  completionLabel, completionTargets, deliverDueMessageQueues, deliverTriggeredSends, matchesRepeatDestination,
  matchesScheduleDestination, nextDeliverableAt, scheduleDestination, schedulePaused, triggerScheduledSends, validRepeat, type ScheduledSend,
} from "./scheduledSend";

describe("independent scheduled messages", () => {
  test("delivers multiple messages in time order without consuming future messages", () => {
    const sent: string[] = [];
    const queues = new Map([["pane", [
      { id: "later", at: 9000, text: "Later" },
      { id: "second", at: 2000, text: "Second" },
      { id: "first", at: 1000, text: "First" },
    ]]]);
    const remaining = deliverDueMessageQueues(queues, 5000, (_, send) => {
      sent.push(send.text!);
      return true;
    });
    expect(sent).toEqual(["First", "Second"]);
    expect(remaining.get("pane")?.map(send => send.id)).toEqual(["later"]);
    expect(queues.get("pane")).toHaveLength(3);
  });

  test("retains a failed message and later messages while other terminals can send", () => {
    const queues = new Map([
      ["blocked", [{ at: 1000, text: "First" }, { at: 2000, text: "Second" }]],
      ["ready", [{ at: 1000, text: "Other terminal" }]],
    ]);
    const attempts: string[] = [];
    const remaining = deliverDueMessageQueues(queues, 5000, (id, send) => {
      attempts.push(send.text!);
      return id !== "blocked";
    });
    expect(attempts).toEqual(["First", "Other terminal"]);
    expect(remaining.get("blocked")).toHaveLength(2);
    expect(remaining.has("ready")).toBe(false);
    expect(deliverDueMessageQueues(remaining, 5000, () => true).size).toBe(0);
  });

  test("an overdue live-draft message with nothing to send leaves the queue and unblocks later ones", () => {
    const queues = new Map([["pane", [{ id: "draft", at: 1000 }, { id: "custom", at: 2000, text: "Next" }]]]);
    const sent: string[] = [];
    const remaining = deliverDueMessageQueues(queues, 5000, (_, send) => {
      if (send.text === undefined) return "discard";
      sent.push(send.text);
      return true;
    });
    expect(sent).toEqual(["Next"]);
    expect(remaining.has("pane")).toBe(false);
  });
});

describe("recurring agent messages", () => {
  const repeat = { agent: "claude", sessionId: "original", remaining: 2, minutes: 60 };
  const send = { id: "r", at: 20, text: "Continue", repeat };
  test("one delivery after sleep, then a full interval and a finite stop", () => {
    const now = 28_800_000;
    const first = deliverDueMessageQueues(new Map([["p", [send]]]), now, () => true);
    expect(first.get("p")).toEqual([{ ...send, at: now + 3_600_000, repeat: { ...repeat, remaining: 1 } }]);
    expect(deliverDueMessageQueues(first, now + 1, () => true)).toEqual(first);
    expect(deliverDueMessageQueues(first, now + 3_600_000, () => true).size).toBe(0);
    expect(repeat.remaining).toBe(2);
  });

  test("a series cannot reach a shell, another agent or a different conversation", () => {
    expect(matchesRepeatDestination(send, null)).toBeFalse();
    expect(matchesRepeatDestination(send, { agent: "codex", sessionId: "original" })).toBeFalse();
    expect(matchesRepeatDestination(send, { agent: "claude", sessionId: "other" })).toBeFalse();
    expect(matchesRepeatDestination(send, { agent: "claude", sessionId: "original" })).toBeTrue();
    expect(matchesRepeatDestination({ at: 1 }, null)).toBeTrue();
    const queues = new Map([["p", [send, { at: 40, text: "Next" }]]]);
    expect(deliverDueMessageQueues(queues, 60, (_, entry) =>
      matchesRepeatDestination(entry, null) ? true : "paused").get("p")).toEqual([send]);
  });

  test("counts down large totals and keeps unlimited sends on the same interval", () => {
    for (const remaining of [25, 9_999, 10_000, Number.MAX_SAFE_INTEGER, "unlimited"] as const) {
      const entry = { ...send, repeat: { ...repeat, remaining } };
      expect(validRepeat(entry)).toBeTrue();
      const next = deliverDueMessageQueues(new Map([["p", [entry]]]), 50, () => true);
      expect(next.get("p")).toEqual([{
        ...send, at: 50 + 3_600_000,
        repeat: { ...repeat, remaining: remaining === "unlimited" ? remaining : remaining - 1 },
      }]);
    }
  });

  test("rejects empty and malformed schedules", () => {
    expect(validRepeat({ ...send, text: " " })).toBeFalse();
    for (const invalid of [{ remaining: Number.MAX_SAFE_INTEGER + 1 }, { remaining: Infinity },
      { remaining: 0 }, { remaining: 1.5 },
      { minutes: 1 }, { minutes: Infinity }, { sessionId: "" }]) {
      expect(validRepeat({ ...send, repeat: { ...repeat, ...invalid } })).toBeFalse();
    }
  });
});

describe("completion schedules", () => {
  const send = { targetTermId: "target", targetLabel: "Codex" };

  test("groups wait for every distinct target in any order and deliver only once", () => {
    const targets = ["a", "b", "c"].map(id => ({ targetTermId: id, targetLabel: id.toUpperCase() }));
    const destination = scheduleDestination({ agent: "codex", sessionId: "source" });
    let pending = new Map<string, ScheduledSend>([
      ["group", { targets, destination }], ["single", targets[1]],
    ]);
    const delivered: string[] = [];
    const finish = (id: string) => {
      pending = triggerScheduledSends(pending, id);
      deliverTriggeredSends(pending, false, () => true, source => {
        delivered.push(source);
        pending.delete(source);
      });
    };

    finish("b");
    expect(delivered).toEqual(["single"]);
    expect(completionLabel(pending.get("group")!)).toBe("2 agents");
    expect(completionTargets(pending.get("group")!)).toEqual([targets[0], targets[2]]);
    expect(triggerScheduledSends(pending, "b")).toBe(pending);
    finish("unrelated");
    finish("c");
    expect(completionLabel(pending.get("group")!)).toBe("A");
    expect(pending.get("group")?.destination).toEqual(destination);
    expect(delivered).toEqual(["single"]);
    finish("a");
    finish("a");
    expect(delivered).toEqual(["single", "group"]);
    expect(targets).toHaveLength(3);
  });

  test("a delayed retry does not fire another message scheduled after that completion", () => {
    let pending = triggerScheduledSends(new Map<string, ScheduledSend>([["first", send]]), "target");
    const attempts: string[] = [];
    const trySend = (ready: boolean, locked = false) => deliverTriggeredSends(pending, locked, id => {
      attempts.push(id);
      return ready;
    }, id => pending.delete(id));

    trySend(true, true);
    expect(attempts).toEqual([]);
    trySend(false);
    expect(pending.get("first")?.triggered).toBeTrue();
    pending.set("later", send);
    trySend(true);
    expect(attempts).toEqual(["first", "first"]);
    expect([...pending.keys()]).toEqual(["later"]);
    expect(triggerScheduledSends(pending, "unrelated")).toBe(pending);
    pending = triggerScheduledSends(pending, "target");
    trySend(true);
    expect(attempts).toEqual(["first", "first", "later"]);
    expect(pending.size).toBe(0);
  });

  test("a triggered draft schedule with nothing to send is removed instead of retrying forever", () => {
    const pending = triggerScheduledSends(new Map<string, ScheduledSend>([["first", send]]), "target");
    const retry = deliverTriggeredSends(pending, false, () => "discard", id => pending.delete(id));
    expect(retry).toBeFalse();
    expect(pending.size).toBe(0);
  });

  test("a paused trigger sleeps until its original conversation returns, then runs once", () => {
    const original = { agent: "codex", sessionId: "original" };
    const trigger = { ...send, triggered: true, destination: scheduleDestination(original) };
    const pending = new Map([["source", trigger]]);
    const delivered: string[] = [];
    const retry = (session: typeof original | null, ready = true) =>
      deliverTriggeredSends(pending, false, (_, scheduled) =>
        matchesScheduleDestination(scheduled, session) ? ready : "paused", id => {
          delivered.push(id);
          pending.delete(id);
        });

    expect(retry({ ...original, sessionId: "other" })).toBeFalse();
    expect(retry(null)).toBeFalse();
    expect(delivered).toEqual([]);
    expect(pending.size).toBe(1);
    expect(retry(original, false)).toBeTrue();
    expect(retry(original)).toBeFalse();
    expect(retry(original)).toBeFalse();
    expect(delivered).toEqual(["source"]);
  });

  test("agent prompts cannot leak into a shell, another provider or a new conversation", () => {
    const conversation = { agent: "codex", sessionId: "original" };
    const destination = scheduleDestination(conversation);
    for (const message of [{ ...send, destination }, { at: 10, text: "Follow up", destination }]) {
      expect(matchesScheduleDestination(message, null)).toBeFalse();
      expect(matchesScheduleDestination(message, null, "codex")).toBeFalse();
      expect(matchesScheduleDestination(message, { ...conversation, agent: "claude" })).toBeFalse();
      expect(matchesScheduleDestination(message, { ...conversation, sessionId: "other" })).toBeFalse();
      expect(matchesScheduleDestination(message, conversation)).toBeTrue();
    }
    const fresh = { ...send, destination: scheduleDestination({ agent: "codex", sessionId: null }) };
    expect(matchesScheduleDestination(fresh, conversation)).toBeTrue();
    expect(matchesScheduleDestination(fresh, null)).toBeFalse();
  });

  test("raw CLI and shell schedules stay on the right surface", () => {
    const cli = { ...send, destination: scheduleDestination(null, "claude") };
    const shell = { at: 10, text: "echo done", destination: scheduleDestination(null) };
    expect(matchesScheduleDestination(cli, null, "claude")).toBeTrue();
    expect(matchesScheduleDestination(cli, null)).toBeFalse();
    expect(matchesScheduleDestination(cli, null, "codex")).toBeFalse();
    expect(matchesScheduleDestination(shell, null)).toBeTrue();
    expect(matchesScheduleDestination(shell, { agent: "claude", sessionId: null })).toBeFalse();
    expect(matchesScheduleDestination(shell, null, "claude")).toBeFalse();
    expect(matchesScheduleDestination({ at: 10, text: "No surviving destination" }, null)).toBeFalse();
    expect(matchesScheduleDestination({ at: 10 }, null)).toBeTrue();
  });
});

describe("paused schedules", () => {
  const original = { agent: "claude", sessionId: "one" };
  const other = { agent: "claude", sessionId: "two" };
  const destination = { kind: "agent" as const, ...original };

  test("a message for another conversation is not the next one to send", () => {
    const messages = [{ at: 1000, text: "Paused", destination }, { at: 2000, text: "Here", destination: { kind: "agent" as const, ...other } }];
    expect(schedulePaused(messages[0], other)).toBeTrue();
    expect(nextDeliverableAt(messages, other)).toBe(2000);
    expect(nextDeliverableAt(messages, original)).toBe(1000);
  });

  test("an unknown recipient is never treated as paused", () => {
    expect(schedulePaused({ at: 1000, text: "Hi", destination }, null)).toBeFalse();
    expect(nextDeliverableAt([{ at: 1000, text: "Hi", destination }], undefined)).toBe(1000);
    expect(nextDeliverableAt(undefined, original)).toBeNull();
  });
});
