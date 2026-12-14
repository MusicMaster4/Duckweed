import { describe, expect, test } from "bun:test";
import { deliverDueSends, deliverDueMessageQueues, matchesRepeatDestination, validRepeat } from "./scheduledSend";

describe("recovered timed messages", () => {
  test("sends an overdue message after restart and keeps future messages", () => {
    const sent: string[] = [];
    const pending = new Map([["overdue", { at: 1000 }], ["future", { at: 10000 }]]);
    const remaining = deliverDueSends(pending, 5000, (id) => { sent.push(id); return true; });
    expect(sent).toEqual(["overdue"]);
    expect([...remaining.keys()]).toEqual(["future"]);
    deliverDueSends(remaining, 5000, (id) => { sent.push(id); return true; });
    expect(sent).toEqual(["overdue"]);
  });

  test("keeps overdue drafts while an agent is starting, loading history, or failed", () => {
    const pending = new Map([["agent", { at: 1000 }]]);
    for (const now of [1000, 5000, 10000]) {
      expect(deliverDueSends(pending, now, () => false)).toEqual(pending);
    }
    expect(deliverDueSends(pending, 20000, () => true).size).toBe(0);
  });
});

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

  test("rejects unbounded, empty and malformed schedules", () => {
    expect(validRepeat({ ...send, text: " " })).toBeFalse();
    for (const invalid of [{ remaining: 25 }, { remaining: 0 }, { remaining: 1.5 },
      { minutes: 1 }, { minutes: Infinity }, { sessionId: "" }]) {
      expect(validRepeat({ ...send, repeat: { ...repeat, ...invalid } })).toBeFalse();
    }
  });
});
