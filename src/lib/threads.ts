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
    result[key] = legacy && tabColorHex(legacy) ? legacy : TAB_COLORS[(i * 7) % size].id;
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
  /** The foreground reply is ready but an owned process is still running. */
  backgroundWait?: boolean;
  at: number;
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

function isRunning(status: AgentStatus) {
  return status === "working" || status === "starting";
}

// A finished reply whose background work is still going stays in Running
// unless Settings sends it to the Inbox.
function runningInBackground(row: Thread, backgroundInInbox: boolean) {
  return !!row.backgroundWait && !backgroundInInbox && !isRunning(row.status) &&
    row.status !== "waiting" && row.status !== "error" && row.status !== "exited";
}

export function inFilter(row: Thread, filter: ThreadFilter, backgroundInInbox = false): boolean {
  switch (filter) {
    // An agent that resumes on its own belongs in Running until it stops again.
    case "Inbox": return row.status === "waiting" || row.status === "error" ||
      (!isRunning(row.status) && !runningInBackground(row, backgroundInInbox) &&
        (row.unread || !!row.reviewed || (backgroundInInbox && !!row.backgroundWait)));
    case "Running": return isRunning(row.status) || runningInBackground(row, backgroundInInbox);
    case "Scheduled": return !!row.after || row.scheduled.length > 0;
    case "Drafts": return !!row.draft;
    default: return true;
  }
}

export function projectKey(path: string) {
  return normalizeProjectPath(path) || path;
}

// The saved order is chronological, so projects can be interleaved.
// Keyboard navigation should follow the same grouping as the sidebar.
export function navigationOrder(tabs: Tab[], pinnedProjects: readonly string[] = []): Tab[] {
  const groups = new Map<string, Tab[]>([[":pinned", []]]);
  for (const path of pinnedProjects) groups.set(projectKey(path), []);
  for (const tab of tabs) {
    const key = tab.pinned ? ":pinned" : projectKey(tab.project?.path ?? "");
    const group = groups.get(key) ?? [];
    group.push(tab);
    groups.set(key, group);
  }
  return [...groups.values()].flat();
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
