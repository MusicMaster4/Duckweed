import * as agents from "./agents/session";
import type { AgentItem } from "./agents/types";
import { leaves, uidTime } from "./layout";
import * as terminals from "./terminals";
import type { Tab } from "./types";
import { workspaceRecovery } from "./workspaceRecovery";

function lastUserMessage(items: readonly AgentItem[] | undefined): number {
  if (!items) return 0;
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].kind === "user") return items[i].at ?? 0;
  }
  return 0;
}

/**
 * When the user last acted on a thread: the last message they sent (or the
 * start of their latest command in a raw terminal), or when the pane was
 * created, whichever is newest. Agent replies do not count, so a busy agent
 * does not jump ahead of a thread the user just wrote in.
 */
export function threadActivity(term: string, leafId: string): number {
  const items = agents.get(term)?.items ?? workspaceRecovery.get(term)?.agent?.items;
  // Raw terminals and CLI agents only report when the typed command or prompt started.
  const typed = items ? lastUserMessage(items) : terminals.getMeta(term)?.processStartedAt ?? 0;
  return Math.max(typed, uidTime(leafId));
}

/** A split thread is as recent as its most recent pane. */
export function tabActivity(tab: Tab): number {
  return Math.max(0, ...leaves(tab.root).map(node => threadActivity(node.term, node.id)));
}
