import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { AGENTS } from "../../lib/agents/catalog";
import type { AgentSessionState } from "../../lib/agents/types";
import { AgentControls } from "./AgentControls";
import { PICKER_PROVIDERS, ProviderChoices, ProviderPicker } from "./ProviderPicker";

describe("composer provider picker", () => {
  test("a plain terminal has one collapsed picker without a live agent session", () => {
    const html = renderToStaticMarkup(<ProviderPicker termId="shell" />);
    expect(html).toContain(">Terminal<");
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("provider-choices");
  });

  test("offers the four primary providers with their own brands and omits Cursor and OpenCode", () => {
    const html = renderToStaticMarkup(
      <ProviderChoices termId="active" current="antigravity" onClose={() => {}} />,
    );
    expect(PICKER_PROVIDERS).toEqual(["claude", "codex", "antigravity", "grok"]);
    for (const id of PICKER_PROVIDERS) {
      expect(html).toContain(AGENTS[id].label);
      expect(html).toContain("color:" + AGENTS[id].accent);
    }
    expect(html).not.toContain(AGENTS.cursor.label);
    expect(html).not.toContain(AGENTS.opencode.label);
    expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(html).toContain('aria-pressed="true" title="Antigravity"');
    expect(html).toContain('title="Continue with Claude Code"');
  });

  test("the provider remains selectable while starting and waiting for the model list", () => {
    const state = {
      termId: "live", agent: "antigravity", label: "Antigravity", program: "agy",
      models: [], status: "starting", model: null, effort: null,
    } as AgentSessionState;
    const render = () => renderToStaticMarkup(
      <AgentControls session={state} onSelect={() => {}} allowProviderChange />,
    );
    expect(render()).toContain(">Antigravity<");
    expect(render()).toContain('aria-haspopup="dialog"');
    // Access stays static while starting, while the provider trigger stays interactive.
    expect(render()).toContain("agent-control-chip is-access is-static");
    state.status = "idle";
    state.model = "gemini-4-neon";
    state.models = [{ id: state.model, label: "Gemini 4 Neon", efforts: [] }];
    expect(render()).toContain(">Gemini 4 Neon<");
    expect(render()).toContain("agent-provider-icon is-antigravity");
  });
});
