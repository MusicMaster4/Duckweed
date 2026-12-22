import { hasActiveSubagents } from "./subagents";
import type { AgentItem, AgentSessionState, AgentStatus, AgentRuntimeTask } from "./types";

function isActiveTask(task: AgentRuntimeTask): boolean {
  return task.status === "running" || task.status === "pending" || task.status === "blocked";
}

/** Suspension also protects pending provider checklists and blocked tasks. */
export function hasRuntimeWork(state: AgentSessionState): boolean {
  return state.hasBackgroundProcess === true || !!state.runtimeTasks?.some(isActiveTask);
}

/** Claude also publishes its checklist as tasks. A to-do is not a process. */
export function hasBackgroundWork(state: AgentSessionState, includeStalled = true): boolean {
  return state.hasBackgroundProcess === true || !!state.runtimeTasks?.some(task =>
    isActiveTask(task) && (includeStalled || !task.stalledPid) && (task.kind === "terminal" || task.kind === "workflow" ||
      (task.kind === "task" && state.agent !== "claude")));
}

export function waitingForBackgroundWork(state: AgentSessionState | null): boolean {
  return state?.status === "idle" && !state.authenticationRequired &&
    // A stalled shell still needs close and suspension protection.
    hasBackgroundWork(state, false) && !hasActiveSubagents(state.items);
}

/**
 * True during a foreground turn or delegated work. A background wait is
 * separate because the provider can still accept another message.
 */
export function agentHasUnfinishedWork(
  status: AgentStatus,
  items?: readonly AgentItem[],
): boolean {
  if (status === "starting" || status === "working" || status === "waiting") {
    return true;
  }
  return status === "idle" && hasActiveSubagents(items);
}

/** Include background processes in close warnings without blocking the composer. */
export function agentHasCloseBlockingWork(state: AgentSessionState): boolean {
  return agentHasUnfinishedWork(state.status, state.items) ||
    (state.status === "idle" && hasBackgroundWork(state));
}
