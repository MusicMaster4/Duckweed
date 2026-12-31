import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { accessChoicesFor, emptyUsage, type AgentSessionState } from "../../lib/agents/types";
import { fallbackModels } from "../../lib/agents/slashCatalog";
import { agentModelMenu } from "../../lib/agentModelMenu";
import { AgentControls } from "./AgentControls";

function session(agent: AgentSessionState["agent"]): AgentSessionState {
  return {
    termId: "term-1",
    agent,
    program: agent,
    label: agent === "codex" ? "Codex" : "OpenCode",
    mark: agent === "codex" ? "CX" : "OC",
    accent: "#888",
    status: "idle",
    workStartedAt: null,
    lastWorkedForMs: null,
    cwd: "H:/project",
    model: null,
    effort: null,
    accessMode: "default",
    models: [],
    sessionId: null,
    items: [],
    pending: [],
    permission: null,
    usage: emptyUsage(),
    error: null,
    commands: [],
    started: false,
  };
}

describe("agent access control", () => {
  test("shows Persistent only while the selected Codex model supports it", () => {
    const state = session("codex");
    state.model = "gpt-6.3-astra";
    state.effort = "persistent";
    state.models = [
      { id: "gpt-6.3-astra", label: "Astra 6.3", efforts: ["ultra", "persistent"] },
      { id: "gpt-6.2-astra", label: "Astra 6.2", efforts: ["ultra"] },
    ];
    const render = () => renderToStaticMarkup(<AgentControls session={state} onSelect={() => {}} />);
    expect(render()).toContain("Persistent");
    state.nextModel = "gpt-6.2-astra";
    expect(render().toLowerCase()).not.toContain("persistent");
  });

  test("places accessible toggles beside effort and follows the next model", () => {
    const state = session("codex");
    state.model = "a";
    state.serviceTier = "priority";
    state.effort = "high";
    state.nextEffort = "persistent";
    state.models = [
      { id: "a", label: "A", efforts: ["high", "persistent"], supportsFastMode: true },
      { id: "b", label: "B", efforts: ["high"] },
    ];
    const render = () => renderToStaticMarkup(<AgentControls session={state} onSelect={() => {}} onMode={() => {}} />);
    const html = render();
    expect(html).toContain('aria-label="Fast Mode" aria-pressed="true"');
    expect(html).toContain('aria-label="Persistent mode" aria-pressed="true"');
    expect(html).toContain('is-effort is-static');
    expect(html).toContain("Reasoning effort is fixed in Persistent mode.");
    expect(agentModelMenu(state)).toMatchObject({ persistent: true, effort: null, efforts: [] });
    expect(html).toContain("restore High effort");
    expect(html.indexOf("is-effort")).toBeLessThan(html.indexOf("is-fast"));
    state.nextModel = "b";
    expect(render()).not.toContain("agent-mode");
    state.nextModel = null;
    state.nextEffort = null;
    state.serviceTier = "default";
    expect(render().match(/aria-pressed="false"/g)).toHaveLength(2);
    expect(agentModelMenu(state)).toMatchObject({ persistent: false, effort: "high", efforts: ["high"] });
    expect(render()).not.toContain("is-effort is-static");
  });

  test("only offers Fast on a compatible Claude model and reflects cooldown", () => {
    const state = session("claude");
    state.models = [{ id: "opus", label: "Opus", supportsFastMode: true, efforts: ["high", "persistent"] },
      { id: "haiku", label: "Haiku", efforts: [] }];
    state.commands = [{ name: "/fast", description: "Fast Mode" }];
    state.fastMode = "cooldown";
    state.model = "opus";
    const render = () => renderToStaticMarkup(<AgentControls session={state} onSelect={() => {}} onMode={() => {}} />);
    expect(render()).toContain("is-cooling");
    expect(render()).not.toContain("is-persistent");
    expect(agentModelMenu(state).efforts).toEqual(["high", "persistent"]);
    state.nextModel = "haiku";
    expect(render()).not.toContain("agent-mode");
  });

  test("shows inherited permissions as the default for Codex", () => {
    const html = renderToStaticMarkup(
      <AgentControls session={session("codex")} onSelect={() => {}} />,
    );

    expect(html).toContain("Agent default");
    expect(html).toContain("inherit the agent&#x27;s own configuration");
  });

  test("does not invent a session-wide permission switch for ACP agents", () => {
    const html = renderToStaticMarkup(
      <AgentControls session={session("opencode")} onSelect={() => {}} />,
    );

    expect(html).toBe("");
  });

  test("exposes Antigravity's native ACP mode picker and per-model effort visibility", () => {
    const agy = session("antigravity");
    agy.label = "Antigravity";
    agy.mark = "AG";
    agy.model = "gemini-4-neon";
    agy.effort = "xhigh";
    agy.accessMode = "workspace";
    agy.models = [
      { id: "gemini-4-neon", label: "Gemini 4 Neon", efforts: ["low", "medium", "high", "xhigh"] },
      { id: "gpt-oss-120b-medium", label: "GPT-OSS 120B (Medium)", efforts: [] },
    ];

    const html = renderToStaticMarkup(
      <AgentControls session={agy} onSelect={() => {}} />,
    );
    expect(html).toContain("Gemini 4 Neon");
    expect(html).toContain("XHigh");
    expect(html).toContain("Accept edits");
    expect(accessChoicesFor("antigravity").map((choice) => choice.label)).toEqual([
      "Agent default",
      "Plan",
      "Accept edits",
      "Auto",
      "Full access",
    ]);

    agy.accessMode = "full-access";
    const fullAccessHtml = renderToStaticMarkup(
      <AgentControls session={agy} onSelect={() => {}} />,
    );
    expect(fullAccessHtml).toContain("Full access");

    agy.model = "gpt-oss-120b-medium";
    const noEffortHtml = renderToStaticMarkup(
      <AgentControls session={agy} onSelect={() => {}} />,
    );
    expect(noEffortHtml).toContain("GPT-OSS 120B (Medium)");
    expect(noEffortHtml).not.toContain("is-effort");
  });
});

