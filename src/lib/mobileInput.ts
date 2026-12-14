import type { MobileRemoteCommand } from "./ipc";

export type MobileInput = Pick<MobileRemoteCommand, "images" | "expectedMode"> & { text: string };

// A terminal id survives switching between a structured agent and its shell.
// An old prompt must never become a shell command. Older clients omit the mode.
export function mobileInputRoute(
  input: MobileInput,
  meta: { exited: boolean; agentUi: string | null } | null,
  hasSession: boolean,
  known: boolean,
): "wait" | "ignore" | "agent" | "shell" {
  if (meta?.exited || (!input.text.trim() && !input.images.length)) return "ignore";
  if (!meta) return known ? "wait" : "ignore";
  if (meta.agentUi || hasSession) {
    if (input.expectedMode === "terminal") return "ignore";
    return hasSession ? "agent" : "wait";
  }
  return input.expectedMode === "conversation" || input.images.length ? "ignore" : "shell";
}
