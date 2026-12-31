import type { AgentLaunch } from "./agents/launch";
import type { AgentId, AgentItem, AgentStatus, AgentSessionState } from "./agents/types";
import { normalizeProjectPath } from "./agents/history";
import type { ScheduledSend, TimedSend } from "./scheduledSend";
import { leaves, uid } from "./layout";
import { TAB_COLORS, tabColorHex } from "./tabColors";
import type { Tab } from "./types";

// Old workspaces key drafts and schedules by terminal, checklists by tab.
// Keep both keys for the previously focused thread.
export function flattenThreads(tabs: Tab[], savedTitle: (term: string) => string | undefined = () => undefined): Tab[] {
  return tabs.flatMap(tab => {
    const nodes = leaves(tab.root);
    const primary = nodes.find(n => n.id === tab.activeLeaf) ?? nodes[0];
    return nodes.map((root, index) => ({
      ...tab,
      id: root === primary ? tab.id : uid("tab"),
      title: (root === primary && tab.title !== tab.project?.name && !/^Terminal \d+$/.test(tab.title)
        ? tab.title : savedTitle(root.term)) || tab.project?.name || `Terminal ${index + 1}`,
      root: { kind: "leaf" as const, id: root.id, term: root.term }, activeLeaf: root.id,
      pinned: !!(tab.pinned || root.pinned),
    }));
  });
}

export type ProjectColors = Record<string, string>;

// Keep the first project of each color and drop the rest, so they can be
// assigned again from a larger palette.
export function releaseRepeatedColors(saved: ProjectColors): ProjectColors {
  const seen = new Set<string>();
  return Object.fromEntries(Object.entries(saved).filter(([, color]) => !seen.has(color) && seen.add(color)));
}

// Space successive assignments around the palette. Remember the assignment
// even when the last thread of a project closes.
export function assignProjectColors(tabs: Tab[], saved: ProjectColors, recents: string[] = []): ProjectColors {
  // Keep the saved reference when nothing changed. New paths share one
  // palette pass, even when restoring thousands of projects at once.
  let result = saved;
  let used: Set<string> | undefined;
  let count = 0;
  function assign(path: string, legacy?: string | null) {
    const key = projectKey(path);
    if (tabColorHex(result[key])) return;
    if (!used) {
      const colors = Object.values(saved);
      count = colors.length;
      used = new Set(colors);
      result = { ...saved };
    }
    const size = TAB_COLORS.length;
    let i = count;
    while (used.size < size && used.has(TAB_COLORS[(i * 7) % size].id)) i++;
    if (!Object.hasOwn(result, key)) count++;
    result[key] = legacy && tabColorHex(legacy) && !used.has(legacy) ? legacy : TAB_COLORS[(i * 7) % size].id;
    used.add(result[key]);
  }
  for (const tab of tabs) if (tab.project) assign(tab.project.path, tab.color || tab.group?.color);
  recents.forEach(path => assign(path));
  return result;
}

export interface ThreadRequest {
  mode: "worktree" | "new" | "history" | "handoff";
  path?: string;
  agent?: AgentId;
  term?: string;
}

export interface ThreadStart {
  path: string;
  agent: AgentId | null;
  projectLaunch?: AgentLaunch;
  draft?: string;
  resume?: { id: string; title: string };
  send?: boolean;
  switchFrom?: string;
  worktree?: string;
  destination?: { term: string; sessionId: string };
}

export interface Thread {
  term: string;
  leaf: string;
  tab: Tab;
  title: string;
  project: string;
  agent: AgentId | null;
  rawAgent?: string | null;
  label: string;
  program?: string;
  status: AgentStatus;
  unread: boolean;
  reviewed?: boolean;
  /** Duckweed closed unexpectedly while this thread was working. */
  interrupted?: boolean;
  /** The foreground reply is ready but an owned process is still running. */
  backgroundWait?: boolean;
  at: number;
  /** Latest message, command or creation time. Orders the sidebar. */
  activeAt?: number;
  sessionId: string | null;
  draftThreadId?: string;
  /** Text or images typed into the composer and not sent yet. */
  draft?: boolean;
  scheduled: readonly TimedSend[];
  after: ScheduledSend | null;
  pending: number;
  hasContext: boolean;
  /** True when the thread's process is suspended to save memory and resumes on open. */
  sleeping?: boolean;
}

