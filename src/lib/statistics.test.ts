import { describe, expect, test } from "bun:test";
import { createStatistics, NO_MODEL } from "./statistics";
import { activityColumns, breakdown, modelLab, reportedModel, summarizeActivity } from "./statisticsSummary";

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
    expect(days.at(-2)?.focusByHour[23]).toBe(650);
    expect(days.at(-1)?.focusByHour[0]).toBe(350);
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

  test("expires pending IDs while preserving older totals and ignoring corrupt counters", () => {
    const store = createStatistics("bad data", day);
    store.opened("old", null, day);
    const later = new Date(2027, 0, 19);
    expect(store.range(30, later).every(d => d.threads === 0)).toBe(true);
    expect(store.awaitingModel("old")).toBe(false);
    const restored = createStatistics(store.checkpoint(), later);
    expect(summarizeActivity(restored.range("all", later))).toMatchObject({ active: 1, threads: 1 });
    expect(restored.range("all", later).at(-1)?.date).toBe("2027-01-19");
    const damaged = createStatistics(JSON.stringify({ days: [
      { date: "2026-02-30", models: { invalid: 3 } },
      { date: "2026-12-21", models: { future: 4 } },
      { date: "2026-12-20", focusedMs: -123, models: { invalid: -1, valid: 3, text: "42" } },
    ] }), day);
    expect(damaged.range("all", day)).toMatchObject([{ threads: 3, focusedMs: 0 }]);
  });

  test("restores hour buckets and turn counts without storing individual turns", () => {
    const store = createStatistics(null, day);
    const noon = day.getTime();
    store.focus(noon - 1200, noon + 300);
    store.focus(noon + 300, noon + 800);
    store.turn("opus", day);
    store.turn(" opus ", day);
    store.turn(null, day);
    const snapshot = store.checkpoint();
    const [today] = createStatistics(snapshot, day).range(1, day);
    expect(today.focusedMs).toBe(2000);
    expect(today.focusByHour.slice(11, 13)).toEqual([1200, 800]);
    expect(today.threads).toBe(0);
    expect(today.turns).toBe(3);
    expect(today.turnsByModel).toEqual({ opus: 2, [NO_MODEL]: 1 });
    expect(store.checkpoint()).toBeNull();
    const later = new Date(2027, 0, 19);
    const range = summarizeActivity(store.range(30, later));
    expect(range.turns).toBe(0);
    expect(range.hours.every(ms => ms === 0)).toBe(true);
  });

  test("keeps old totals, rejects invalid hourly data and never backfills turns", () => {
    const store = createStatistics(JSON.stringify({ days: [
      { date: "2026-12-19", focusedMs: 1000, models: { opus: 2 } },
      { date: "2026-12-20", focusedMs: 100, focusByHour: Array(24).fill(100),
        turnsByModel: { bad: -1, valid: 2, text: "3" } },
    ] }), day);
    const days = store.range(2, day);
    expect(days[0].turns).toBe(0);
    expect(summarizeActivity(days)).toMatchObject({
      threads: 2, focusedMs: 1100, active: 2, turns: 2, hours: Array(24).fill(0),
    });
  });

  test("measures consecutive active days and averages over active days only", () => {
    const store = createStatistics(null, day);
    expect(summarizeActivity(store.range(7, day))).toMatchObject({ active: 0, longest: 0, average: 0 });
    store.opened("a", "opus", new Date(2026, 11, 16));
    store.turn("opus", new Date(2026, 11, 17));
    store.focus(day.getTime(), day.getTime() + 3000);
    expect(summarizeActivity(store.range(7, day))).toMatchObject({
      active: 3, longest: 2, average: 1000, threads: 1, turns: 1,
    });
    expect(summarizeActivity(store.range(3, day))).toMatchObject({ active: 1, longest: 1, average: 3000 });
  });

  test("restores more than 30 active days without changing the rolling ranges", () => {
    const store = createStatistics(null, day);
    expect(store.range("all", day)).toMatchObject([{ date: "2026-12-20", turns: 0 }]);
    for (let i = 60; i >= 0; i--) store.turn("opus", new Date(2026, 11, 20 - i));
    const restored = createStatistics(store.checkpoint(), day);
    expect(summarizeActivity(restored.range(30, day)).turns).toBe(30);
    expect(summarizeActivity(restored.range("all", day))).toMatchObject({ turns: 61, longest: 61 });
  });

  test("sparse dates break streaks, combine weekday hours and resolve ties to the latest day", () => {
    const store = createStatistics(null, day);
    const previous = new Date(2026, 11, 13, 12);
    store.focus(previous.getTime(), previous.getTime() + 2000);
    store.turn("opus", previous);
    store.turn("opus", new Date(2026, 11, 19));
    store.opened("a", "opus", day);
    store.focus(day.getTime(), day.getTime() + 1000);
    const days = store.range("all", day);
    const summary = summarizeActivity(days);
    expect(summary).toMatchObject({ active: 3, longest: 2, average: 1000 });
    expect(summary.week[6][12]).toBe(3000);
    expect(summary.records.turns?.date).toBe("2026-12-19");
    expect(summary.records.threads?.date).toBe("2026-12-20");
    expect(summary.records.focusedMs?.date).toBe("2026-12-13");
    const plot = activityColumns(days, "focusedMs", []);
    expect(plot.unit).toBe("day");
    expect(plot.columns.map(c => c.value)).toEqual([2000, 0, 0, 0, 0, 0, 0, 1000]);
  });

  test("weekly, monthly and yearly plots preserve totals, gaps and provider shares", () => {
    for (const [oldest, unit] of [["2026-11-10", "week"], ["2026-01-31", "month"], ["2022-02-28", "year"]] as const) {
      const store = createStatistics(JSON.stringify({ days: [
        { date: oldest, turnsByModel: { opus: 1 } },
        { date: "2026-12-19", turnsByModel: { "gpt-5": 2 } },
        { date: "2026-12-20", turnsByModel: { sonnet: 3 } },
      ] }), day);
      const days = store.range("all", day);
      const data = breakdown(days.map(d => d.turnsByModel));
      const plot = activityColumns(days, "turns", data.daily);
      expect(plot.unit).toBe(unit);
      expect(plot.columns.length).toBeLessThanOrEqual(30);
      expect(plot.columns[0]).toMatchObject({ start: oldest, value: 1 });
      expect(plot.columns[1].value).toBe(0);
      expect(plot.columns.at(-1)).toMatchObject({ end: "2026-12-20", value: 5 });
      expect(plot.columns.at(-1)?.amounts).toEqual(new Map([["codex", 2], ["claude", 3]]));
      expect(plot.columns.reduce((sum, c) => sum + c.value, 0)).toBe(data.total);
    }
  });

  test("groups routed models by lab and disambiguates agent defaults", () => {
    expect(modelLab("opencode/claude-haiku-4-5")).toBe("claude");
    expect(modelLab("google/gemini-4-neon")).toBe("antigravity");
    expect(modelLab("xai/grok-4.5")).toBe("grok");
    expect(modelLab("o3-mini")).toBe("codex");
    expect(modelLab(NO_MODEL)).toBe("other");
    expect(reportedModel("auto", "cursor")).toBe("cursor/auto");
    expect(reportedModel("gpt-5.6", "claude")).toBe("gpt-5.6");
    expect(reportedModel(null, "codex")).toBeUndefined();
    const data = breakdown([{ opus: 2, sonnet: 3 }, { opus: 2, "openai/gpt-5": 6 }]);
    expect(data.total).toBe(13);
    expect(data.labs).toEqual([["claude", 7], ["codex", 6]]);
    expect(data.rows.map(row => row.n)).toEqual([6, 4, 3]);
    expect(data.daily.map(d => d.get("claude"))).toEqual([5, 2]);
  });
});
