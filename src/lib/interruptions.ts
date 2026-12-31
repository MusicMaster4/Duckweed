import { waitingForBackgroundWork } from "./agents/activity";
import { hasActiveSubagents } from "./agents/subagents";
import type { AgentSessionState } from "./agents/types";
import { workspaceRecovery, type AgentRecovery, type PaneRecovery } from "./workspaceRecovery";

/**
 * Threads that were working when Duckweed ended without an exit: a crash, a
 * power cut, or the system closing it. Each keeps its mark in the recovery
 * record until the user continues or settles it, so another restart in
 * between cannot lose it.
 */

/** Whether the last checkpoint shows work that the exit cut short. */
function wasWorking(agent: AgentRecovery): boolean {
  if (agent.activeWork !== true || !agent.items.some(item => item.kind === "user")) return false;
  const state = agent.runtime?.state;
  if (!state) return true;
  // A leftover to-do list also counts as active work, but nothing was running.
  return state.status === "working" || state.status === "waiting" || hasActiveSubagents(agent.items) ||
    waitingForBackgroundWork({ ...state, items: agent.items, pending: [] } as AgentSessionState);
}

/** Interrupted threads and when each was last seen active. */
export function findInterrupted(
  panes: Iterable<readonly [string, PaneRecovery | undefined]>,
  live: ReadonlySet<string>,
  now: number,
): Map<string, number> {
  const found = new Map<string, number>();
  for (const [term, pane] of panes) {
    // An agent that outlived the page is still working.
    if (!pane?.agent || live.has(term) || !wasWorking(pane.agent)) continue;
    found.set(term, pane.agent.items.at(-1)?.at || now);
  }
  return found;
}

let marks: ReadonlyMap<string, number> = new Map();
const listeners = new Set<() => void>();

function publish(next: ReadonlyMap<string, number>) {
  marks = next;
  for (const listener of [...listeners]) listener();
}

export function getInterrupted(): ReadonlyMap<string, number> {
  return marks;
}

export function subscribeInterrupted(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Bring back marks from earlier runs that nobody has answered yet. */
export function restoreInterrupted(terms: readonly string[]): void {
  const next = new Map<string, number>();
  for (const term of terms) {
    const at = workspaceRecovery.get(term)?.interruptedAt;
    if (at) next.set(term, at);
  }
  publish(next);
}

export function markInterrupted(found: ReadonlyMap<string, number>): void {
  if (!found.size) return;
  for (const [term, interruptedAt] of found) workspaceRecovery.update(term, { interruptedAt });
  // Restoring the agents replaces the checkpoint this was read from.
  workspaceRecovery.flush();
  publish(new Map([...marks, ...found]));
}

export function clearInterrupted(term: string): void {
  if (!marks.has(term)) return;
  // A closed thread has no record left, and must not get a new one.
  if (workspaceRecovery.get(term)) workspaceRecovery.update(term, { interruptedAt: null });
  const next = new Map(marks);
  next.delete(term);
  publish(next);
}