export type ThreadFilter = "All" | "Drafts" | "Running" | "Inbox" | "Scheduled";

// Restoring an interrupted thread starts its agent, but its work stays stopped.
function isRunning(row: Thread) {
  return row.status === "working" || (row.status === "starting" && !row.interrupted);
}

// A finished reply whose background work is still going stays in Running
// unless Settings sends it to the Inbox.
function runningInBackground(row: Thread, backgroundInInbox: boolean) {
  return !!row.backgroundWait && !backgroundInInbox && !row.interrupted && !isRunning(row) &&
    row.status !== "waiting" && row.status !== "error" && row.status !== "exited";
}

export function inFilter(row: Thread, filter: ThreadFilter, backgroundInInbox = false): boolean {
  switch (filter) {
    // An agent that resumes on its own belongs in Running until it stops again.
    case "Inbox": return row.status === "waiting" || row.status === "error" ||
      (!isRunning(row) && !runningInBackground(row, backgroundInInbox) &&
        (row.unread || !!row.interrupted || !!row.reviewed || (backgroundInInbox && !!row.backgroundWait)));
    case "Running": return isRunning(row) || runningInBackground(row, backgroundInInbox);
    case "Scheduled": return !!row.after || row.scheduled.length > 0;
    case "Drafts": return !!row.draft;
    default: return true;
  }
}

export function projectKey(path: string) {
  return normalizeProjectPath(path) || path;
}

/**
 * Pinned threads come first, then pinned projects in pin order, then the
 * project whose latest thread is the most recent. Inside a group the most
 * recent thread leads. Ties keep the input order, so the sort is stable.
 */
export function recentFirst<T>(items: readonly T[], group: (item: T) => string, at: (item: T) => number,
  pinnedProjects: Iterable<string> = []): T[] {
  const groups = new Map<string, { items: T[]; at: number }>([[":pinned", { items: [], at: 0 }]]);
  const pins = new Set<string>();
  for (const path of pinnedProjects) {
    const key = projectKey(path);
    pins.add(key);
    if (!groups.has(key)) groups.set(key, { items: [], at: 0 });
  }
  for (const item of items) {
    const key = group(item);
    const entry = groups.get(key) ?? { items: [], at: 0 };
    entry.items.push(item);
    entry.at = Math.max(entry.at, at(item));
    groups.set(key, entry);
  }
  const fixed = (key: string) => key === ":pinned" || pins.has(key);
  return [...groups].sort(([a, x], [b, y]) => fixed(a) || fixed(b) ? Number(fixed(b)) - Number(fixed(a)) : y.at - x.at)
    .flatMap(([, entry]) => entry.items.map(item => [item, at(item)] as const)
      .sort((x, y) => y[1] - x[1]).map(([item]) => item));
}

// Keyboard navigation follows the same grouping and recency as the sidebar.
export function navigationOrder(tabs: Tab[], pinnedProjects: readonly string[] = [],
  activity: (tab: Tab) => number = () => 0): Tab[] {
  const at = new Map(tabs.map(tab => [tab.id, activity(tab)]));
  return recentFirst(tabs, tab => tab.pinned ? ":pinned" : projectKey(tab.project?.path ?? ""),
    tab => at.get(tab.id) ?? 0, pinnedProjects);
}

/**
 * Phone order. Like the sidebar, projects and their threads go most recent
 * first, but a pinned thread stays inside its project: the phone lists it
 * first there instead of in a separate group.
 */
export function mobileThreadOrder(tabs: Tab[], pinnedProjects: readonly string[],
  activity: (tab: Tab) => number): Tab[] {
  const at = new Map(tabs.map(tab => [tab.id, activity(tab)]));
  return recentFirst(tabs, tab => projectKey(tab.project?.path ?? ""), tab => at.get(tab.id) ?? 0, pinnedProjects);
}

