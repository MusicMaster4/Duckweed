import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { parseAgentLaunch } from "./agents/launch";
import { resetForTests } from "./agents/preferences";
import type { AgentSessionState } from "./agents/types";
import * as bus from "./bus";
import * as history from "./commandHistory";
import * as storage from "./durableStorage";
import { observeProviderHistory, type ProjectProvider } from "./projectProviderHistory";
import { workspaceRecovery, type PaneRecovery } from "./workspaceRecovery";

const key = "duckweed:project-providers:v1";
const saved = new Map<string, string>();
const commands: history.HistoryEntry[] = [];
const panes: [string, PaneRecovery][] = [];
const updates: ProjectProvider[][] = [];
const restore: (() => void)[] = [];
let turn: ((id: string) => void) | undefined;
let changed: (() => void) | undefined;

const launches = new Map<string, string>();
const active = new Map<string, AgentSessionState>();

function start() {
  restore.push(observeProviderHistory({
    activeTermIds: () => [...active.keys()],
    get: id => active.get(id) ?? null,
    freshLaunch: id => parseAgentLaunch(launches.get(id) ?? ""),
    subscribeTurnStart(fn) {
      turn = fn;
      return () => { turn = undefined; };
    },
  }, rows => updates.push(rows)));
}

function command(command: string, at: number) {
  commands.push({ command, at, cwd: "C:/private/project" });
}

beforeEach(() => {
  resetForTests();
  launches.clear();
  active.clear();
  saved.clear();
  commands.length = panes.length = updates.length = 0;
  const target = globalThis.window ?? globalThis;
  const original = Object.getOwnPropertyDescriptor(target, "localStorage");
  Object.defineProperty(target, "localStorage", {
    configurable: true,
    value: { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => saved.set(k, v) },
  });
  restore.push(() => {
    if (original) Object.defineProperty(target, "localStorage", original);
    else Reflect.deleteProperty(target, "localStorage");
  });
  const spies = [
    spyOn(storage, "readStoredValue").mockImplementation(k => saved.get(k) ?? null),
    spyOn(storage, "saveDurably").mockImplementation(() => {}),
    spyOn(history, "list").mockReturnValue(commands),
    spyOn(history, "subscribe").mockImplementation(fn => {
      changed = fn;
      return () => { changed = undefined; };
    }),
    spyOn(workspaceRecovery, "entries").mockReturnValue(panes),
  ];
  restore.push(() => spies.forEach(spy => spy.mockRestore()));
});

afterEach(() => {
  while (restore.length) restore.pop()!();
  resetForTests();
});

describe("project description provider history", () => {
  test("emits an empty list until real usage, even with a saved model preference", () => {
    resetForTests({ "claude:claude": { model: "sonnet", effort: null, accessMode: "default" } });
    command("claude --help", 1);
    command("echo codex", 2);
    start();
    expect(updates).toEqual([[]]);
    command("claude", 3);
    changed?.();
    expect(updates.at(-1)).toEqual([{ agent: "claude", program: "claude", model: "sonnet", at: 3 }]);
  });

  test("merges all distinct models by newest user timestamp, keeping wrappers separate", () => {
    saved.set(key, JSON.stringify([{ agent: "claude", program: "claude", model: "opus", at: 5 }]));
    command("claudex --model opus", 15);
    command("claude --model opus", 30);
    command("claude --model sonnet", 31);
    for (let i = 0; i < 20; i++) command("codex -m gpt-" + i, 40 + i);
    panes.push(["t", { agent: { launch: parseAgentLaunch("agy --model gemini-4"),
      items: [{ kind: "user", at: 35 }, { kind: "assistant", at: 999 }] } } as PaneRecovery]);
    panes.push(["empty", { agent: { launch: parseAgentLaunch("grok"), items: [] } } as PaneRecovery]);
    start();
    expect(updates[0]).toHaveLength(24);
    expect(updates[0][0]).toEqual({ agent: "codex", program: "codex", model: "gpt-19", at: 59 });
    expect(updates[0].slice(-4)).toEqual([
      { agent: "antigravity", program: "agy", model: "gemini-4", at: 35 },
      { agent: "claude", program: "claude", model: "sonnet", at: 31 },
      { agent: "claude", program: "claude", model: "opus", at: 30 },
      { agent: "claude", program: "claudex", model: "opus", at: 15 },
    ]);
  });

  test("stores only allowlisted names, safe models and timestamps", () => {
    saved.set(key, JSON.stringify([
      { agent: "codex", program: "claude", model: null, at: 60 },
      { agent: "constructor", program: "codex", model: null, at: 9 },
      { agent: "claude", program: "claude", model: "bad & input", at: 7 },
      { agent: "claude", program: "claude", model: "opus[1m]", at: 10, env: { TOKEN: "private" } },
      { agent: "cursor", program: "cursor-agent", model: "auto[effort=high]", at: 12 },
    ]));
    command('TOKEN=private "C:\\tools\\Codex.CMD" -m gpt-5 "private prompt"', 11);
    command("omx -m unsupported", 12);
    command("grok -m C:/private/path", 15);
    command("claude -m TOKEN=secret", 15);
    command("opencode --model vendor/model-v2", 16);
    command("codex --model codex-auto-reviewer", 17);
    command("codex -m " + "a".repeat(201), 20);
    start();
    expect(JSON.parse(saved.get(key)!)).toEqual([
      { agent: "opencode", program: "opencode", model: "vendor/model-v2", at: 16 },
      { agent: "cursor", program: "cursor-agent", model: "auto[effort=high]", at: 12 },
      { agent: "codex", program: "codex", model: "gpt-5", at: 11 },
      { agent: "claude", program: "claude", model: "opus[1m]", at: 10 },
    ]);
  });

  test("a live turn uses the active model and a later accepted message uses the staged selection", () => {
    launches.set("live", "claude -m opus");
    active.set("live", { model: "sonnet", items: [{ kind: "user", at: 12 }] } as AgentSessionState);
    start();
    expect(updates[0]).toEqual([{ agent: "claude", program: "claude", model: "sonnet", at: 12 }]);
    bus.emit("thread:sent", { termId: "live" });
    expect(updates.at(-1)?.map(row => row.model)).toEqual(["opus", "sonnet"]);
  });

  test("listens to real turns and sent messages, then unsubscribes cleanly", () => {
    saved.set(key, "not JSON");
    start();
    launches.set("a", "codex -m gpt-5");
    launches.set("b", "agy -m gemini");
    turn?.("a");
    bus.emit("thread:sent", { termId: "b" });
    expect(updates.at(-1)?.map(row => row.model).sort()).toEqual(["gemini", "gpt-5"]);
    const before = updates.length;
    restore.pop()!();
    launches.set("c", "claude -m opus");
    bus.emit("thread:sent", { termId: "c" });
    expect(turn).toBeUndefined();
    expect(changed).toBeUndefined();
    expect(updates.length).toBe(before);
  });
});
