import { leaves } from "./layout";
import type { Tab } from "./types";
import { shouldSignalCompletion, type ProcessState } from "./processActivity";

export interface InboxProcess extends ProcessState {
  needsAttention: boolean;
}

// Selection controls presentation, never eligibility for the Inbox. A prompt
// that stopped blocking the agent must not linger for the review grace period.
export function inboxTransition(previous: InboxProcess, current: InboxProcess, autoApproval: boolean) {
  if (!previous.exited && current.exited) return "completed";
  if (shouldSignalCompletion(previous, current)) return autoApproval ? "none" : "completed";
  if (previous.needsAttention && !current.needsAttention) return "resolved";
  return "none";
}

export const reviewWindow = 30 * 60_000;
export type InboxReviews = ReadonlyMap<string, number>;

// The active review has no deadline. Start its clock on departure, reset it on
// re-entry, and let the next completion replace it with a fresh unread item.
export function updateReviews(reviews: InboxReviews, active: string | null, now: number): InboxReviews {
  let next: Map<string, number> | undefined;
  for (const [term, until] of reviews) {
    if (until <= now) {
      (next ??= new Map(reviews)).delete(term);
    } else if (term === active && until !== Infinity) {
      (next ??= new Map(reviews)).set(term, Infinity);
    } else if (term !== active && until === Infinity) {
      (next ??= new Map(reviews)).set(term, now + reviewWindow);
    }
  }
  return next ?? reviews;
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

export function nextInboxThread(order: readonly string[], current: string, reviewed: InboxReviews,
  visible: readonly string[] = order) {
  const index = order.indexOf(current);
  if (index < 0) return;
  // A send animates asynchronously. Skip threads closed or answered while it
  // was in flight, and never jump to a newly arrived thread.
  const remaining = new Set(visible);
  const others = [...order.slice(index + 1), ...order.slice(0, index)].filter(term => remaining.has(term));
  return others.find(term => !reviewed.has(term)) ?? others[0];
}
