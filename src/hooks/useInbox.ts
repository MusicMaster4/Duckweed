import { useCallback, useEffect, useRef, useState } from "react";
import { localStorageKey, readStoredValue, saveDurably } from "../lib/durableStorage";
import { inboxRowsToSave, restoreInbox, updateReviews, type InboxReviews } from "../lib/inbox";

const key = "duckweed:inbox:v1";

export function useInbox(active: string | null, terms: readonly string[], reviewMs: number, background: ReadonlySet<string>) {
  const [initial] = useState(() => restoreInbox(readStoredValue(key), terms, Date.now(), reviewMs));
  const [unreadTermIds, setUnreadTermIds] = useState(initial.unread);
  const unreadTermIdsRef = useRef(unreadTermIds);
  // Agent and mobile callbacks can run within the same paint. Commit to
  // the ref synchronously so they see each other's completions and receipts.
  const updateUnread = useCallback((next: Set<string>) => {
    if (next === unreadTermIdsRef.current) return;
    unreadTermIdsRef.current = next;
    setUnreadTermIds(next);
  }, []);
  const mobileCompletionSeqs = useRef(initial.completionSeqs);
  const readCompletionSeqsRef = useRef(initial.readSeqs);
  const attention = useRef(initial.attention);
  const markedUnread = useRef(initial.marked);
  const order = useRef<readonly string[] | null>(null);
  const [reviews, setReviews] = useState<InboxReviews>(initial.reviews);
  const review = useCallback((term: string) => {
    setReviews(prev => new Map(prev).set(term, Infinity));
  }, []);
  const dismiss = useCallback((term: string) => {
    setReviews(prev => {
      if (!prev.has(term)) return prev;
      const next = new Map(prev);
      next.delete(term);
      return next;
    });
  }, []);

  useEffect(() => {
    if (!reviews.size) return;
    const now = Date.now();
    const next = updateReviews(reviews, active, now, reviewMs, background);
    if (next !== reviews) {
      setReviews(prev => updateReviews(prev, active, now, reviewMs, background));
      return;
    }
    const expire = () => {
      const time = Date.now();
      setReviews(prev => updateReviews(prev, active, time, reviewMs, background));
    };
    const deadline = Math.min(...reviews.values());
    if (!Number.isFinite(deadline)) return;
    const timer = window.setTimeout(expire, deadline - now + 10);
    window.addEventListener("focus", expire);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", expire);
    };
  }, [active, reviews, reviewMs, background]);

  const previous = useRef<string>();
  const checkpointInbox = useCallback(() => {
    const savedAt = Date.now();
    const rows = inboxRowsToSave(terms, {
      unread: unreadTermIdsRef.current, reviews,
      completionSeqs: mobileCompletionSeqs.current, readSeqs: readCompletionSeqsRef.current,
      attention: attention.current, marked: markedUnread.current,
    }, savedAt, reviewMs);
    const serialized = JSON.stringify(rows);
    if (serialized === previous.current) return;
    previous.current = serialized;
    const raw = JSON.stringify({ savedAt, rows });
    try { localStorage.setItem(localStorageKey(key), raw); } catch { /* Use the native mirror. */ }
    saveDurably(key, raw);
  }, [terms, reviews, reviewMs]);

  useEffect(checkpointInbox, [checkpointInbox, unreadTermIds]);
  return {
    reviews, review, dismiss, order, unreadTermIds, unreadTermIdsRef, updateUnread,
    mobileCompletionSeqs, readCompletionSeqsRef, attention, markedUnread, checkpointInbox,
  };
}
