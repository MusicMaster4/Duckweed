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

export function nextInboxThread(order: readonly string[], current: string, reviewed: InboxReviews) {
  const index = order.indexOf(current);
  if (index < 0) return;
  const others = [...order.slice(index + 1), ...order.slice(0, index)];
  return others.find(term => !reviewed.has(term)) ?? others[0];
}
