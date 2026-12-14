import { test, expect } from "bun:test";
import {
  inboxNavigation, inboxRows, inboxRowsToSave, inboxTransition, nextInboxThread,
  restoreInbox, reviewWindow, updateReviews, type InboxProcess,
} from "./inbox";
import { inFilter, type Thread } from "./threads";
import type { Tab } from "./types";

const running: InboxProcess = {
  busy: true, exited: false, agent: "claude", agentUi: true,
  completionSeq: 1, completionStartedAt: null, processStartedAt: null, needsAttention: false,
};

test("every real turn end enters Inbox even with its pane open, once per completion", () => {
  const done = { ...running, busy: false, completionSeq: 2 };
  expect(inboxTransition(running, done, false, false)).toBe("completed");
  expect(inboxTransition(done, done, false, false)).toBe("none");
  expect(inboxTransition(done, { ...done, completionSeq: 3 }, false, false)).toBe("completed");
  expect(inboxTransition(running, { ...running, busy: false }, false, false)).toBe("none");
});

test("approval requests clear when work resumes without swallowing a subsequent answer or failure", () => {
  const blocked = { ...running, completionSeq: 2, needsAttention: true };
  const resumed = { ...blocked, needsAttention: false };
  expect(inboxTransition(running, blocked, false, false)).toBe("completed");
  expect(inboxTransition(running, blocked, true, false)).toBe("none");
  expect(inboxTransition(blocked, resumed, false, true)).toBe("resolved");
  expect(inboxTransition(blocked, resumed, false, false)).toBe("none");
  expect(inboxTransition(blocked, { ...resumed, completionSeq: 3 }, false, true)).toBe("completed");
  const failed = { ...blocked, exited: true };
  expect(inboxTransition(blocked, failed, false, true)).toBe("completed");
  expect(inboxTransition(failed, resumed, false, true)).toBe("resolved");
  expect(inFilter({ status: "error", reviewed: false, unread: false } as Thread, "Inbox")).toBe(true);
});

test("number shortcuts, cycling and close use the same visible Inbox, even when empty", () => {
  const tabs = ["a", "b", "c"].map(id => ({
    id, root: { kind: "leaf", id, term: id }, title: id, activeLeaf: id, project: null, zoomedLeaf: null,
  } as Tab));
  expect(inboxNavigation(tabs, null)).toBe(tabs);
  expect(inboxNavigation(tabs, ["c", "gone", "a"])).toEqual([tabs[2], tabs[0]]);
  expect(inboxNavigation(tabs, [])).toEqual([]);
});

test("acknowledging an item clears unread without removing it from Inbox", () => {
  const row = { status: "idle", unread: false, reviewed: true } as Thread;
  expect(inFilter(row, "Inbox")).toBe(true);
  expect(inFilter({ ...row, reviewed: false }, "Inbox")).toBe(false);
  expect(inFilter({ ...row, reviewed: false, status: "waiting" }, "Inbox")).toBe(true);
});

test("each read thread gets 30 minutes from departure, including after reopening", () => {
  const first = new Map([["a", Infinity]]);
  expect(updateReviews(first, "a", 99_000_000)).toBe(first);
  const away = updateReviews(first, null, 1200);
  expect(away.get("a")).toBe(1200 + 30 * 60_000);
  expect(updateReviews(away, "b", 1199 + reviewWindow)).toBe(away);
  expect(updateReviews(away, "b", 1200 + reviewWindow).size).toBe(0);
  const back = updateReviews(away, "a", 1500);
  expect(back.get("a")).toBe(Infinity);
  expect(updateReviews(back, "b", 2600).get("a")).toBe(2600 + reviewWindow);
});

test("arrivals preserve the reader's place regardless of tab creation order", () => {
  const rows = ["old", "reading", "new"].map(term => ({ term }));
  const updated = inboxRows(["gone", "reading"], rows);
  expect(updated.map(row => row.term)).toEqual(["reading", "old", "new"]);
  expect(updated[0]).toBe(rows[1]);
});

test("replies advance through visible unread rows first and wrap only within the Inbox", () => {
  const read = new Map([["a", 1000], ["b", Infinity]]);
  expect(nextInboxThread(["a", "b", "c"], "b", read)).toBe("c");
  expect(nextInboxThread(["c", "a", "b"], "b", read)).toBe("c");
  expect(nextInboxThread(["a", "b"], "b", read)).toBe("a");
  expect(nextInboxThread(["b"], "b", read)).toBeUndefined();
  expect(nextInboxThread(["a", "c"], "b", read)).toBeUndefined();
  expect(nextInboxThread(["a", "b", "c"], "b", read, ["new", "a"])).toBe("a");
  expect(nextInboxThread(["a", "b", "c"], "b", read, ["new"])).toBeUndefined();
});

test("reload retains unread and last-read sequences, pruning closed or unrelated terminals", () => {
  const state = restoreInbox(null, [], 0);
  state.unread.add("pending");
  state.unread.add("closed");
  state.completionSeqs.set("pending", 204);
  state.readSeqs.set("pending", 201);
  state.attention.add("pending");
  state.completionSeqs.set("read", 90);
  state.readSeqs.set("read", 90);
  const rows = inboxRowsToSave(["pending", "read", "empty"], state, 1000);
  expect(rows.map(row => row.term)).toEqual(["pending", "read"]);
  const raw = JSON.stringify({ rows });
  const restored = restoreInbox(raw, ["pending", "read"], 2000);
  expect([...restored.unread]).toEqual(["pending"]);
  expect(restored.readSeqs).toEqual(state.readSeqs);
  expect(restored.completionSeqs).toEqual(state.completionSeqs);
  expect(restored.attention.has("pending")).toBe(true);
  expect(restoreInbox(raw, ["read"], 2000).unread.size).toBe(0);
});

test("restart starts the active review clock at shutdown and never extends existing deadlines", () => {
  const terms = ["open", "away", "expired"];
  const reviews = new Map([["open", Infinity], ["away", 1200], ["expired", 900]]);
  const state = { ...restoreInbox(null, [], 0), reviews };
  const raw = JSON.stringify({ rows: inboxRowsToSave(terms, state, 1000) });
  const restored = restoreInbox(raw, terms, 1100);
  expect(restored.reviews).toEqual(new Map([["open", 1000 + reviewWindow], ["away", 1200]]));
  const checkpoint = JSON.stringify({ rows: inboxRowsToSave(terms, restored, 1110) });
  expect(restoreInbox(checkpoint, terms, 1201).reviews).toEqual(new Map([["open", 1000 + reviewWindow]]));
  expect(restoreInbox(checkpoint, terms, 1000 + reviewWindow).reviews.size).toBe(0);
});

test("invalid or contradictory receipts cannot acknowledge an unread completion", () => {
  expect(restoreInbox("invalid", ["a"], 20).unread.size).toBe(0);
  const restored = restoreInbox(JSON.stringify({ rows: [
    null, { term: "a", unread: true, seq: 23, read: 23, reviewUntil: 100 },
    { term: "b", unread: "yes", seq: -10, read: 3000 },
  ] }), ["a", "b"], 20);
  expect([...restored.unread]).toEqual(["a"]);
  expect(restored.reviews.size).toBe(0);
  expect(restored.readSeqs.size).toBe(0);
  expect(restored.completionSeqs.size).toBe(1);
});
