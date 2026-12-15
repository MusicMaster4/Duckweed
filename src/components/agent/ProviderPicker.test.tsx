import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { AGENTS, AGENT_IDS } from "../../lib/agents/catalog";
import type { AgentSessionState } from "../../lib/agents/types";
import { AgentControls } from "./AgentControls";
import { ProviderChoices, ProviderPicker } from "./ProviderPicker";

describe("composer provider picker", () => {
  test("a plain terminal has one collapsed picker without a live agent session", () => {
    const html = renderToStaticMarkup(<ProviderPicker termId="shell" />);
    expect(html).toContain(">Terminal<");
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("provider-choices");
  });

  test("offers every provider with its own brand and marks the current one", () => {
    const html = renderToStaticMarkup(
      <ProviderChoices termId="active" current="antigravity" onClose={() => {}} />,
    );
    for (const id of AGENT_IDS) {
      expect(html).toContain(AGENTS[id].label);
      expect(html).toContain("color:" + AGENTS[id].accent);
    }
    expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(html).toContain('aria-pressed="true" title="Antigravity"');
    expect(html).toContain('title="Continue with Claude Code"');
  });

  test("the provider remains selectable while waiting for the model list", () => {
    const state = {
      termId: "live", agent: "opencode", label: "OpenCode", program: "opencode",
      models: [], status: "idle", model: null, effort: null,
    } as AgentSessionState;
    const render = () => renderToStaticMarkup(
      <AgentControls session={state} onSelect={() => {}} allowProviderChange />,
    );
    expect(render()).toContain(">OpenCode<");
    expect(render()).toContain('aria-haspopup="dialog"');
    state.model = "opencode/big-pickle";
    state.models = [{ id: state.model, label: "Big Pickle", efforts: [] }];
    expect(render()).toContain(">Big Pickle<");
    expect(render()).toContain("agent-provider-icon is-opencode");
    expect(render().match(/<button/g)).toHaveLength(1);
  });
});
