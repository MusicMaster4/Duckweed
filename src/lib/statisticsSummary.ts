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

export function summarizeActivity(days: ActivityDay[]) {
  let active = 0, streak = 0, longest = 0, focusedMs = 0, threads = 0, turns = 0;
  const hours = Array<number>(24).fill(0);
  for (const day of days) {
    focusedMs += day.focusedMs;
    threads += day.threads;
    turns += day.turns;
    if (day.focusedMs || day.threads || day.turns) {
      active++;
      longest = Math.max(longest, ++streak);
    } else {
      streak = 0;
    }
    day.focusByHour.forEach((ms, hour) => hours[hour] += ms);
  }
  return { active, longest, focusedMs, threads, turns, hours, average: active ? focusedMs / active : 0 };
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
