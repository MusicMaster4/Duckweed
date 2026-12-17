import { leaves } from "./layout";
import type { Tab } from "./types";
import { shouldSignalCompletion, type ProcessState } from "./processActivity";

export interface InboxProcess extends ProcessState {
  needsAttention: boolean;
}

// Selection controls presentation, never eligibility for the Inbox. A prompt
// that stopped blocking the agent must not linger for the review grace period.
export function inboxTransition(previous: InboxProcess, current: InboxProcess,
  autoApproval: boolean, ownsAttention: boolean) {
  if (!previous.exited && current.exited) return "completed";
  if (shouldSignalCompletion(previous, current)) return autoApproval ? "none" : "completed";
  // An automatic approval or auth prompt may have interrupted a still-unread
  // answer without creating a notification of its own.
  if (ownsAttention && previous.needsAttention && !current.needsAttention) return "resolved";
  return "none";
}

export const DEFAULT_INBOX_REVIEW_MINUTES = 30;
export const MIN_INBOX_REVIEW_MINUTES = 5;
export const MAX_INBOX_REVIEW_MINUTES = 24 * 60;
export const reviewWindow = DEFAULT_INBOX_REVIEW_MINUTES * 60_000;

export function inboxReviewMinutes(value: unknown) {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_INBOX_REVIEW_MINUTES;
  return Math.min(MAX_INBOX_REVIEW_MINUTES, Math.max(MIN_INBOX_REVIEW_MINUTES, Math.round(value)));
}

const INBOX_MINUTE_STEPS = [5, 10, 15, 20, 30, 45, 60, 90, 120, 180, 240, 360, 480, 720, 1440];

// Settings steps through common durations instead of single minutes.
export function stepInboxMinutes(minutes: number, direction: 1 | -1) {
  const next = direction > 0
    ? INBOX_MINUTE_STEPS.find(step => step > minutes)
    : [...INBOX_MINUTE_STEPS].reverse().find(step => step < minutes);
  return next ?? minutes;
}

export type InboxReviews = ReadonlyMap<string, number>;

export interface InboxSnapshot {
  unread: Set<string>;
  reviews: InboxReviews;
  completionSeqs: Map<string, number>;
  readSeqs: Map<string, number>;
  attention: Set<string>;
  // Unread threads the user marked by hand. They were already opened once.
  marked: Set<string>;
}

// Persist only live thread identities and receipt metadata. A reviewed thread
// left open at shutdown gets a real deadline, never JSON's null for Infinity.
export function inboxRowsToSave(terms: readonly string[], state: InboxSnapshot, now: number,
  span = reviewWindow) {
  const rows = [];
  for (const term of terms) {
    const unread = state.unread.has(term);
    const seq = state.completionSeqs.get(term);
    const read = state.readSeqs.get(term);
    const until = state.reviews.get(term) ?? 0;
    const reviewUntil = !unread && until > now ? Math.min(until, now + span) : undefined;
    if (unread || reviewUntil || seq) {
      rows.push({
        term, unread, seq, read, reviewUntil, attention: state.attention.has(term) || undefined,
        marked: (unread && state.marked.has(term)) || undefined,
      });
    }
  }
  return rows;
}

