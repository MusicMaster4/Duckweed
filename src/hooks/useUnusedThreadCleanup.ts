import { useEffect, useRef } from "react";
import * as agents from "../lib/agents/session";
import * as terminals from "../lib/terminals";
import { leaves } from "../lib/layout";
import {
  isUnusedShell, readThreadActivity, saveThreadActivity, trackThreads, unusedTabs, type ThreadActivity,
} from "../lib/unusedThreads";
import type { Tab } from "../lib/types";
import { workspaceRecovery } from "../lib/workspaceRecovery";

// Wait for restored agent sessions to load their transcripts before judging
// whether a thread was ever used, then check again every few minutes.
const FIRST_CHECK = 2 * 60_000;
const CHECK_EVERY = 10 * 60_000;

// Only close threads with positive evidence that nothing was sent. A pane
// whose session has not loaded yet is treated as used.
function isUnused(term: string) {
  const session = agents.get(term);
  if (session) {
    return (session.status === "idle" || session.status === "exited") &&
      !session.loadingHistory && !session.authenticationRequired && !session.continuation &&
      session.pending.length === 0 &&
      !session.items.some(item => item.kind === "user" || item.kind === "assistant") &&
      !agents.getDraft(term).trim() && agents.getDraftImages(term).length === 0;
  }
  const meta = terminals.getMeta(term);
  if (meta) {
    return !meta.ran && !meta.busy && !meta.agent && !meta.agentUi &&
      isUnusedShell({ draft: terminals.getDraft(term), history: terminals.localHistory(term) });
  }
  // Suspended threads still keep their full recovery record on disk/memory.
  const saved = workspaceRecovery.get(term);
  if (!saved) return false;
  if (saved.agent) {
    return !saved.agent.continuation &&
      saved.agent.queued.length === 0 &&
      !saved.agent.items.some(item => item.kind === "user" || item.kind === "assistant") &&
      !saved.agent.draft.trim() && saved.agent.images.length === 0;
  }
  return isUnusedShell(saved);
}

interface Options {
  tabs: Tab[];
  active: string | null;
  enabled: boolean;
  days: number;
  /** Inbox items and scheduled sends, which must never close on their own. */
  keep: () => ReadonlySet<string>;
  close: (tabs: Tab[]) => void;
}

export function useUnusedThreadCleanup({ tabs, active, enabled, days, keep, close }: Options) {
  const activity = useRef<ThreadActivity>(readThreadActivity());
  const latest = useRef({ tabs, active, enabled, days, keep, close });
  latest.current = { tabs, active, enabled, days, keep, close };

  const record = (touched: readonly string[] = []) => {
    const terms = latest.current.tabs.flatMap(tab => leaves(tab.root).map(node => node.term));
    const next = trackThreads(activity.current, terms, Date.now(), touched);
    if (next === activity.current) return;
    activity.current = next;
    saveThreadActivity(next);
  };

  const key = tabs.flatMap(tab => leaves(tab.root).map(node => node.term)).join("\0");
  useEffect(() => record(), [key]);

  // Opening a thread counts as using it, and so does leaving it.
  useEffect(() => {
    if (!active) return;
    record([active]);
    return () => record([active]);
  }, [active]);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const candidates = () => {
      const { tabs: current, active: open, days: limit } = latest.current;
      record(open ? [open] : []);
      const keep = new Set(latest.current.keep());
      if (open) keep.add(open);
      return unusedTabs(current, {
        activity: activity.current, now: Date.now(), days: limit, keep, unused: isUnused,
      });
    };
    const run = async () => {
      if (!latest.current.enabled) return;
      const closing = candidates();
      if (!closing.length) return;
      const terms = closing.flatMap(tab => leaves(tab.root).map(node => node.term));
      if (await terminals.anyHasCloseBlockingWork(terms)) return;
      if (cancelled || !latest.current.enabled) return;
      // Recheck against the workspace as it is now, after the async probe.
      const checked = new Set(terms);
      const confirmed = candidates().filter(tab => leaves(tab.root).every(node => checked.has(node.term)));
      if (confirmed.length) latest.current.close(confirmed);
    };
    const first = window.setTimeout(() => void run(), FIRST_CHECK);
    const timer = window.setInterval(() => void run(), CHECK_EVERY);
    return () => {
      cancelled = true;
      window.clearTimeout(first);
      window.clearInterval(timer);
    };
  }, [enabled, days]);
}
