import { useCallback, useEffect, useRef, useState } from "react";
import { updateReviews, type InboxReviews } from "../lib/inbox";

export function useInbox(active: string | null) {
  const order = useRef<readonly string[] | null>(null);
  const [reviews, setReviews] = useState<InboxReviews>(new Map());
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
    const next = updateReviews(reviews, active, now);
    if (next !== reviews) {
      setReviews(prev => updateReviews(prev, active, now));
      return;
    }
    const expire = () => {
      const time = Date.now();
      setReviews(prev => updateReviews(prev, active, time));
    };
    const deadline = Math.min(...reviews.values());
    if (!Number.isFinite(deadline)) return;
    const timer = window.setTimeout(expire, deadline - now + 10);
    window.addEventListener("focus", expire);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", expire);
    };
  }, [active, reviews]);

  return { reviews, review, dismiss, order };
}
