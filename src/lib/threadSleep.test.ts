import { describe, expect, test } from "bun:test";
import {
  DEFAULT_SLEEP_IDLE_MINUTES,
  IMMINENT_SCHEDULE_MS,
  LOW_MEMORY_GRACE_MS,
  MIN_PINNED_IDLE_MS,
  MIN_WARM_LRU_AGE_MS,
  shouldRestoreAtBoot,
  sleepIdleMinutes,
  stepSleepMinutes,
  threadsToSleep,
  type SleepCandidate,
} from "./threadSleep";
import type { AgentRecovery, PaneRecovery } from "./workspaceRecovery";

const MINUTE = 60_000;
const NOW = 10_000 * MINUTE;

function candidate(overrides: Partial<SleepCandidate> & { termId: string }): SleepCandidate {
  return {
    eligible: true,
    pinned: false,
    active: false,
    running: false,
    inInbox: false,
    hasListeningPort: false,
    hasImminentSchedule: false,
    lastActiveAt: NOW - 10 * MINUTE,
    ...overrides,
  };
}

function agentRecovery(overrides: Partial<AgentRecovery> = {}): AgentRecovery {
  return {
    launch: {
      agent: "claude",
      program: "claude",
      env: {},
      wrapperArgs: [],
      forwardArgs: [],
      args: [],
      prompt: null,
      model: null,
      effort: null,
      resume: false,
      resumeId: "sess-1",
    },
    cwd: "H:/project",
    sessionId: "sess-1",
    draft: "",
    images: [],
    history: [],
    queued: [],
    items: [],
    usage: { inputTokens: 0, outputTokens: 0, costUsd: null, contextUsed: null },
    ...overrides,
  };
}

describe("thread sleep policy", () => {
  test("never suspends active, running, Inbox, port-owning, imminent-schedule, or ineligible threads", () => {
    const candidates: SleepCandidate[] = [
      candidate({ termId: "active", active: true }),
      candidate({ termId: "running", running: true }),
      candidate({ termId: "inbox", inInbox: true }),
      candidate({ termId: "dev-server", hasListeningPort: true }),
      candidate({ termId: "scheduled-soon", hasImminentSchedule: true }),
      candidate({ termId: "non-resumable", eligible: false }),
      candidate({ termId: "ordinary-idle" }),
    ];

    expect(threadsToSleep(candidates, { now: NOW, idleMinutes: 5 })).toEqual(["ordinary-idle"]);
    expect(threadsToSleep(candidates, { now: NOW, idleMinutes: 5, lowMemory: true })).toEqual([
      "ordinary-idle",
    ]);
    expect(threadsToSleep(candidates, { now: NOW, idleMinutes: 5, force: true })).toEqual([
      "ordinary-idle",
    ]);
  });

  test("suspends ordinary idle threads only after idleMinutes unless LRU cap triggers", () => {
    const candidates: SleepCandidate[] = [
      candidate({ termId: "fresh", lastActiveAt: NOW - 2 * MINUTE }),
      candidate({ termId: "border", lastActiveAt: NOW - 5 * MINUTE }),
      candidate({ termId: "old", lastActiveAt: NOW - 9 * MINUTE }),
    ];

    expect(threadsToSleep(candidates, { now: NOW, idleMinutes: 5 })).toEqual(["old", "border"]);
  });

  test("evicts excess warm idle unpinned threads in LRU order while respecting the short departure grace", () => {
    const candidates: SleepCandidate[] = [
      candidate({ termId: "t1", lastActiveAt: NOW - 4 * MINUTE }),
      candidate({ termId: "t2", lastActiveAt: NOW - 3 * MINUTE }),
      candidate({ termId: "t3", lastActiveAt: NOW - 2 * MINUTE }),
      candidate({ termId: "t4", lastActiveAt: NOW - (MIN_WARM_LRU_AGE_MS + 10_000) }),
      candidate({ termId: "t5", lastActiveAt: NOW - 20_000 }),
    ];

    // Idle timeout is 10m, so none expired by age, but 5 > maxWarmIdle (3) evicts the oldest two.
    expect(threadsToSleep(candidates, { now: NOW, idleMinutes: 10, maxWarmIdle: 3 })).toEqual([
      "t1",
      "t2",
    ]);

    // Rapidly switching through 5 threads inside 30s does not thrash recently departed threads.
    const rapid = candidates.map((entry, index) => ({
      ...entry,
      lastActiveAt: NOW - (5 - index) * 5_000,
    }));
    expect(threadsToSleep(rapid, { now: NOW, idleMinutes: 10, maxWarmIdle: 3 })).toEqual([]);
  });

  test("keeps pinned threads warm longer and excludes them from the ordinary LRU cap", () => {
    const candidates: SleepCandidate[] = [
      candidate({ termId: "pinned-warm", pinned: true, lastActiveAt: NOW - 12 * MINUTE }),
      candidate({
        termId: "pinned-stale",
        pinned: true,
        lastActiveAt: NOW - (MIN_PINNED_IDLE_MS + MINUTE),
      }),
      candidate({ termId: "u1", lastActiveAt: NOW - 4 * MINUTE }),
      candidate({ termId: "u2", lastActiveAt: NOW - 3 * MINUTE }),
      candidate({ termId: "u3", lastActiveAt: NOW - 2 * MINUTE }),
    ];

    expect(threadsToSleep(candidates, { now: NOW, idleMinutes: 5, maxWarmIdle: 3 })).toEqual([
      "pinned-stale",
    ]);
  });

  test("reclaims unpinned threads before pinned ones under low memory pressure", () => {
    const candidates: SleepCandidate[] = [
      candidate({ termId: "pinned-old", pinned: true, lastActiveAt: NOW - 10 * MINUTE }),
      candidate({ termId: "unpinned-recent", lastActiveAt: NOW - (LOW_MEMORY_GRACE_MS + 5_000) }),
      candidate({ termId: "just-left", lastActiveAt: NOW - 10_000 }),
    ];

    expect(threadsToSleep(candidates, { now: NOW, idleMinutes: 30, lowMemory: true })).toEqual([
      "unpinned-recent",
      "pinned-old",
    ]);
  });

  test("clamps and steps sleepIdleMinutes cleanly", () => {
    expect(sleepIdleMinutes(undefined)).toBe(DEFAULT_SLEEP_IDLE_MINUTES);
    expect(sleepIdleMinutes(0)).toBe(2);
    expect(sleepIdleMinutes(999)).toBe(60);
    expect(stepSleepMinutes(5, 1)).toBe(10);
    expect(stepSleepMinutes(5, -1)).toBe(2);
    expect(stepSleepMinutes(2, -1)).toBe(2);
    expect(stepSleepMinutes(60, 1)).toBe(60);
  });
});

