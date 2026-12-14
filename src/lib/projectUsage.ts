import { invoke } from "@tauri-apps/api/core";
import { projectKey } from "./threads";

interface AgentUsage {
  agent: string;
  threads: number;
  tokens: number;
}

interface UsageRow extends AgentUsage {
  path: string;
}

export interface ProjectUsage {
  tokens: number;
  threads: number;
  agents: AgentUsage[];
  /** All-time rank among folders with recorded tokens. Equal totals share a rank. */
  rank: number | null;
  projects: number;
}

function key(path: string) {
  // Codex can store Windows paths with a verbatim prefix.
  return projectKey(path.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, ""));
}

export function groupProjectUsage(rows: readonly UsageRow[]): Map<string, ProjectUsage> {
  const groups = new Map<string, ProjectUsage>();
  for (const { path, agent, tokens, threads } of rows) {
    if (!path || !agent || (!tokens && !threads)) continue;
    const id = key(path);
    let group = groups.get(id);
    if (!group) {
      group = { tokens: 0, threads: 0, agents: [], rank: null, projects: 0 };
      groups.set(id, group);
    }
    group.tokens += tokens;
    group.threads += threads;
    const existing = group.agents.find(row => row.agent === agent);
    if (existing) {
      existing.threads += threads;
      existing.tokens += tokens;
    } else {
      group.agents.push({ agent, threads, tokens });
    }
  }
  const ranked = [...groups.values()].filter(group => group.tokens > 0).sort((a, b) => b.tokens - a.tokens);
  for (const group of groups.values()) {
    group.agents.sort((a, b) => b.threads - a.threads || b.tokens - a.tokens || a.agent.localeCompare(b.agent));
    group.projects = ranked.length;
  }
  ranked.forEach((group, i) => {
    group.rank = group.tokens === ranked[i - 1]?.tokens ? ranked[i - 1].rank : i + 1;
  });
  return groups;
}

// Opening another preview during the first local scan should share its work.
let pending: Promise<Map<string, ProjectUsage>> | undefined;
let expiresAt = 0;

export async function loadProjectUsage(path: string): Promise<ProjectUsage> {
  if (!pending || Date.now() >= expiresAt) {
    expiresAt = Infinity;
    pending = invoke<UsageRow[]>("project_usage")
      .then(groupProjectUsage)
      .then(groups => {
        expiresAt = Date.now() + 30_000;
        return groups;
      })
      .catch(error => {
        pending = undefined;
        throw error;
      });
  }
  const groups = await pending;
  return groups.get(key(path)) ?? {
    tokens: 0, threads: 0, agents: [], rank: null,
    projects: groups.values().next().value?.projects ?? 0,
  };
}
