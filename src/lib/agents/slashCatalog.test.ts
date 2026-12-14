import { describe, expect, test } from "bun:test";

import { AGENT_IDS } from "./catalog";
import { canResume } from "./history";
import {
  fallbackCommands,
  fallbackModels,
  formatSessionUsage,
  GUIDED_ARG_COMMANDS,
  INLINE_ARG_COMMANDS,
  isNewChatCommand,
  mergeCommands,
  refreshClaudeModelLabels,
} from "./slashCatalog";
import { effortsFor, shortModelLabel, findModelChoice } from "./types";

describe("slashCatalog", () => {
  test("every agent has at least /model in its fallback commands", () => {
    for (const agent of AGENT_IDS) {
      expect(fallbackCommands(agent).some((command) => command.name === "/model")).toBe(true);
    }
  });

  test("every agent exposes native logout", () => {
    for (const agent of AGENT_IDS) {
      const names = fallbackCommands(agent).map((command) => command.name);
      expect(names).toContain("/logout");
      if (agent === "codex") expect(names).toContain("/login");
      else expect(names).not.toContain("/login");
    }
  });

  test("offers app-owned /usage to every agent", () => {
    for (const agent of AGENT_IDS) {
      expect(fallbackCommands(agent).some((command) => command.name === "/usage")).toBe(true);
    }
  });

  test("offers app-owned /new to every custom agent", () => {
    for (const agent of AGENT_IDS) {
      const commands = fallbackCommands(agent);
      expect(commands.some((command) => command.name === "/new")).toBe(true);
      expect(
        commands.filter((command) => command.name.startsWith("/n")).map((command) => command.name),
      ).toContain("/new");
    }
    expect(fallbackCommands("claude", "claudex").some((command) => command.name === "/new")).toBe(
      true,
    );
  });

  test("offers /fast only to Codex", () => {
    expect(fallbackCommands("codex").some((command) => command.name === "/fast")).toBe(true);
    for (const agent of ["claude", "grok", "opencode", "cursor", "antigravity"] as const) {
      expect(fallbackCommands(agent).some((command) => command.name === "/fast")).toBe(false);
    }
  });

  test("offers the same side-question aliases for Claude and Codex", () => {
    const sideCommands = (agent: "claude" | "codex", program?: string) =>
      fallbackCommands(agent, program).filter(({ name }) => name === "/btw" || name === "/side");
    const claude = sideCommands("claude");
    expect(claude.map(({ name }) => name).sort()).toEqual(["/btw", "/side"]);
    expect(sideCommands("codex")).toEqual(claude);
    expect(sideCommands("claude", "claudex")).toEqual(claude);
    expect(claude[0].description).toBe(claude[1].description);
    expect(
      mergeCommands(fallbackCommands("claude"), [{ name: "/btw", description: "Native side question" }])
        .map(({ name }) => name),
    ).toEqual(expect.arrayContaining(["/btw", "/side"]));
    for (const agent of ["grok", "opencode", "cursor"] as const) {
      const commands = fallbackCommands(agent).map((command) => command.name);
      expect(commands).not.toContain("/side");
      expect(commands).not.toContain("/btw");
    }
  });

  test("offers /goal only where the harness can dispatch it", () => {
    expect(fallbackCommands("codex").some((command) => command.name === "/goal")).toBe(true);
    expect(fallbackCommands("claude").some((command) => command.name === "/goal")).toBe(true);
    for (const agent of ["grok", "opencode", "cursor"] as const) {
      expect(fallbackCommands(agent).some((command) => command.name === "/goal")).toBe(false);
    }

    // ACP has no standard goal RPC. A compatible harness advertises the
    // command live, at which point the shared composer exposes it.
    expect(
      mergeCommands(fallbackCommands("grok"), [
        { name: "/goal", description: "Manage a long-running goal" },
      ]).find((command) => command.name === "/goal"),
    ).toEqual({ name: "/goal", description: "Manage a long-running goal" });
  });

  test("accepts /n as a direct new-chat alias", () => {
    expect(isNewChatCommand("/new")).toBe(true);
    expect(isNewChatCommand("/NEW ")).toBe(true);
    expect(isNewChatCommand("/n")).toBe(true);
    expect(isNewChatCommand("/next")).toBe(false);
  });

  test("formats partial and empty usage without depending on a CLI", () => {
    expect(
      formatSessionUsage({
        inputTokens: 12_400,
        outputTokens: 600,
        contextUsed: 0.42,
        costUsd: 0.091,
      }),
    ).toBe("Usage this session · 12.4k input · 600 output · 13.0k total · 42% context · $0.09");
    expect(
      formatSessionUsage({
        inputTokens: 0,
        outputTokens: 0,
        contextUsed: null,
        costUsd: null,
      }),
    ).toContain("no token data");
  });

  test("claude fallback aliases do not pin model versions", () => {
    const models = fallbackModels("claude");
    expect(models.map((model) => model.id)).toEqual([
      "default", "opus", "fable", "sonnet", "haiku", "opus[1m]",
    ]);
    expect(models.find((model) => model.id === "opus")?.label).toBe("Opus");
    expect(models.find((model) => model.id === "opus[1m]")?.label).toBe("Opus (1M context)");
    expect(models.find((model) => model.id === "fable")?.label).toBe("Fable");
    expect(models[0].efforts).toEqual(
      expect.arrayContaining(["low", "medium", "high", "xhigh", "max", "auto", "ultracode"]),
    );
    expect(fallbackModels("codex")).toEqual([]);
  });

  test("refreshes Claude aliases from a versioned init id without touching other families", () => {
    const models = refreshClaudeModelLabels(fallbackModels("claude"), "claude-opus-5-6-20260923[1m]");
    expect(models.find((model) => model.id === "opus")?.label).toBe("Opus 5.6");
    expect(models.find((model) => model.id === "opus[1m]")?.label).toBe("Opus 5.6 (1M context)");
    expect(models.find((model) => model.id === "fable")?.label).toBe("Fable");
    expect(refreshClaudeModelLabels(models, "gpt-5.6-sol")).toBe(models);
  });

  test("claudex seeds proxy models instead of Anthropic aliases", () => {
    const models = fallbackModels("claude", "claudex");
    const ids = models.map((model) => model.id);
    expect(ids).toEqual(["gpt-5.6-sol", "grok-4.5", "or/selected"]);
    expect(ids).not.toContain("opus");
    expect(ids).not.toContain("sonnet");
    // Same Claude effort surface — Claudex enables effort on the wrapped CLI.
    expect(models[0].efforts).toEqual(
      expect.arrayContaining(["low", "medium", "high", "xhigh", "max", "auto"]),
    );
    expect(
      fallbackCommands("claude", "claudex").find((command) => command.name === "/resume")
        ?.description,
    ).toContain("Claudex");
  });

  test("guided arg commands are exactly model and effort", () => {
    expect([...GUIDED_ARG_COMMANDS].sort()).toEqual(["/effort", "/model"]);
  });

  test("side commands keep autocomplete open for an inline question", () => {
    expect([...INLINE_ARG_COMMANDS].sort()).toEqual(["/btw", "/side"]);
  });

  test("/resume is offered exactly where a session can be found and resumed", () => {
    for (const agent of AGENT_IDS) {
      const has = fallbackCommands(agent).some((command) => command.name === "/resume");
      expect(has).toBe(canResume(agent));
    }
  });

  test("a pane only ever sees its own agent's commands", () => {
    // The failure this guards against is a Grok pane offering to resume a
    // Claude session: the command would either fail or be chatted to the model.
    const grok = fallbackCommands("grok").map((command) => command.name);
    const claude = fallbackCommands("claude").map((command) => command.name);
    expect(grok).toContain("/session-info");
    expect(claude).not.toContain("/session-info");
    expect(claude).toContain("/init");
    expect(grok).not.toContain("/init");
    // Descriptions name the agent whose sessions they list, for the same reason.
    const resume = fallbackCommands("grok").find((command) => command.name === "/resume");
    expect(resume?.description).toContain("Grok Build");
  });
});

