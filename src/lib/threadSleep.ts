import type { PaneRecovery } from "./workspaceRecovery";

export const DEFAULT_SLEEP_IDLE_THREADS = true;
export const DEFAULT_SLEEP_IDLE_MINUTES = 5;
export const MIN_SLEEP_IDLE_MINUTES = 2;
export const MAX_SLEEP_IDLE_MINUTES = 60;

const SLEEP_MINUTE_STEPS = [2, 5, 10, 15, 30, 60];

/** Background idle (non-pinned, non-Inbox) agent processes kept warm in LRU order. */
export const DEFAULT_MAX_WARM_IDLE_AGENTS = 3;

/** Never evict a thread by the LRU warm cap within this window after leaving it. */
export const MIN_WARM_LRU_AGE_MS = 60_000;

/** Minimum grace before low-memory pressure suspends a background idle thread. */
export const LOW_MEMORY_GRACE_MS = 30_000;

/** Minimum warm window for pinned idle threads when system memory is healthy. */
export const MIN_PINNED_IDLE_MS = 20 * 60_000;

/** Keep threads awake (and wake them at boot) if a scheduled send is due within this window. */
export const IMMINENT_SCHEDULE_MS = 2 * 60_000;

export function sleepIdleMinutes(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_SLEEP_IDLE_MINUTES;
  return Math.min(MAX_SLEEP_IDLE_MINUTES, Math.max(MIN_SLEEP_IDLE_MINUTES, Math.round(value)));
}

/** Step through common idle-sleep intervals in Settings. */
export function stepSleepMinutes(minutes: number, direction: 1 | -1): number {
  const next = direction > 0
    ? SLEEP_MINUTE_STEPS.find((step) => step > minutes)
    : [...SLEEP_MINUTE_STEPS].reverse().find((step) => step < minutes);
  return next ?? minutes;
}

export interface SleepCandidate {
  termId: string;
  /** True when this pane holds a live agent process that can safely resume later. */
  eligible: boolean;
  /** Pinned threads stay warm longer than ordinary background threads. */
  pinned: boolean;
  /** Currently open on desktop or focused on a paired phone. */
  active: boolean;
  /** Running, starting, waiting, active subagents, active goal, runtime tasks, or queued prompts. */
  running: boolean;
  /** Unread, in Inbox review window, waiting, or in an error state. */
  inInbox: boolean;
  /** Owns a listening TCP port or dev server started by the agent tree. */
  hasListeningPort: boolean;
  /** Owns a triggered completion send or a timed send due soon. */
  hasImminentSchedule: boolean;
  /** Last timestamp (ms) the thread was viewed, edited, or had live agent activity. */
  lastActiveAt: number;
}

export interface SleepPolicy {
  now: number;
  idleMinutes: number;
  maxWarmIdle?: number;
  lowMemory?: boolean;
  /** User explicitly asked to suspend every eligible idle background thread now. */
  force?: boolean;
}

/**
 * Decide which live background threads should suspend right now to free RAM.
 *
 * Active, running, Inbox, port-owning, and imminent-schedule threads are never
 * suspended. Among remaining idle threads, ordinary threads sleep after
 * `idleMinutes` or once the warm LRU pool exceeds `maxWarmIdle`, pinned
 * threads stay warm longer, and low OS memory reclaims background threads
 * aggressively before the renderer can run out of commit headroom.
 */
export function threadsToSleep(
  candidates: readonly SleepCandidate[],
  policy: SleepPolicy,
): string[] {
  const sleepable = candidates
    .filter(
      (candidate) =>
        candidate.eligible &&
        !candidate.active &&
        !candidate.running &&
        !candidate.inInbox &&
        !candidate.hasListeningPort &&
        !candidate.hasImminentSchedule,
    )
    .sort((a, b) => a.lastActiveAt - b.lastActiveAt);

  if (sleepable.length === 0) return [];

  if (policy.force) {
    return sleepable.map((candidate) => candidate.termId);
  }

  if (policy.lowMemory) {
    // Reclaim unpinned threads first, then pinned ones if still old enough.
    const ordered = [
      ...sleepable.filter((candidate) => !candidate.pinned),
      ...sleepable.filter((candidate) => candidate.pinned),
    ];
    return ordered
      .filter((candidate) => policy.now - candidate.lastActiveAt >= LOW_MEMORY_GRACE_MS)
      .map((candidate) => candidate.termId);
  }

  const idleMs = sleepIdleMinutes(policy.idleMinutes) * 60_000;
  const pinnedIdleMs = Math.max(idleMs * 3, MIN_PINNED_IDLE_MS);
  const maxWarmIdle = Math.max(0, policy.maxWarmIdle ?? DEFAULT_MAX_WARM_IDLE_AGENTS);
  const sleeping = new Set<string>();

  for (const candidate of sleepable) {
    const threshold = candidate.pinned ? pinnedIdleMs : idleMs;
    if (policy.now - candidate.lastActiveAt >= threshold) {
      sleeping.add(candidate.termId);
    }
  }

  // Cap warm unpinned background agents so browsing many threads does not leave
  // a dozen idle CLI processes in RAM waiting for the full timeout.
  const warmUnpinned = sleepable.filter(
    (candidate) => !candidate.pinned && !sleeping.has(candidate.termId),
  );
  const excess = warmUnpinned.length - maxWarmIdle;
  if (excess > 0) {
    let evicted = 0;
    for (const candidate of warmUnpinned) {
      if (evicted >= excess) break;
      if (policy.now - candidate.lastActiveAt < MIN_WARM_LRU_AGE_MS) continue;
      sleeping.add(candidate.termId);
      evicted += 1;
    }
  }

  return sleepable
    .filter((candidate) => sleeping.has(candidate.termId))
    .map((candidate) => candidate.termId);
}

export interface BootRestoreCheck {
  termId: string;
  saved: PaneRecovery;
  activeTerm: string | null;
  hasLiveNativeProcess: boolean;
  hasTriggeredSchedule: boolean;
  nextTimedAt: number | null;
  now: number;
}

/**
 * Decide whether a saved thread should spawn immediately at boot or remain
 * suspended until opened.
 *
 * Surviving native processes (after a WebView reload), threads that were
 * actively running work (such as a Codex turn running in the shared daemon),
 * active goals, unpaused follow-up queues, imminent schedules, and the visible
 * thread wake immediately. Everything else starts suspended at zero process
 * cost and resumes on click.
 */
export function shouldRestoreAtBoot(check: BootRestoreCheck): boolean {
  if (check.hasLiveNativeProcess) return true;
  if (check.activeTerm && check.termId === check.activeTerm) return true;
  if (check.hasTriggeredSchedule) return true;
  if (check.nextTimedAt !== null && check.nextTimedAt <= check.now + IMMINENT_SCHEDULE_MS) {
    return true;
  }
  const agent = check.saved.agent;
  if (!agent) return false;
  if (agent.activeWork === true) return true;
  if (agent.goal?.status === "active") return true;
  if (agent.queued.length > 0 && agent.queuePaused !== true) return true;
  return false;
}
