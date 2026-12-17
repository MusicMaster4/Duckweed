import { localStorageKey } from "./durableStorage";
import { leaves } from "./layout";
import type { Tab } from "./types";

const KEY = "duckweed:thread-activity:v1";
const DAY = 24 * 60 * 60_000;

export const DEFAULT_UNUSED_THREAD_DAYS = 3;
export const MIN_UNUSED_THREAD_DAYS = 1;
export const MAX_UNUSED_THREAD_DAYS = 90;

export function unusedThreadDays(value: unknown) {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_UNUSED_THREAD_DAYS;
  return Math.min(MAX_UNUSED_THREAD_DAYS, Math.max(MIN_UNUSED_THREAD_DAYS, Math.round(value)));
}

export type ThreadActivity = ReadonlyMap<string, number>;

export function parseThreadActivity(raw: string | null): Map<string, number> {
  const result = new Map<string, number>();
  try {
    const rows = JSON.parse(raw ?? "null");
    if (!rows || typeof rows !== "object" || Array.isArray(rows)) return result;
    for (const [term, at] of Object.entries(rows)) {
      if (Number.isSafeInteger(at) && (at as number) > 0) result.set(term, at as number);
    }
  } catch { /* A malformed record only restarts the idle clocks. */ }
  return result;
}

export function readThreadActivity() {
  try { return parseThreadActivity(localStorage.getItem(localStorageKey(KEY))); }
  catch { return new Map<string, number>(); }
}

export function saveThreadActivity(activity: ThreadActivity) {
  try { localStorage.setItem(localStorageKey(KEY), JSON.stringify(Object.fromEntries(activity))); }
  catch { /* Losing this record only restarts the idle clocks. */ }
}

// Threads without a record start their clock now, so an update never closes
// threads it has not watched yet. Closed threads drop out of the record.
export function trackThreads(activity: ThreadActivity, terms: readonly string[], now: number,
  touched: readonly string[] = []): ThreadActivity {
  const live = new Set(terms);
  let next: Map<string, number> | undefined;
  for (const term of activity.keys()) {
    if (!live.has(term)) (next ??= new Map(activity)).delete(term);
  }
  for (const term of terms) {
    if (!activity.has(term)) (next ??= new Map(activity)).set(term, now);
  }
  for (const term of touched) {
    if (live.has(term) && activity.get(term) !== now) (next ??= new Map(activity)).set(term, now);
  }
  return next ?? activity;
}

// A restored shell can have commands even before it runs anything this session.
export function isUnusedShell(shell: { draft?: string; history?: readonly string[] }): boolean {
  return shell.history?.length === 0 && shell.draft?.trim() === "";
}

export interface UnusedThreadCheck {
  activity: ThreadActivity;
  now: number;
  days: number;
  /** Threads that must stay: the open one, Inbox items and scheduled sends. */
  keep: ReadonlySet<string>;
  /** True when nothing was ever sent in the thread and nothing is pending. */
  unused: (term: string) => boolean;
}

// A tab closes only when every pane in it qualifies. Pinned tabs never close.
export function unusedTabs(tabs: readonly Tab[], check: UnusedThreadCheck): Tab[] {
  const cutoff = check.now - check.days * DAY;
  return tabs.filter(tab => {
    if (tab.pinned) return false;
    return leaves(tab.root).every(node => {
      if (node.pinned || check.keep.has(node.term)) return false;
      const at = check.activity.get(node.term);
      return at !== undefined && at <= cutoff && check.unused(node.term);
    });
  });
}