describe("effortsFor / shortModelLabel", () => {
  test("prefers the active model's efforts, then the union", () => {
    const models = [
      { id: "a", label: "A", efforts: ["low", "high"] },
      { id: "b", label: "B", efforts: ["medium"] },
    ];
    expect(effortsFor({ model: "a", models })).toEqual(["low", "high"]);
    expect(effortsFor({ model: null, models })).toEqual(["low", "high", "medium"]);
    expect(effortsFor({ model: "missing", models: [] })).toEqual([]);
  });

  test("identifies a future Claude family and picks the provider default before the first turn", () => {
    const models = [
      { id: "default", label: "Default", efforts: ["low"] },
      { id: "sable", label: "Sable", efforts: ["Deep-2"] },
    ];
    expect(effortsFor({ model: null, models })).toEqual(["low"]);
    expect(effortsFor({ model: "claude-sable-7-5", models })).toEqual(["Deep-2"]);
    expect(refreshClaudeModelLabels(models, "claude-sable-7-5")[1].label).toBe("Sable 7.5");
    expect(shortModelLabel("claude-sable-7-5-20270201")).toBe("Sable 7.5");
    expect(shortModelLabel("claude-opus-7-5-preview")).toContain("preview");
  });

  test("resolved aliases retain their own effort support and never match a different version", () => {
    const models = [
      { id: "default", label: "Default (Opus 7.2)", resolvedModel: "claude-opus-7-2", efforts: ["high"] },
      { id: "opus", label: "Opus 7.2", resolvedModel: "claude-opus-7-2", efforts: ["high"] },
      { id: "haiku", label: "Haiku 5.1", resolvedModel: "claude-haiku-5-1", efforts: [] },
    ];
    expect(findModelChoice("claude-opus-7-2", models)?.id).toBe("opus");
    expect(findModelChoice("default", models)?.id).toBe("default");
    expect(findModelChoice("claude-opus-6-1", models)).toBeUndefined();
    expect(effortsFor({ model: "claude-haiku-5-1", models })).toEqual([]);
    expect(effortsFor({ model: "haiku", models })).toEqual([]);
  });

  test("shortens provider-prefixed and Claude model ids", () => {
    expect(shortModelLabel("opencode/claude-haiku-4-5")).toBe("Haiku 4.5");
    expect(shortModelLabel("claude-opus-5[1m]")).toBe("Opus 5 (1M)");
    expect(shortModelLabel("claude-opus-5-5-20260923[1m]")).toBe("Opus 5.5 (1M)");
    expect(shortModelLabel("claude-haiku-5-5")).toBe("Haiku 5.5");
    expect(shortModelLabel("haiku")).toBe("Haiku");
    expect(shortModelLabel("sonnet")).toBe("Sonnet");
    expect(shortModelLabel("grok-4.5")).toBe("Grok 4.5");
    expect(shortModelLabel("grok-4.6")).toBe("Grok 4.6");
    expect(shortModelLabel("gpt-5.6-sol")).toBe("GPT-5.6 Sol");
    expect(shortModelLabel("or/selected")).toBe("OpenRouter");
    expect(shortModelLabel("gemini-4-neon")).toBe("Gemini 4 Neon");
    expect(shortModelLabel("gemini-3.8-flash-high")).toBe("Gemini 3.8 Flash");
    expect(shortModelLabel("gemini-pro-orchestrator-neon")).toBe("Orchestrator (Neon)");
    expect(shortModelLabel("gpt-oss-120b-medium")).toBe("GPT-OSS 120B");
  });
});
