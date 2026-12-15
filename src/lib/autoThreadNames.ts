import { leaves } from "./layout";
import type { CompletionRequest } from "./openrouter";
import { cleanThreadTitle, threadTitleRequest } from "./threadNaming";
import { HANDOFFS, splitContinuation } from "./threads";
import type { Tab } from "./types";

// Orchestration for automatic thread names. Kept free of React and IPC so the
// whole decision path is testable; useThreadNaming only wires it to the app.

/** A title the app chose (a terminal number or the folder name), not the user. */
export function isAutoTitle(tab: Tab): boolean {
  return /^Terminal \d+$/.test(tab.title) || tab.title === tab.project?.name;
}

/**
 * What the user actually typed. Handoff context appended by the composer is
 * dropped, and the bare "Continue" handoff falls back to the original request,
 * matching how promptTitle builds the default name.
 */
export function typedPrompt(text: string): string {
  const { prompt, excerpt } = splitContinuation(text);
  if (prompt.trim() === HANDOFFS.Continue && excerpt) {
    return excerpt.replace(/^Request\n/, "").split("\n\nResponse\n", 1)[0].trim();
  }
  return prompt.trim();
}

/** The single-thread tab that owns `term`, if any. */
export function tabForTerm(tabs: readonly Tab[], term: string): Tab | undefined {
  return tabs.find(tab => {
    const nodes = leaves(tab.root);
    // A tab title covers every pane in it. Name only one-conversation tabs.
    return nodes.length === 1 && nodes[0].term === term;
  });
}

/**
 * Apply a generated name, but only if the thread still exists and its title
 * is still automatic now. Returns the same array when nothing changes.
 */
export function withGeneratedTitle(tabs: Tab[], term: string, title: string): Tab[] {
  const tab = tabForTerm(tabs, term);
  if (!tab || !isAutoTitle(tab)) return tabs;
  return tabs.map(t => t === tab ? { ...t, title } : t);
}

export interface ThreadNamingDeps {
  complete: (request: CompletionRequest) => Promise<string>;
  /** Latest committed tabs. */
  tabs: () => readonly Tab[];
  /** Must re-check with {@link withGeneratedTitle} against the newest state. */
  apply: (term: string, title: string) => void;
  /** Terms already handled during this run. */
  requested: Set<string>;
}

/** Resolves to the applied candidate, or null when the default name stays. */
export async function nameThread(term: string, text: string, deps: ThreadNamingDeps): Promise<string | null> {
  if (deps.requested.has(term)) return null;
  deps.requested.add(term);
  // A thread opened from the launcher may not be committed yet. Then the check
  // happens only when the answer arrives.
  const tab = deps.tabs().find(t => leaves(t.root).some(node => node.term === term));
  if (tab && (!isAutoTitle(tab) || leaves(tab.root).length !== 1)) return null;
  const request = threadTitleRequest(typedPrompt(text));
  if (!request) return null;
  let raw: string;
  try {
    raw = await deps.complete(request);
  } catch (error) {
    console.warn("Automatic thread name failed:", error);
    return null;
  }
  const title = cleanThreadTitle(raw);
  if (!title) return null;
  deps.apply(term, title);
  return title;
}
