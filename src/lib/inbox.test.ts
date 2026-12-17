import { test, expect } from "bun:test";
import {
  inboxNavigation, inboxRows, inboxRowsToSave, inboxTransition, nextInboxThread,
  inboxReviewMinutes, restoreInbox, reviewRemaining, reviewWindow, stepInboxMinutes, updateReviews,
  type InboxProcess,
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
    id, root: { kind: "leaf", id, term: id }, title: id, activeLeaf: id, project: null,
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

test("replies advance only to unopened rows and wrap only within the Inbox", () => {
  const unread = new Set(["a", "c"]);
  const none = new Set<string>();
  expect(nextInboxThread(["a", "b", "c"], "b", unread, none)).toBe("c");
  expect(nextInboxThread(["c", "a", "b"], "b", unread, none)).toBe("c");
  expect(nextInboxThread(["a", "b"], "b", unread, none)).toBe("a");
  expect(nextInboxThread(["b"], "b", unread, none)).toBeUndefined();
  expect(nextInboxThread(["a", "c"], "b", unread, none)).toBeUndefined();
  expect(nextInboxThread(["a", "b", "c"], "b", unread, none, ["new", "a"])).toBe("a");
  expect(nextInboxThread(["a", "b", "c"], "b", unread, none, ["new"])).toBeUndefined();
});

test("replies skip read rows and rows marked unread by hand", () => {
  const order = ["a", "b", "c", "d"];
  // "c" was opened already, so the reply lands on "d".
  expect(nextInboxThread(order, "b", new Set(["a", "d"]), new Set())).toBe("d");
  // "d" was marked unread by hand, so the reply wraps to "a".
  expect(nextInboxThread(order, "b", new Set(["a", "d"]), new Set(["d"]))).toBe("a");
  // Only opened or hand-marked rows remain: start a new thread instead.
  expect(nextInboxThread(order, "b", new Set(["a"]), new Set(["a"]))).toBeUndefined();
  expect(nextInboxThread(order, "b", new Set(), new Set())).toBeUndefined();
});

test("marks by hand survive a reload only while the row is still unread", () => {
  const state = restoreInbox(null, [], 0);
  state.unread.add("marked");
  state.marked.add("marked");
  state.marked.add("stale");
  state.completionSeqs.set("stale", 3);
  const raw = JSON.stringify({ rows: inboxRowsToSave(["marked", "stale"], state, 1000) });
  const restored = restoreInbox(raw, ["marked", "stale"], 2000);
  expect([...restored.marked]).toEqual(["marked"]);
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

test("the Inbox review window follows the configured length", () => {
  const span = 10 * 60_000;
  const away = updateReviews(new Map([["a", Infinity]]), null, 1000, span);
  expect(away.get("a")).toBe(1000 + span);
  // Shortening the setting also shortens clocks that are already running.
  const long = new Map([["a", 1000 + reviewWindow], ["b", Infinity]]);
  const shorter = updateReviews(long, "b", 1000, span);
  expect(shorter.get("a")).toBe(1000 + span);
  expect(shorter.get("b")).toBe(Infinity);
  const raw = JSON.stringify({ rows: [{ term: "a", unread: false, reviewUntil: 1000 + reviewWindow }] });
  expect(restoreInbox(raw, ["a"], 1000, span).reviews.get("a")).toBe(1000 + span);
});

test("the Inbox timer drains from full to empty", () => {
  const span = 30 * 60_000;
  expect(reviewRemaining(Infinity, 0, span)).toBe(1);
  expect(reviewRemaining(span, 0, span)).toBe(1);
  expect(reviewRemaining(span, span / 2, span)).toBe(0.5);
  expect(reviewRemaining(span, span * 2, span)).toBe(0);
  expect(reviewRemaining(span * 3, 0, span)).toBe(1);
});

test("Inbox minutes are clamped and step through common durations", () => {
  expect(inboxReviewMinutes(undefined)).toBe(30);
  expect(inboxReviewMinutes(1)).toBe(5);
  expect(inboxReviewMinutes(99_999)).toBe(1440);
  expect(stepInboxMinutes(30, 1)).toBe(45);
  expect(stepInboxMinutes(30, -1)).toBe(20);
  expect(stepInboxMinutes(5, -1)).toBe(5);
  expect(stepInboxMinutes(1440, 1)).toBe(1440);
  expect(stepInboxMinutes(37, 1)).toBe(45);
});

test("a read background wait holds only its own review, even across expiry and a settings change", () => {
  const jobs = new Set(["render"]);
  const reviews = new Map([["render", Infinity], ["other", Infinity]]);
  const away = updateReviews(reviews, null, 1000, reviewWindow, jobs);
  expect(away.get("render")).toBe(Infinity);
  expect(away.get("other")).toBe(1000 + reviewWindow);
  const later = 1000 + 3 * reviewWindow;
  const held = updateReviews(away, null, later, 300_000, jobs);
  expect(held).toEqual(new Map([["render", Infinity]]));
  expect(updateReviews(new Map([["render", 2000]]), null, later, 300_000, jobs)).toEqual(held);
  const released = updateReviews(held, null, later, 300_000);
  expect(released.get("render")).toBe(later + 300_000);
  expect(updateReviews(released, null, later + 300_000).size).toBe(0);

  const row = { status: "idle", backgroundWait: true, unread: false, reviewed: false } as Thread;
  expect(inFilter(row, "Running")).toBeTrue();
  expect(inFilter(row, "Inbox")).toBeFalse();
  expect(inFilter({ ...row, unread: true }, "Inbox")).toBeFalse();
  expect(inFilter(row, "Inbox", true)).toBeTrue();
  expect(inFilter(row, "Running", true)).toBeFalse();
  expect(inFilter({ ...row, status: "waiting" } as Thread, "Inbox")).toBeTrue();
  expect(inFilter({ ...row, status: "waiting" } as Thread, "Running")).toBeFalse();
  const resumed = { ...row, status: "working", reviewed: true, unread: true } as Thread;
  expect(inFilter(resumed, "Running")).toBeTrue();
  expect(inFilter(resumed, "Inbox")).toBeFalse();
});
