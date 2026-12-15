import { invoke } from "@tauri-apps/api/core";

// The key lives in the system credential store and never comes back through
// IPC. The WebView can only ask whether one is saved, replace it, or run a
// bounded completion with it.

export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high";

export interface CompletionRequest {
  model: string;
  system: string;
  user: string;
  effort: ReasoningEffort;
  maxTokens: number;
}

const listeners = new Set<() => void>();

export function openRouterKeyPresent(): Promise<boolean> {
  return invoke<boolean>("openrouter_key_present");
}

/** Save the key, or remove it when `key` is empty. */
export async function setOpenRouterKey(key: string): Promise<void> {
  await invoke<void>("openrouter_key_set", { key });
  for (const listener of [...listeners]) listener();
}

/** Called after the key was saved or removed anywhere in the app. */
export function subscribeOpenRouterKey(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Returns the assistant text. Rejects with a short, user-safe message. */
export function openRouterComplete(request: CompletionRequest): Promise<string> {
  return invoke<string>("openrouter_complete", { request });
}
