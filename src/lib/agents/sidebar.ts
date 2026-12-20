import { waitingForBackgroundWork } from "./activity";
import type { AgentItem, AgentSessionState, AgentStatus } from "./types";

export function lastUserMessage(items: readonly AgentItem[] | undefined): number {
  if (!items) return 0;
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].kind === "user") return items[i].at ?? 0;
  }
  return 0;
}

// Only fields shown by the sidebar can invalidate it. During a turn the
// status replaces the timestamp and assistant text never affects the order.
export function agentRowFields(
  state: AgentSessionState,
  listed: AgentStatus | null,
  draft: boolean,
) {
  const status = state.authenticationRequired ? "waiting" : listed ?? state.status;
  return {
    agent: state.agent,
    program: state.program,
    label: state.label,
    sessionId: state.sessionId,
    draftThreadId: state.draftThreadId,
    status,
    draft,
    sleeping: listed === null,
    backgroundWait: listed !== null && waitingForBackgroundWork(state),
    pending: state.pending.length,
    firstPrompt: state.items.find(item => item.kind === "user")?.text,
    lastPromptAt: lastUserMessage(state.items),
    at: status === "idle" ? state.items.at(-1)?.at : undefined,
  };
}

export function sameAgentRow(a: ReturnType<typeof agentRowFields> | null, b: ReturnType<typeof agentRowFields> | null): boolean {
  if (!a || !b) return a === b;
  return (Object.keys(a) as (keyof typeof a)[]).every(key => a[key] === b[key]);
}
