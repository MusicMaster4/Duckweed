import { useLayoutEffect, useRef, useSyncExternalStore } from "react";

// View Transitions take their first picture on the next paint. The send has
// already reached the agent by then. Hold only the outgoing view's last render
// for that one picture, so it can't briefly show an empty draft or a new turn.
let departing: string | null = null;
const listeners = new Set<() => void>();

export function setDepartureFrame(termId: string | null) {
  departing = termId;
  for (const listener of listeners) listener();
}

function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
}

export function useDepartureFrame<T>(termId: string, live: T): T {
  const hold = useSyncExternalStore(subscribe, () => departing === termId, () => false);
  const last = useRef(live);
  const frame = hold ? last.current : live;
  useLayoutEffect(() => { last.current = frame; }, [frame]);
  return frame;
}
