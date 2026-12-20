import { test, expect } from "bun:test";
import { hasNoDraft, parseThreadActivity, trackThreads, unusedTabs, unusedThreadDays } from "./unusedThreads";
import type { Tab } from "./types";

const DAY = 24 * 60 * 60_000;

function tab(id: string, terms: string[], pinned = false): Tab {
  const nodes = terms.map(term => ({ kind: "leaf" as const, id: "p-" + term, term }));
  const root = nodes.length === 1 ? nodes[0]
    : { kind: "split" as const, id: "s-" + id, dir: "row" as const, children: nodes, sizes: nodes.map(() => 1 / nodes.length) };
  return { id, title: id, root, activeLeaf: nodes[0].id, project: null, pinned };
}

test("new threads start their idle clock and closed ones drop out", () => {
  const start = trackThreads(new Map([["gone", 5]]), ["a", "b"], 100);
  expect(start).toEqual(new Map([["a", 100], ["b", 100]]));
  expect(trackThreads(start, ["a", "b"], 200)).toBe(start);
  expect(trackThreads(start, ["a", "b"], 300, ["b"]).get("b")).toBe(300);
  expect(parseThreadActivity(JSON.stringify({ a: 7, b: "x", c: -1 }))).toEqual(new Map([["a", 7]]));
  expect(parseThreadActivity("broken").size).toBe(0);
});

test("only unpinned threads idle for the whole period close", () => {
  const now = 10 * DAY;
  const old = now - 3 * DAY;
  const activity = new Map([
    ["empty", old], ["used", old], ["recent", now - DAY], ["pinned", old], ["inbox", old],
    ["splitA", old], ["splitB", old], ["mixedA", old], ["mixedB", old],
  ]);
  const tabs = [
    tab("empty", ["empty"]), tab("used", ["used"]), tab("recent", ["recent"]),
    tab("pinned", ["pinned"], true), tab("inbox", ["inbox"]),
    tab("split", ["splitA", "splitB"]), tab("mixed", ["mixedA", "mixedB"]), tab("unknown", ["unknown"]),
  ];
  const closing = unusedTabs(tabs, {
    activity, now, days: 3, keep: new Set(["inbox"]),
    idle: term => term !== "used" && term !== "mixedB",
  });
  expect(closing.map(t => t.id)).toEqual(["empty", "split"]);
});

test("a shell with an unsent draft is not idle", () => {
  expect(hasNoDraft({ draft: "  " })).toBe(true);
  expect(hasNoDraft({})).toBe(true);
  expect(hasNoDraft({ draft: "bun test" })).toBe(false);
});

test("unused thread days are clamped", () => {
  expect(unusedThreadDays(undefined)).toBe(3);
  expect(unusedThreadDays(0)).toBe(1);
  expect(unusedThreadDays(500)).toBe(90);
  expect(unusedThreadDays(4.4)).toBe(4);
});
