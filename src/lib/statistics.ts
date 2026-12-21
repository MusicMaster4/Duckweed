import { localDayKey } from "./dailyUsage";
import { localStorageKey, readStoredValue, saveDurably } from "./durableStorage";

const KEY = "duckweed:statistics:v1";
const DAYS = 30;
export const NO_MODEL = "No model reported";
export interface StatisticsDay {
  date: string;
  focusedMs: number;
  models: Record<string, number>;
  turnsByModel: Record<string, number>;
  focusByHour: number[];
}

function calendarDate(now: Date, offset: number) {
  return localDayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset, 12));
}

function emptyDay(date: string): StatisticsDay {
  return {
    date, focusedMs: 0, models: Object.create(null), turnsByModel: Object.create(null),
    focusByHour: Array(24).fill(0),
  };
}

function restoreCounts(target: Record<string, number>, source: unknown) {
  if (!source || typeof source !== "object" || Array.isArray(source)) return;
  for (const [model, count] of Object.entries(source)) {
    if (typeof count === "number" && Number.isSafeInteger(count) && count > 0) {
      target[modelKey(model)] = count;
    }
  }
}

function total(counts: Record<string, number>) {
  return Object.values(counts).reduce((n, value) => n + value, 0);
}

export function modelKey(model?: string | null) {
  return model?.trim().slice(0, 160) || NO_MODEL;
}

/** One small set of daily counters per workspace. No prompts, file paths or transcript reads. */
export function createStatistics(raw: string | null, today = new Date()) {
  const days = new Map<string, StatisticsDay>();
  // Keep only the IDs still waiting for their first model handshake.
  const pending = new Map<string, string>();
  let dirty = false;
  let retainedOn = "";
  function prune(now: Date) {
    const date = localDayKey(now);
    if (date === retainedOn) return;
    retainedOn = date;
    const first = calendarDate(now, 1 - DAYS);
    for (const key of days.keys()) {
      if (key < first || key > date) {
        days.delete(key);
        dirty = true;
      }
    }
    for (const [id, key] of pending) if (!days.has(key)) pending.delete(id);
  }
  try {
    const data = JSON.parse(raw ?? "null");
    if (Array.isArray(data?.days)) {
      for (const row of data.days.slice(-DAYS)) {
        if (typeof row?.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(row.date)) continue;
        const day = emptyDay(row.date);
        if (Number.isSafeInteger(row.focusedMs) && row.focusedMs >= 0) day.focusedMs = row.focusedMs;
        restoreCounts(day.models, row.models);
        restoreCounts(day.turnsByModel, row.turnsByModel);
        // Older snapshots only have a daily total. Never guess their hours.
        if (Array.isArray(row.focusByHour) && row.focusByHour.length === 24) {
          const hours = row.focusByHour;
          if (hours.every((ms: number) => Number.isSafeInteger(ms) && ms >= 0) &&
              hours.reduce((sum: number, ms: number) => sum + ms, 0) <= day.focusedMs) {
            day.focusByHour = hours;
          }
        }
        days.set(day.date, day);
      }
      for (const [id, date] of Object.entries(data.pending ?? {})) {
        if (typeof date === "string" && days.get(date)?.models[NO_MODEL]) pending.set(id, date);
      }
    }
  } catch {
    // A damaged counter file must never block workspace restoration.
  }
  prune(today);

  function getDay(now: Date) {
    prune(now);
    const key = localDayKey(now);
    let day = days.get(key);
    if (!day) days.set(key, day = emptyDay(key));
    dirty = true;
    return day;
  }
  function addFocus(date: Date, elapsed: number) {
    if (!elapsed) return;
    const day = getDay(date);
    day.focusedMs += elapsed;
    day.focusByHour[date.getHours()] += elapsed;
  }
  return {
    focus(start: number, end: number) {
      if (end <= start || end - start > 5_000) return;
      // One existing focus sample can cross at most one local hour boundary.
      const now = new Date(end);
      const hourStart = end - now.getMinutes() * 60_000 - now.getSeconds() * 1000 - now.getMilliseconds();
      if (start < hourStart) addFocus(new Date(start), hourStart - start);
      addFocus(now, end - Math.max(start, hourStart));
    },
    turn(model?: string | null, now = new Date()) {
      const counts = getDay(now).turnsByModel;
      const name = modelKey(model);
      counts[name] = (counts[name] ?? 0) + 1;
    },
    opened(id: string, model?: string | null, now = new Date()) {
      const day = getDay(now);
      const name = modelKey(model);
      day.models[name] = (day.models[name] ?? 0) + 1;
      if (name === NO_MODEL) pending.set(id, day.date);
    },
    awaitingModel(id: string) { return pending.has(id); },
    resolveModel(id: string, model?: string | null) {
      const name = modelKey(model);
      const day = days.get(pending.get(id) ?? "");
      if (!day || name === NO_MODEL || !day.models[NO_MODEL]) return;
      if (--day.models[NO_MODEL] === 0) delete day.models[NO_MODEL];
      day.models[name] = (day.models[name] ?? 0) + 1;
      pending.delete(id);
      dirty = true;
    },
    removeClosed(ids: Set<string>) {
      for (const id of pending.keys()) if (!ids.has(id)) {
        pending.delete(id);
        dirty = true;
      }
    },
    range(count: number, now = new Date()) {
      prune(now);
      return Array.from({ length: count }, (_, index) => {
        const date = calendarDate(now, index + 1 - count);
        const day = days.get(date) ?? emptyDay(date);
        return { ...day, threads: total(day.models), turns: total(day.turnsByModel) };
      });
    },
    checkpoint() {
      if (!dirty) return null;
      dirty = false;
      return JSON.stringify({ savedAt: Date.now(), days: [...days.values()], pending: Object.fromEntries(pending) });
    },
  };
}

let store: ReturnType<typeof createStatistics> | undefined;
export function statistics() {
  return store ??= createStatistics(readStoredValue(KEY));
}

export function saveStatistics() {
  const raw = store?.checkpoint();
  if (!raw) return;
  try { localStorage.setItem(localStorageKey(KEY), raw); } catch { /* Native mirror remains available. */ }
  saveDurably(KEY, raw);
}