describe("boot restore policy", () => {
  const idleAgent: PaneRecovery = { agent: agentRecovery() };
  const idleShell: PaneRecovery = { cwd: "H:/project", shell: "pwsh" };

  test("leaves ordinary idle saved agents and shells suspended at cold boot", () => {
    expect(
      shouldRestoreAtBoot({
        termId: "t1",
        saved: idleAgent,
        activeTerm: null,
        hasLiveNativeProcess: false,
        hasTriggeredSchedule: false,
        nextTimedAt: null,
        now: NOW,
      }),
    ).toBe(false);

    expect(
      shouldRestoreAtBoot({
        termId: "t2",
        saved: idleShell,
        activeTerm: null,
        hasLiveNativeProcess: false,
        hasTriggeredSchedule: false,
        nextTimedAt: NOW + 30 * MINUTE,
        now: NOW,
      }),
    ).toBe(false);
  });

  test("immediately restores surviving native processes, active work, goals, queues, visible thread, and imminent schedules", () => {
    expect(
      shouldRestoreAtBoot({
        termId: "reloaded",
        saved: idleAgent,
        activeTerm: null,
        hasLiveNativeProcess: true,
        hasTriggeredSchedule: false,
        nextTimedAt: null,
        now: NOW,
      }),
    ).toBe(true);

    expect(
      shouldRestoreAtBoot({
        termId: "visible",
        saved: idleAgent,
        activeTerm: "visible",
        hasLiveNativeProcess: false,
        hasTriggeredSchedule: false,
        nextTimedAt: null,
        now: NOW,
      }),
    ).toBe(true);

    expect(
      shouldRestoreAtBoot({
        termId: "codex-running",
        saved: { agent: agentRecovery({ activeWork: true }) },
        activeTerm: null,
        hasLiveNativeProcess: false,
        hasTriggeredSchedule: false,
        nextTimedAt: null,
        now: NOW,
      }),
    ).toBe(true);

    expect(
      shouldRestoreAtBoot({
        termId: "active-goal",
        saved: { agent: agentRecovery({ goal: { objective: "ship", status: "active" } }) },
        activeTerm: null,
        hasLiveNativeProcess: false,
        hasTriggeredSchedule: false,
        nextTimedAt: null,
        now: NOW,
      }),
    ).toBe(true);

    expect(
      shouldRestoreAtBoot({
        termId: "queued-unpaused",
        saved: {
          agent: agentRecovery({
            queued: [{ id: "q1", prompt: { text: "next", images: [] }, echoed: false }],
          }),
        },
        activeTerm: null,
        hasLiveNativeProcess: false,
        hasTriggeredSchedule: false,
        nextTimedAt: null,
        now: NOW,
      }),
    ).toBe(true);

    expect(
      shouldRestoreAtBoot({
        termId: "queued-paused",
        saved: {
          agent: agentRecovery({
            queuePaused: true,
            queued: [{ id: "q1", prompt: { text: "next", images: [] }, echoed: false }],
          }),
        },
        activeTerm: null,
        hasLiveNativeProcess: false,
        hasTriggeredSchedule: false,
        nextTimedAt: null,
        now: NOW,
      }),
    ).toBe(false);

    expect(
      shouldRestoreAtBoot({
        termId: "due-soon",
        saved: idleAgent,
        activeTerm: null,
        hasLiveNativeProcess: false,
        hasTriggeredSchedule: false,
        nextTimedAt: NOW + IMMINENT_SCHEDULE_MS,
        now: NOW,
      }),
    ).toBe(true);

    expect(
      shouldRestoreAtBoot({
        termId: "triggered",
        saved: idleAgent,
        activeTerm: null,
        hasLiveNativeProcess: false,
        hasTriggeredSchedule: true,
        nextTimedAt: null,
        now: NOW,
      }),
    ).toBe(true);
  });
});
