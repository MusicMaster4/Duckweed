import { useCallback, useEffect, useRef } from "react";
import * as agents from "../lib/agents/session";
import { agentHasUnfinishedWork, hasRuntimeWork } from "../lib/agents/activity";
import { processesList, systemMemoryStatus } from "../lib/ipc";
import { leaves } from "../lib/layout";
import { nextDeliverableAt, schedulePaused, type ScheduledSend, type TimedSend } from "../lib/scheduledSend";
import * as terminals from "../lib/terminals";
import {
  IMMINENT_SCHEDULE_MS,
  threadsToSleep,
  type SleepCandidate,
} from "../lib/threadSleep";
import type { Tab } from "../lib/types";

const TAURI_RUNTIME = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
const SWEEP_INTERVAL_MS = 30_000;

interface Options {
  tabs: Tab[];
  /** Currently visible thread on desktop, or null when Projects/Settings/lockout is up. */
  active: string | null;
  enabled: boolean;
  idleMinutes: number;
  /** Unread Inbox terms, active Inbox review terms, and mobile-focused terms. */
  inInbox: (termId: string) => boolean;
  isMobileFocused: (termId: string) => boolean;
  listeningPortOwners: () => ReadonlySet<string>;
  scheduledSends: () => ReadonlyMap<string, ScheduledSend>;
  timedSends: () => ReadonlyMap<string, TimedSend[]>;
}

/**
 * Periodically suspends idle background agent sessions that are not active,
 * running, in the Inbox, owning a dev server port, or about to fire a
 * scheduled message. Also responds to low OS memory pressure and exposes an
 * immediate manual sweep for the command palette.
 */
