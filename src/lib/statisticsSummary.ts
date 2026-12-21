import type { AgentId } from "./agents/types";
import { NO_MODEL, type StatisticsDay } from "./statistics";

export type Lab = AgentId | "other";
export type ActivityDay = StatisticsDay & { threads: number; turns: number };

// A router can run another lab's model. Prefer the model family to the CLI.
export function modelLab(model: string): Lab {
  const id = model.toLowerCase();
  const base = id.slice(id.lastIndexOf("/") + 1);
  if (/^(claude|opus(?:plan)?|sonnet|haiku|fable)\b/.test(base)) return "claude";
  if (/^(gpt|codex|o[1-9])\b/.test(base)) return "codex";
  if (/^grok\b/.test(base)) return "grok";
  if (/^gemini\b/.test(base)) return "antigravity";
  if (/^(cursor|composer)\b/.test(base)) return "cursor";
  switch (id.split("/")[0]) {
    case "anthropic": case "claude": return "claude";
    case "openai": case "codex": return "codex";
    case "google": case "antigravity": return "antigravity";
    case "xai": case "grok": return "grok";
    case "cursor": return "cursor";
    case "opencode": return "opencode";
    default: return "other";
  }
}

// Keep ambiguous selections such as "auto" distinct across agents.
export function reportedModel(model: string | null | undefined, agent: AgentId) {
  const id = model?.trim();
  return id && !id.includes("/") && modelLab(id) === "other" && id !== NO_MODEL
    ? agent + "/" + id : id;
}

// Use UTC only for arithmetic on local calendar keys. A DST change is still one day.
const DAY_MS = 86_400_000;
export type ActivityMetric = "threads" | "turns" | "focusedMs";

export function summarizeActivity(days: ActivityDay[]) {
  let active = 0, streak = 0, longest = 0, focusedMs = 0, threads = 0, turns = 0;
  let previous = NaN;
  const hours = Array<number>(24).fill(0);
  const week = Array.from({ length: 7 }, () => Array<number>(24).fill(0));
  const records: Partial<Record<ActivityMetric, ActivityDay>> = {};
  for (const day of days) {
    const date = Date.parse(day.date);
    focusedMs += day.focusedMs;
    threads += day.threads;
    turns += day.turns;
    if (day.focusedMs || day.threads || day.turns) {
      active++;
      streak = date - previous === DAY_MS ? streak + 1 : 1;
      longest = Math.max(longest, streak);
      previous = date;
    }
    for (const key of ["threads", "turns", "focusedMs"] as const) {
      if (day[key] && day[key] >= (records[key]?.[key] ?? 0)) records[key] = day;
    }
    const weekday = (new Date(date).getUTCDay() + 6) % 7;
    day.focusByHour.forEach((ms, hour) => {
      hours[hour] += ms;
      week[weekday][hour] += ms;
    });
  }
  return { active, longest, focusedMs, threads, turns, hours, week, records, average: active ? focusedMs / active : 0 };
}

/** Bound the plot size while keeping model totals and records at their original resolution. */
export function activityColumns(days: ActivityDay[], metric: ActivityMetric, daily: Map<Lab, number>[]) {
  const first = Date.parse(days[0].date);
  const last = Date.parse(days[days.length - 1].date);
  const span = (last - first) / DAY_MS + 1;
  const unit = span <= 30 ? "day" : span <= 210 ? "week" : span <= 730 ? "month" : "year";
  const columns = [];
  let i = 0;
  for (let start = first; start <= last;) {
    const date = new Date(start);
    const next = unit === "day" ? start + DAY_MS
      : unit === "week" ? start + 7 * DAY_MS
      : unit === "month" ? Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1)
      : Date.UTC(date.getUTCFullYear() + 1, 0, 1);
    const end = Math.min(last, next - DAY_MS);
    const amounts = new Map<Lab, number>();
    let value = 0;
    while (i < days.length && Date.parse(days[i].date) <= end) {
      value += days[i][metric];
      if (metric !== "focusedMs") {
        for (const [lab, n] of daily[i]) amounts.set(lab, (amounts.get(lab) ?? 0) + n);
      }
      i++;
    }
    columns.push({ start: date.toISOString().slice(0, 10), end: new Date(end).toISOString().slice(0, 10), value, amounts });
    start = next;
  }
  return { unit, columns };
}

export function breakdown(records: Record<string, number>[]) {
  const models = new Map<string, number>();
  const labs = new Map<Lab, number>();
  let total = 0;
  const daily = records.map(record => {
    const amounts = new Map<Lab, number>();
    for (const [model, n] of Object.entries(record)) {
      const lab = modelLab(model);
      amounts.set(lab, (amounts.get(lab) ?? 0) + n);
      models.set(model, (models.get(model) ?? 0) + n);
      total += n;
    }
    return amounts;
  });
  const rows = [...models].map(([model, n]) => {
    const lab = modelLab(model);
    labs.set(lab, (labs.get(lab) ?? 0) + n);
    return { model, lab, n };
  }).sort((a, b) => b.n - a.n || a.model.localeCompare(b.model));
  return { daily, rows, labs: [...labs].sort((a, b) => b[1] - a[1]), total };
}
