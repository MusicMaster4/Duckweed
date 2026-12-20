import { describe, expect, test } from "bun:test";
import { createStatistics, NO_MODEL } from "./statistics";

const day = new Date(2026, 11, 20, 12);
const midnight = new Date(2026, 11, 20).getTime();

describe("local workspace statistics", () => {
  test("splits focus at local midnight and skips clock jumps and system sleep", () => {
    const store = createStatistics(null, day);
    store.focus(midnight - 650, midnight + 350);
    store.focus(midnight, midnight + 90_000);
    store.focus(midnight, midnight - 500);
    const days = store.range(7, day);
    expect(days.map(d => d.focusedMs)).toEqual([0, 0, 0, 0, 0, 650, 350]);
    expect(days.at(-1)?.date).toBe("2026-12-20");
    expect(store.checkpoint()).not.toBeNull();
    expect(store.checkpoint()).toBeNull();
  });

  test("restores pending model detection without counting a second opening", () => {
    const initial = createStatistics(null, day);
    initial.opened("tab", null, new Date(midnight - 100));
    initial.opened("other", "gpt-5.6", day);
    const store = createStatistics(initial.checkpoint(), day);
    expect(store.awaitingModel("tab")).toBe(true);
    store.resolveModel("tab", "  opus ");
    store.resolveModel("tab", "another");
    const days = store.range(2, day);
    expect(days.map(d => d.threads)).toEqual([1, 1]);
    expect(days[0].models).toEqual({ opus: 1 });
    expect(days[1].models).toEqual({ "gpt-5.6": 1 });
    expect(store.awaitingModel("tab")).toBe(false);
  });

  test("closed terminals keep their count but drop the pending ID", () => {
    const store = createStatistics(null, day);
    store.opened("gone", null, day);
    store.removeClosed(new Set());
    expect(store.checkpoint()).not.toContain("gone");
    store.resolveModel("gone", "another");
    expect(store.range(1, day)[0].models).toEqual({ [NO_MODEL]: 1 });
  });

  test("expires old days and pending IDs, and ignores corrupt counters", () => {
    const store = createStatistics("bad data", day);
    store.opened("old", null, day);
    const later = new Date(2027, 0, 19);
    expect(store.range(30, later).every(d => d.threads === 0)).toBe(true);
    expect(store.awaitingModel("old")).toBe(false);
    const damaged = createStatistics(JSON.stringify({ days: [
      { date: "2026-12-20", focusedMs: -123, models: { invalid: -1, valid: 3, text: "42" } },
    ] }), day);
    expect(damaged.range(1, day)[0]).toMatchObject({ threads: 3, focusedMs: 0 });
  });
});
