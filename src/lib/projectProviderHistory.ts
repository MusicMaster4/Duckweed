import { parseAgentLaunch, type AgentLaunch } from "./agents/launch";
import { withRememberedPreferences } from "./agents/preferences";
import type { AgentId, AgentItem } from "./agents/types";
import * as bus from "./bus";
import * as history from "./commandHistory";
import { readStoredValue, saveDurably } from "./durableStorage";
import { workspaceRecovery } from "./workspaceRecovery";

export interface ProjectProvider {
  agent: AgentId;
  program: string;
  model: string | null;
  at: number;
}

const KEY = "duckweed:project-providers:v1";

// Match project_describe.rs. A launcher may also recognize profile wrappers
// and desktop shortcuts that cannot be used as non-interactive executables.
const programs: Record<AgentId, string[]> = {
  codex: ["codex"],
  claude: ["claude", "claudex", "claude-code"],
  antigravity: ["agy", "antigravity", "antigravity-cli"],
  cursor: ["cursor-agent"],
  opencode: ["opencode", "opencode-ai"],
  grok: ["grok", "grok-build"],
};

function provider(row: ProjectProvider): ProjectProvider | null {
  if (!row || typeof row.agent !== "string" || !Object.hasOwn(programs, row.agent) ||
      typeof row.program !== "string" || !Number.isSafeInteger(row.at) || row.at <= 0) return null;
  const { agent, model, at } = row;
  const program = row.program.split(/[\\/]/).pop()!.replace(/\.(exe|cmd|bat|ps1)$/i, "").toLowerCase();
  if (!programs[agent].includes(program)) return null;
  // Keep namespaced model IDs (OpenCode), context suffixes and Cursor options.
  // Never substitute the CLI default for an invalid explicit selection.
  if (model !== null && (typeof model !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._:/@+\[\],=-]{0,199}$/.test(model) ||
      /^(?:[A-Za-z_]\w*=)|:\/|\/\/|\/\.\.?(\/|$)/.test(model) ||
      (agent === "codex" && /^codex-auto-review(?:er)?$/i.test(model)))) return null;
  return { agent, program, model, at };
}

function lastUserTime(items: AgentItem[]): number {
  let at = 0;
  for (const item of items) {
    if (item.kind === "user" && Number.isSafeInteger(item.at) && item.at > at) at = item.at;
  }
  return at;
}

type SessionSource = Pick<typeof import("./agents/session"),
  "activeTermIds" | "get" | "freshLaunch" | "subscribeTurnStart">;

/** Installing a CLI or setting preferences alone never opts it in. */
export function observeProviderHistory(sessions: SessionSource, onChange: (providers: ProjectProvider[]) => void): () => void {
  const recent = new Map<string, ProjectProvider>();
  const observed = new WeakSet<history.HistoryEntry>();
  let dirty = false;

  function remember(candidate: ProjectProvider) {
    const entry = provider(candidate);
    if (!entry) return;
    const key = entry.program + ":" + (entry.model ?? "");
    if ((recent.get(key)?.at ?? 0) >= entry.at) return;
    recent.set(key, entry);
    dirty = true;
  }

  function restore(raw: string | null) {
    if (!raw) return;
    try {
      const saved = JSON.parse(raw);
      if (Array.isArray(saved)) for (const row of saved) remember(row);
    } catch {
      // A damaged cache can be rebuilt from the workspace and shell history.
    }
  }

  function publish(initial = false) {
    if (!dirty && !initial) return;
    dirty = false;
    const entries = [...recent.values()].sort((a, b) => b.at - a.at);
    const raw = JSON.stringify(entries);
    const stored = readStoredValue(KEY);
    if (raw !== stored && (entries.length || stored !== null)) {
      try {
        (globalThis.window?.localStorage ?? globalThis.localStorage).setItem(KEY, raw);
      } catch {
        // The native copy can still succeed when the WebView is out of space.
      }
      saveDurably(KEY, raw);
    }
    onChange(entries);
  }

  function launchUsed(launch: AgentLaunch, at: number) {
    if (!at) return;
    const { agent, program, model } = launch.model ? launch : withRememberedPreferences(launch);
    remember({ agent, program, model, at });
  }

  function collectCommands() {
    for (const entry of history.list()) {
      if (observed.has(entry)) continue;
      observed.add(entry);
      try {
        const launch = parseAgentLaunch(entry.command);
        if (launch) launchUsed(launch, entry.at);
      } catch {
        // One malformed shell command must not block other providers.
      }
    }
  }

  function active(termId: string, at: number, submitted = false) {
    const launch = sessions.freshLaunch(termId);
    if (!launch) return;
    // At turn start the live model wins over any choice staged for a later prompt.
    const model = submitted ? launch.model : sessions.get(termId)?.model ?? launch.model;
    launchUsed({ ...launch, model }, at);
  }

  restore(readStoredValue(KEY));
  for (const [, pane] of workspaceRecovery.entries()) {
    const saved = pane.agent;
    if (!saved) continue;
    const model = saved.runtime?.state?.model ?? saved.launch.model;
    launchUsed({ ...saved.launch, model }, lastUserTime(saved.items));
  }
  for (const id of sessions.activeTermIds()) {
    active(id, lastUserTime(sessions.get(id)?.items ?? []));
  }
  collectCommands();
  publish(true);

  const offHistory = history.subscribe(() => {
    collectCommands();
    publish();
  });
  const offTurn = sessions.subscribeTurnStart(id => {
    active(id, Date.now());
    publish();
  });
  // Steering and queueing an accepted prompt may not start a separate turn.
  const offSent = bus.on("thread:sent", ({ termId }) => {
    active(termId, Date.now(), true);
    publish();
  });
  const onStorage = (event: StorageEvent) => {
    if (event.key !== KEY) return;
    restore(event.newValue);
    publish();
  };
  globalThis.window?.addEventListener?.("storage", onStorage);
  return () => {
    offHistory();
    offTurn();
    offSent();
    globalThis.window?.removeEventListener?.("storage", onStorage);
  };
}
