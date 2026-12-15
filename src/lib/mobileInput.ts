import type { MobileRemoteCommand } from "./ipc";

export type MobileInput = Pick<MobileRemoteCommand, "images" | "expectedMode"> & { text: string };

// A terminal id survives switching between a structured agent and its shell.
// An old prompt must never become a shell command. Older clients omit the mode.
export function mobileInputRoute(
  input: MobileInput,
  meta: { exited: boolean; agentUi: string | null; agent?: string | null; busy?: boolean } | null,
  hasSession: boolean,
  known: boolean,
  startingRaw = false,
): "wait" | "ignore" | "agent" | "shell" {
  if (meta?.exited || (!input.text.trim() && !input.images.length)) return "ignore";
  if (!meta) return known ? "wait" : "ignore";
  if (meta.agentUi || hasSession) {
    if (input.expectedMode === "terminal") return "ignore";
    return hasSession ? "agent" : "wait";
  }
  if (input.images.length) return "ignore";
  // The phone optimistically opens a conversation before the first snapshot.
  // A raw CLI owns the PTY only after the monitor has seen its child process.
  // The agent tag alone lingers briefly even after that process has exited.
  if (input.expectedMode === "conversation") {
    if (meta.agent && meta.busy) return "shell";
    return startingRaw ? "wait" : "ignore";
  }
  return "shell";
}
