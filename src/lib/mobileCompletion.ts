import type { AgentId, AgentSessionState } from "./agents/types";

export interface AgentCompletionDetails {
  agent: AgentId;
  label: string;
  response: string | null;
  needsAttention: boolean;
  durationMs: number | null;
}

// Terminal ids survive a restart but the process counter restarts at zero.
// Give every Inbox event (including shell exits without an agent turn) its own
// phone receipt boundary. Date.now() is safe as both a JS integer and a Long.
export function nextMobileCompletionSeq(previous = 0, now = Date.now()) {
  return Math.max(previous + 1, now);
}

export const MOBILE_COMPLETION_DELAY_MS = 30_000;
export const SELECTED_TERMINAL_IDLE_MS = 60_000;

export function mobileCompletionDelay(unreadAtCompletion: boolean): number {
  return unreadAtCompletion ? MOBILE_COMPLETION_DELAY_MS : SELECTED_TERMINAL_IDLE_MS;
}

/** Select the final settled prose from the newest user turn for mobile history. */
export function completionDetailsFromState(
  state: AgentSessionState,
): AgentCompletionDetails {
  let userAt = -1;
  for (let index = state.items.length - 1; index >= 0; index -= 1) {
    if (state.items[index].kind === "user") {
      userAt = index;
      break;
    }
  }

  let response: string | null = null;
  for (let index = state.items.length - 1; index > userAt; index -= 1) {
    const item = state.items[index];
    if (item.kind !== "assistant") continue;
    const settled = item.text.trim();
    if (!settled) continue;
    response = settled;
    break;
  }

  return {
    agent: state.agent,
    label: state.label,
    response,
    needsAttention: state.status === "waiting",
    durationMs: state.lastWorkedForMs,
  };
}
