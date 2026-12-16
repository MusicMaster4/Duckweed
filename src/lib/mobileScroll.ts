import { distanceFromBottom } from "./agentScroll";

/** Close enough to the end to keep following new content. */
export const MOBILE_FOLLOW_DISTANCE = 56;

type ScrollMetrics = Pick<HTMLElement, "scrollHeight" | "scrollTop" | "clientHeight">;

/**
 * Decide whether the mobile transcript keeps following the newest message.
 *
 * Content that renders after a programmatic scroll (history merges, Markdown,
 * `content-visibility` placeholders gaining their real height) also fires
 * scroll events. Those must not unpin the view, or the conversation stops
 * halfway up. Only a scroll the user drove upward leaves the bottom.
 */
export function nextMobilePinned(
  pinned: boolean,
  metrics: ScrollMetrics,
  previousTop: number,
  userScrolling: boolean,
): boolean {
  if (distanceFromBottom(metrics) < MOBILE_FOLLOW_DISTANCE) return true;
  const movedUp = metrics.scrollTop < previousTop - 1;
  if (movedUp && userScrolling) return false;
  return pinned;
}