export function restoreInbox(raw: string | null, terms: readonly string[], now: number,
  span = reviewWindow): InboxSnapshot {
  const live = new Set(terms);
  const reviews = new Map<string, number>();
  const result: InboxSnapshot = {
    unread: new Set(), reviews, completionSeqs: new Map(), readSeqs: new Map(), attention: new Set(),
    marked: new Set(),
  };
  if (!raw) return result;
  try {
    const rows = JSON.parse(raw)?.rows;
    if (!Array.isArray(rows)) return result;
    for (const row of rows) {
      if (!row || !live.delete(row.term)) continue;
      const { term, seq, read, unread, reviewUntil, attention, marked } = row;
      if (Number.isSafeInteger(seq) && seq > 0 && seq < Number.MAX_SAFE_INTEGER) {
        result.completionSeqs.set(term, seq);
        if (Number.isSafeInteger(read) && read > 0 && (read < seq || (read === seq && !unread))) {
          result.readSeqs.set(term, read);
        }
      }
      if (unread === true) {
        result.unread.add(term);
        if (marked === true) result.marked.add(term);
      } else if (Number.isSafeInteger(reviewUntil) && reviewUntil > now) {
        reviews.set(term, Math.min(reviewUntil, now + span));
      }
      if (attention === true && (result.unread.has(term) || reviews.has(term))) result.attention.add(term);
    }
  } catch { /* A malformed snapshot cannot prevent workspace recovery. */ }
  return result;
}

// The active review has no deadline. Start its clock on departure, reset it on
// re-entry, and let the next completion replace it with a fresh unread item.
// A shorter window from Settings also shortens clocks that are already running.
export function updateReviews(reviews: InboxReviews, active: string | null, now: number,
  span = reviewWindow, background?: ReadonlySet<string>): InboxReviews {
  let next: Map<string, number> | undefined;
  for (const [term, until] of reviews) {
    if (background?.has(term)) {
      // A process can start just as the old review would expire. Give the
      // reader a fresh window if it ends without another foreground turn.
      if (until !== Infinity) (next ??= new Map(reviews)).set(term, Infinity);
    } else if (until <= now) {
      (next ??= new Map(reviews)).delete(term);
    } else if (term === active && until !== Infinity) {
      (next ??= new Map(reviews)).set(term, Infinity);
    } else if (term !== active && until === Infinity) {
      (next ??= new Map(reviews)).set(term, now + span);
    } else if (term !== active && until > now + span) {
      (next ??= new Map(reviews)).set(term, now + span);
    }
  }
  return next ?? reviews;
}

// Share of the review window still left, from 1 (just left) down to 0.
// The thread being read has no deadline yet, so its clock stays full.
export function reviewRemaining(until: number, now: number, span = reviewWindow) {
  if (!(span > 0)) return 0;
  if (until === Infinity) return 1;
  return Math.min(1, Math.max(0, (until - now) / span));
}

// New arrivals join the end of the list (or their project group). Opening
// an older terminal must not move the item under the user's pointer.
export function inboxRows<T extends { term: string }>(previous: readonly string[], rows: T[]): T[] {
  const pending = new Map(rows.map(row => [row.term, row]));
  const kept: T[] = [];
  for (const term of previous) {
    const row = pending.get(term);
    if (row && pending.delete(term)) kept.push(row);
  }
  return kept.concat([...pending.values()]);
}

// The sidebar order includes pinned groups and search results. An empty
// Inbox is distinct from a hidden Inbox (normal workspace navigation).
export function inboxNavigation(tabs: Tab[], order: readonly string[] | null): Tab[] {
  if (!order) return tabs;
  const byTerm = new Map<string, Tab>();
  for (const tab of tabs) for (const node of leaves(tab.root)) byTerm.set(node.term, tab);
  const visible: Tab[] = [];
  for (const term of order) {
    const tab = byTerm.get(term);
    if (tab) visible.push(tab);
  }
  return visible;
}

// Advance only to threads the user has never opened. Read threads and
// threads marked unread by hand stay in the Inbox but are skipped. With
// none left, the caller falls back to a new thread.
export function nextInboxThread(order: readonly string[], current: string, unread: ReadonlySet<string>,
  marked: ReadonlySet<string>, visible: readonly string[] = order) {
  const index = order.indexOf(current);
  if (index < 0) return;
  // A send animates asynchronously. Skip threads closed or answered while it
  // was in flight, and never jump to a newly arrived thread.
  const remaining = new Set(visible);
  return [...order.slice(index + 1), ...order.slice(0, index)]
    .find(term => remaining.has(term) && unread.has(term) && !marked.has(term));
}