export function threadGroups(rows: Thread[], query: string, filter: ThreadFilter, name?: (path: string) => string,
  backgroundInInbox = false) {
  const words = query.trim().toLowerCase().split(/\s+/);
  const groups = new Map<string, Thread[]>();
  for (const row of rows) {
    if (!inFilter(row, filter, backgroundInInbox)) continue;
    const search = [row.title, row.label, row.tab.title, row.project, name?.(row.project), row.tab.group?.name, row.tab.project?.branch]
      .join(" ").toLowerCase();
    if (!words.every(word => search.includes(word))) continue;
    const key = row.tab.pinned ? ":pinned" : projectKey(row.project);
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  return [...groups].sort(([a], [b]) => Number(b === ":pinned") - Number(a === ":pinned"));
}

export function splitContinuation(text: string) {
  const marker = /\n\nPrevious conversation with ([^\r\n]{1,80})\n\n/.exec(text);
  if (!marker) return { prompt: text };
  return {
    prompt: text.slice(0, marker.index),
    label: marker[1],
    excerpt: text.slice(marker.index + marker[0].length),
  };
}

export function promptTitle(text: string) {
  const { prompt, excerpt } = splitContinuation(text);
  const title = prompt === HANDOFFS.Continue && excerpt
    ? excerpt.replace(/^Request\n/, "").split("\n\nResponse\n", 1)[0]
    : prompt;
  return title.replace(/<\|speaker:\d+\|>/g, "").replace(/\s+/g, " ").trim().slice(0, 110);
}

export function threadTitle(tab: Tab, first?: string, agent?: string | null, shell?: string) {
  if (tab.title !== tab.project?.name && !/^Terminal \d+$/.test(tab.title)) return tab.title;
  return (first && promptTitle(first)) || agent || (tab.project ? shell || "Terminal" : "Get started");
}

export const FOLLOW_UPS = {
  Continue: "Continue from where you stopped. Check what is still unfinished, try another approach if blocked, and verify the result.",
  Verify: "Review the current changes against the original request. Run the relevant checks and report any gaps or regressions with evidence.",
  "Check UI": "Run the app and inspect the result at desktop and narrow widths. Check interactions, clipping and console errors. Report what you verified.",
};

export const RESUME_INTERRUPTED = "Duckweed closed unexpectedly and interrupted your work. Continue from where you stopped. " +
  "First check the current state of the files and of any command that was running, because the last step may be incomplete.";

export const HANDOFFS = {
  Continue: FOLLOW_UPS.Continue,
  Review: "Independently review the changes against the request below. Check the working tree and run relevant tests. Report concrete findings without editing files.",
  Implement: "Use the context below to finish the implementation in this workspace. Check existing changes first, preserve them and verify the result.",
};

// Include only visible conversation text. Never relay tool output, reasoning,
// unsent drafts or attachment bytes. The user can edit the result before sending.
export function handoffContext(items: readonly AgentItem[]) {
  const messages = items.filter(item => (item.kind === "assistant" && !item.streaming || item.kind === "user") && item.text.trim());
  const first = messages.find(item => item.kind === "user");
  const selected = new Set([first, ...messages.slice(-4)]);
  return [...selected].flatMap(item => {
    if (!item || (item.kind !== "assistant" && item.kind !== "user")) return [];
    const text = item.text.trim();
    return [(item.kind === "user" ? "Request" : "Response") + "\n" +
      (text.length > 3200 ? text.slice(0, 1550) + "\n[Excerpt shortened]\n" + text.slice(-1550) : text)];
  }).join("\n\n");
}

export function continuationFrom(source?: Pick<AgentSessionState, "continuation" | "items" | "label"> | null) {
  if (!source) return;
  const text = handoffContext(source.items);
  // Switching an unsent draft again keeps just the original attachment.
  return text ? { label: source.label, text } : source.continuation;
}

export function continuationPrompt(text: string, continuation?: AgentSessionState["continuation"]) {
  if (!continuation?.text.trim() || text.trimStart().startsWith("/")) return text;
  return [text.trim() || HANDOFFS.Continue, "Previous conversation with " + continuation.label,
    continuation.text.trim()].join("\n\n");
}