export function useThreadSleep({
  tabs,
  active,
  enabled,
  idleMinutes,
  inInbox,
  isMobileFocused,
  listeningPortOwners,
  scheduledSends,
  timedSends,
}: Options) {
  const visitedAt = useRef(new Map<string, number>());
  const sweeping = useRef(false);
  const latest = useRef({
    tabs,
    active,
    enabled,
    idleMinutes,
    inInbox,
    isMobileFocused,
    listeningPortOwners,
    scheduledSends,
    timedSends,
  });
  latest.current = {
    tabs,
    active,
    enabled,
    idleMinutes,
    inInbox,
    isMobileFocused,
    listeningPortOwners,
    scheduledSends,
    timedSends,
  };

  const termKey = tabs.flatMap((tab) => leaves(tab.root).map((node) => node.term)).join("\0");

  // Keep the visit table pruned to open threads and seed newly seen ones.
  useEffect(() => {
    const now = Date.now();
    const live = new Set(latest.current.tabs.flatMap((tab) => leaves(tab.root).map((node) => node.term)));
    for (const term of visitedAt.current.keys()) {
      if (!live.has(term)) visitedAt.current.delete(term);
    }
    for (const term of live) {
      if (!visitedAt.current.has(term)) visitedAt.current.set(term, now);
    }
  }, [termKey]);

  // Opening a thread refreshes its timestamp, and leaving it starts the idle clock from departure.
  useEffect(() => {
    if (!active) return;
    visitedAt.current.set(active, Date.now());
    return () => {
      visitedAt.current.set(active, Date.now());
    };
  }, [active]);

  const buildCandidates = useCallback((now: number, portOwners: ReadonlySet<string>): SleepCandidate[] => {
    const {
      tabs: currentTabs,
      active: activeTerm,
      inInbox: checkInbox,
      isMobileFocused: checkMobile,
      scheduledSends: getScheduled,
      timedSends: getTimed,
    } = latest.current;
    const scheduled = getScheduled();
    const timed = getTimed();
    const candidates: SleepCandidate[] = [];

    for (const tab of currentTabs) {
      for (const node of leaves(tab.root)) {
        const termId = node.term;
        const session = agents.get(termId);
        if (!session) continue;

        const running =
          agentHasUnfinishedWork(session.status, session.items) ||
          agents.isPreparingPrompt(termId) ||
          session.pending.length > 0 ||
          session.loadingHistory === true ||
          session.authenticationRequired === true ||
          session.permission !== null ||
          session.goal?.status === "active" ||
          Boolean(session.sideConversation?.turns.some((turn) => turn.status === "asking")) ||
          hasRuntimeWork(session);

        // A message paused for another conversation will not send soon.
        const nextTimed = nextDeliverableAt(timed.get(termId), session);
        const triggered = scheduled.get(termId);
        const hasImminentSchedule =
          (triggered?.triggered === true && !schedulePaused(triggered, session)) ||
          (nextTimed !== null && nextTimed <= now + IMMINENT_SCHEDULE_MS);

        const sessionActivity = agents.lastActivityAt(termId) ?? 0;
        const seen = visitedAt.current.get(termId) ?? 0;
        const lastActiveAt = Math.max(seen, sessionActivity) || now;
        if (lastActiveAt > seen) visitedAt.current.set(termId, lastActiveAt);

        candidates.push({
          termId,
          eligible: agents.canHibernate(termId),
          pinned: tab.pinned === true || node.pinned === true,
          active: termId === activeTerm || checkMobile(termId),
          running,
          inInbox: checkInbox(termId) || session.status === "waiting" || session.status === "error",
          hasListeningPort: portOwners.has(termId),
          hasImminentSchedule,
          lastActiveAt,
        });
      }
    }

    return candidates;
  }, []);

  const sweep = useCallback(async (force = false): Promise<number> => {
    if (sweeping.current) return 0;
    if (!force && !latest.current.enabled) return 0;
    if (agents.activeTermIds().length === 0) return 0;

    sweeping.current = true;
    try {
      const now = Date.now();
      const cachedPorts = latest.current.listeningPortOwners();
      const memory = !force && TAURI_RUNTIME
        ? await systemMemoryStatus().catch(() => null)
        : null;
      const initial = threadsToSleep(buildCandidates(now, cachedPorts), {
        now,
        idleMinutes: latest.current.idleMinutes,
        lowMemory: memory?.low === true,
        force,
      });
      if (initial.length === 0) return 0;

      // Recheck only the original candidates, then verify local children
      // and ports immediately before stopping anything. Failed scans defer
      // the sweep rather than treating an unknown process tree as empty.
      const safe = await Promise.all(initial.map(term => agents.confirmIdle(term).catch(() => false)));
      const checked = new Set(initial.filter((_, index) => safe[index]));
      if (!checked.size) return 0;
      let freshPorts = cachedPorts;
      if (TAURI_RUNTIME) {
        const snapshot = await processesList().catch(() => null);
        if (!snapshot) return 0;
        agents.observeProcesses(snapshot);
        freshPorts = new Set(snapshot.ports.map((port) => port.owner_id));
      }
      if (!force && !latest.current.enabled) return 0;

      const confirmed = threadsToSleep(buildCandidates(Date.now(), freshPorts), {
        now: Date.now(),
        idleMinutes: latest.current.idleMinutes,
        lowMemory: memory?.low === true,
        force,
      });
      let suspended = 0;
      for (const termId of confirmed) {
        if (checked.has(termId) && terminals.hibernate(termId)) suspended += 1;
      }
      return suspended;
    } finally {
      sweeping.current = false;
    }
  }, [buildCandidates]);

  useEffect(() => {
    if (!enabled) return;
    const run = () => {
      void sweep(false);
    };
    const timer = window.setInterval(run, SWEEP_INTERVAL_MS);
    const onVisibility = () => {
      if (document.visibilityState === "visible") run();
    };
    window.addEventListener("focus", run);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", run);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [enabled, idleMinutes, sweep]);

  const suspendIdleNow = useCallback(() => sweep(true), [sweep]);
  return { suspendIdleNow };
}
