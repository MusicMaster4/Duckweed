import * as agents from "./agents/session";
import { leaves, uidTime } from "./layout";
import * as terminals from "./terminals";
import type { Tab } from "./types";
import { workspaceRecovery } from "./workspaceRecovery";

/**
 * When a thread last did something: its newest agent message, the start of
 * its latest shell command, or when the pane was created, whichever is newest.
 */
export function threadActivity(term: string, leafId: string): number {
  const items = agents.get(term)?.items ?? workspaceRecovery.get(term)?.agent?.items;
  return Math.max(items?.at(-1)?.at ?? 0, terminals.getMeta(term)?.processStartedAt ?? 0, uidTime(leafId));
}

/** A split thread is as recent as its most recent pane. */
export function tabActivity(tab: Tab): number {
  return Math.max(0, ...leaves(tab.root).map(node => threadActivity(node.term, node.id)));
}
