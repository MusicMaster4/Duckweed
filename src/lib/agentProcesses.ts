import type { AgentItem } from "./agents/types";
import type { AppProcess } from "./ipc";

/** Agents bring their helpers up with themselves, within this long. */
const TOOLING_GRACE_MS = 20_000;

/**
 * True for a process an agent runs for its own use rather than for the user.
 *
 * Every agent starts a few MCP servers and runtime helpers. They are real
 * processes, but they are the agent, not work it left behind, and a dozen of
 * them bury the one dev server the list exists to show. A name gives most of
 * them away. For unnamed helpers, compare startup with any live prompt.
 * A launch that already included a prompt can start real work immediately.
 */
export function isAgentTooling(process: AppProcess, listening: boolean, items?: readonly AgentItem[]): boolean {
  if (process.owner_kind !== "agent" || process.depth !== 0) return false;
  const text = `${process.name} ${process.command ?? ""}`;
  if (/(^|[^a-z])mcp([^a-z]|$)|modelcontextprotocol|app-server/i.test(text)) return true;
  // Claude starts its persistent search helper on the first search, which
  // can be minutes into a turn. Its executable can be Claude itself.
  if (/^(?:claude|rg)(?:\.exe)?$/i.test(process.name) &&
      /^(?:"[^"]+"|\S+)\s+--ant-search-server(?:\s|$)/.test(process.command ?? "")) return true;
  // A server someone can open is worth showing however early it started.
  if (listening) return false;
  const { started_at: start, owner_started_at: owner } = process;
  if (start === null || owner === null || start - owner >= TOOLING_GRACE_MS) return false;
  return !items?.some(item => item.kind === "user" && item.at >= owner && item.at <= start);
}

/** A provider may return its foreground reply without reporting its jobs.
 * Inspect the same top-level jobs as Processes, ignoring helper subtrees. */
export function backgroundProcessOwners(
  processes: readonly AppProcess[],
  items: (owner: string) => readonly AgentItem[] | undefined,
  stalled: ReadonlySet<number> = new Set(),
): Set<string> {
  const owners = new Set<string>();
  for (const process of processes) {
    if (process.owner_kind !== "agent" || process.depth !== 0) continue;
    if (!stalled.has(process.pid) && !isAgentTooling(process, false, items(process.owner_id))) owners.add(process.owner_id);
  }
  return owners;
}