describe("Grok effort picker", () => {
  test("labels xhigh as XHigh for Grok 4.6", () => {
    const grok = session("opencode");
    grok.agent = "grok";
    grok.label = "Grok Build";
    grok.mark = "GR";
    grok.model = "grok-4.6";
    grok.effort = "xhigh";
    grok.models = [
      {
        id: "grok-4.6",
        label: "Grok 4.6",
        efforts: ["xhigh", "high", "medium", "low"],
      },
    ];

    const html = renderToStaticMarkup(
      <AgentControls session={grok} onSelect={() => {}} />,
    );

    expect(html).toContain("Grok 4.6");
    expect(html).toContain("XHigh");
  });
});

describe("next-message agent controls", () => {
  test("uses new model capabilities without carrying an incompatible effort to the next send", () => {
    const state = session("cursor");
    state.model = "current";
    state.effort = "very-high";
    state.nextModel = "next";
    state.models = [
      { id: "current", label: "Existing model", efforts: ["very-high"] },
      { id: "next", label: "New model", efforts: ["turboSpeed", "Deep+"] },
    ];
    const render = () => renderToStaticMarkup(<AgentControls session={state} onSelect={() => {}} />);
    const staged = render();
    expect(staged).toContain("New model");
    expect(staged).toContain("Choose reasoning effort");
    expect(staged).not.toContain("very-high");
    state.nextEffort = "turboSpeed";
    expect(render()).toContain("Reasoning for next message: turboSpeed");
    state.models[1].efforts = [];
    expect(render()).not.toContain("is-effort");
  });

  test("shows the resolved CLI version and hides effort on a model that does not support it", () => {
    const claude = session("claude");
    claude.model = "claude-haiku-5-1";
    claude.effort = "high";
    claude.models = [
      { id: "opus", label: "Opus 7.2", resolvedModel: "claude-opus-7-2", efforts: ["high"] },
      { id: "haiku", label: "Haiku 5.1", resolvedModel: "claude-haiku-5-1", efforts: [] },
    ];
    const html = renderToStaticMarkup(<AgentControls session={claude} onSelect={() => {}} />);
    expect(html).toContain("Haiku 5.1");
    expect(html).not.toContain('is-effort');
    expect(html).not.toContain('>High</span>');
  });

  test("preserves a provider's label for a newly advertised versioned model", () => {
    const claude = session("claude");
    claude.model = "claude-future-8-2";
    claude.models = [{ id: claude.model, label: "Future 8.2 (Preview)", efforts: ["Deep+"] }];
    const html = renderToStaticMarkup(<AgentControls session={claude} onSelect={() => {}} />);
    expect(html).toContain("Future 8.2 (Preview)");
  });

  test("shows the 1M Claude model rather than matching the ordinary Opus alias first", () => {
    const claude = session("claude");
    claude.model = "claude-opus-5-5-20260923[1m]";
    claude.models = fallbackModels("claude");
    const html = renderToStaticMarkup(<AgentControls session={claude} onSelect={() => {}} />);
    expect(html).toContain("Opus 5.5 (1M)");
    expect(html).not.toContain('>Opus 5.5</span>');
  });

  test("shows a staged model without replacing the active model", () => {
    const staged = session("opencode");
    staged.model = "opencode/big-pickle";
    staged.nextModel = "opencode/claude-sonnet-4-5";
    staged.models = [
      { id: "opencode/big-pickle", label: "Big Pickle", efforts: [] },
      {
        id: "opencode/claude-sonnet-4-5",
        label: "Claude Sonnet 4.5",
        efforts: ["high", "medium"],
      },
    ];

    const html = renderToStaticMarkup(
      <AgentControls session={staged} onSelect={() => {}} />,
    );

    expect(html).toContain("Claude Sonnet 4.5");
    expect(html).toContain("Model for next message");
    expect(html).toContain(">Next<");
  });
});
