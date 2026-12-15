import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import type {
  AgentId,
  AgentItem,
  AgentSessionState,
  PlanItem,
} from "../../../lib/agents/types";
import { AgentMarkdownWorkspace } from "../AgentMarkdownAssets";
import { AgentProviderIcon } from "../AgentProviderIcon";
import { CursorExperience } from "../provider/CursorExperience";
import { OpenCodeExperience } from "../provider/OpenCodeExperience";
import { AntigravityExperience, antigravityTranscriptItems } from "./AntigravityExperience";
import { ChatGPTExperience } from "./ChatGPTExperience";
import { ClaudeExperience } from "./ClaudeExperience";
import { GrokDotMatrix, GrokExperience } from "./GrokExperience";
import {
  PREPARING_MESSAGES,
  resetPreparingMessageAssignmentsForTests,
  setFunnyThinkingLabelRandomForTests,
} from "./preparingMessages";
import {
  activeAssistantId,
  activityGroups,
  AssistantMarkdown,
  continuedAssistantIds,
  formatActivityElapsed,
  formatMessageTime,
  PlanTracker,
  ProviderEmpty,
  shortAssistantUpdatesAsThinking,
  truncateThinkingPreview,
} from "./OfficialShared";

function activitySession(agent: AgentId, items: AgentItem[]): AgentSessionState {
  return {
    termId: `${agent}-latest-activity`,
    agent,
    program: agent,
    label:
      agent === "codex"
        ? "Codex"
        : agent === "claude"
          ? "Claude Code"
          : agent === "grok"
            ? "Grok Build"
            : agent === "cursor"
              ? "Cursor Agent"
              : agent === "antigravity"
                ? "Antigravity"
                : "OpenCode",
    mark: agent.slice(0, 2).toUpperCase(),
    accent: "#7ea6ff",
    status: "working",
    cwd: "H:\\project",
    model: null,
    effort: null,
    models: [],
    sessionId: null,
    items,
    pending: [],
    permission: null,
    usage: { inputTokens: 0, outputTokens: 0, costUsd: null, contextUsed: null },
    error: null,
    commands: [],
    started: true,
  };
}

function renderAgentActivity(
  agent: AgentId,
  items: AgentItem[],
  status: AgentSessionState["status"] = "working",
): string {
  const session = activitySession(agent, items);
  session.status = status;
  const props = {
    items,
    termId: session.termId,
    agent,
    status: session.status,
    started: session.started,
    label: session.label,
    mark: session.mark,
    program: session.program,
    cwd: session.cwd,
  };

  switch (agent) {
    case "codex":
      return renderToStaticMarkup(<ChatGPTExperience {...props} />);
    case "claude":
      return renderToStaticMarkup(<ClaudeExperience {...props} />);
    case "grok":
      return renderToStaticMarkup(<GrokExperience {...props} />);
    case "cursor":
      return renderToStaticMarkup(<CursorExperience session={session} items={items} />);
    case "opencode":
      return renderToStaticMarkup(<OpenCodeExperience session={session} items={items} />);
    case "antigravity":
      return renderToStaticMarkup(<AntigravityExperience {...props} />);
  }
}

function escapeHtmlText(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll(">", "&gt;")
    .replaceAll("<", "&lt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;");
}

describe("official agent presentation", () => {
  test("keeps OpenCode answer modules live until the response settles", () => {
    for (const streaming of [true, false]) {
      const items: AgentItem[] = [{
        id: "answer", at: 1, kind: "assistant", text: "The response is growing.", streaming,
      }];
      const session = activitySession("opencode", items);
      const render = () => renderToStaticMarkup(<OpenCodeExperience session={session} items={items} />);
      const liveAnswer = /<section class="oc-mod"[^>]*data-live="true"/;
      if (streaming) expect(render()).toMatch(liveAnswer);
      else expect(render()).not.toMatch(liveAnswer);
      session.status = "idle";
      if (!streaming) expect(render()).not.toContain('data-live="true"');
    }
  });

  beforeEach(() => {
    resetPreparingMessageAssignmentsForTests();
    // Pin the rare Thinking-label swap off so presentation tests stay stable.
    setFunnyThinkingLabelRandomForTests(() => 1);
  });

  afterEach(() => {
    resetPreparingMessageAssignmentsForTests();
  });

  test("shows Codex retry errors instead of an empty Thinking placeholder", () => {
    const prompt: AgentItem = { kind: "user", id: "prompt", at: 1, text: "Investigate the issue" };
    const error: AgentItem = { kind: "notice", id: "retry", at: 3, tone: "error",
      text: "Reconnecting... 1/5\n429 Too Many Requests. Waiting for the provider's retry deadline." };
    for (const previous of [[], [{ kind: "assistant", id: "update", at: 2,
      text: "I will investigate. ".repeat(20), streaming: false } as AgentItem]]) {
      const html = renderAgentActivity("codex", [prompt, ...previous, error]);
      expect(html).toContain("429 Too Many Requests");
      expect(html).not.toContain('role="timer"');
      expect(html).not.toContain("agent-activity-pulse");
    }
  });

  test("formats the live activity clock without noisy milliseconds", () => {
    expect(formatActivityElapsed(-1)).toBe("0s");
    expect(formatActivityElapsed(59_999)).toBe("59s");
    expect(formatActivityElapsed(60_000)).toBe("1m 00s");
    expect(formatActivityElapsed(125_900)).toBe("2m 05s");
    expect(formatActivityElapsed(3_600_000)).toBe("1h 00m");
  });

  test("shows an explicit elapsed state while Codex is silently working", () => {
    const html = renderAgentActivity("codex", [
      { kind: "user", id: "prompt", at: 1, text: "Investigate the issue" },
    ]);

    expect(html).toContain("Working · 0s");
    expect(html).toContain('role="timer"');
  });

  test("uses an animated arrow only for the running workflow step", () => {
    const plan: PlanItem = {
      kind: "plan",
      id: "plan",
      at: 1,
      planType: "workflow",
      steps: [
        { text: "Completed task", status: "done" },
        { text: "Active task", status: "running" },
        { text: "Pending task", status: "pending" },
      ],
    };

    const html = renderToStaticMarkup(<PlanTracker item={plan} variant="codex" />);

    expect(html).toContain('class="official-plan-running-arrow"');
    expect(html).toContain(">Workflow</span>");
    expect(html).toContain('aria-current="step"');
    expect(html.match(/official-plan-running-arrow/g)?.length).toBe(1);
    expect(html).toContain('class="official-plan-step-number"');
    expect(html).toContain("✓");
  });

  test("labels ordinary plans as tasks", () => {
    const plan: PlanItem = {
      kind: "plan",
      id: "tasks",
      at: 1,
      planType: "tasks",
      steps: [{ text: "Inspect the code", status: "running" }],
    };

    const html = renderToStaticMarkup(<PlanTracker item={plan} variant="codex" />);

    expect(html).toContain('aria-label="Tasks progress"');
    expect(html).toContain(">Tasks</span>");
    expect(html).not.toContain(">Workflow</span>");
  });

  test("offers a persistent copy action for user messages in every custom UI", () => {
    const prompt: AgentItem = {
      kind: "user",
      id: "prompt",
      at: 1,
      text: "Copy this exact message",
    };

    for (const agent of ["codex", "claude", "grok", "cursor", "opencode"] as const) {
      const html = renderAgentActivity(agent, [prompt]);
      expect(html).toContain('aria-label="Copy message"');
      expect(html).toContain("Copy this exact message");
    }
  });

  test("keeps the OpenCode copy control outside the user bubble", () => {
    const prompt: AgentItem = {
      kind: "user",
      id: "prompt",
      at: 1,
      text: "Copy this exact message",
    };
    const html = renderAgentActivity("opencode", [prompt]);

    expect(html).toContain('class="oc-user-turn"');
    expect(html).toContain('class="oc-user-bubble"');
    // Bubble closes before the actions row; the icon must not paint inside it.
    expect(html).toMatch(
      /oc-user-bubble[\s\S]*?Copy this exact message[\s\S]*?<\/div>\s*<div class="agent-message-actions"/,
    );
    const bubble = html.match(
      /class="oc-user-bubble"[^>]*>([\s\S]*?)<\/div>\s*<div class="agent-message-actions"/,
    );
    expect(bubble?.[1] ?? "").not.toContain('aria-label="Copy message"');
  });

  test("keeps official copy controls outside the user bubble", () => {
    const prompt: AgentItem = {
      kind: "user",
      id: "prompt",
      at: 1,
      text: "Copy this exact message",
    };

    for (const agent of ["codex", "claude", "grok"] as const) {
      const html = renderAgentActivity(agent, [prompt]);
      expect(html).toContain('class="official-user-turn');
      expect(html).toMatch(
        /official-user official-user--[\w]+[\s\S]*?Copy this exact message[\s\S]*?<\/article>\s*<div class="agent-message-actions"/,
      );
    }
  });

  test("renders agent markdown as structure instead of literal markers", () => {
    const html = renderToStaticMarkup(
      <AssistantMarkdown
        text={"### Core idea\nThis is **important**.\n\n- first\n- second\n\n`bun test`"}
      />,
    );

    expect(html).toContain("<h3>Core idea</h3>");
    expect(html).toContain("<strong>important</strong>");
    expect(html).toContain("<ul>");
    expect(html).toContain("<code>bun test</code>");
    expect(html).not.toContain("### Core idea");
    expect(html).not.toContain("**important**");
  });

  test("preserves ordered-list numbering across descriptions between items", () => {
    const html = renderToStaticMarkup(
      <AssistantMarkdown
        text={[
          "1. First feature",
          "Description of the first feature.",
          "",
          "2. Second feature",
          "Description of the second feature.",
          "",
          "3. Third feature",
          "Description of the third feature.",
        ].join("\n")}
      />,
    );

    expect(html).toContain("<ol><li>First feature</li></ol>");
    expect(html).toContain('<ol start="2"><li>Second feature</li></ol>');
    expect(html).toContain('<ol start="3"><li>Third feature</li></ol>');
  });

  test("renders Markdown tables with inline formatting and alignment", () => {
    const html = renderToStaticMarkup(
      <AssistantMarkdown
        text={[
          "Priority matrix",
          "",
          "| # | Improvement | Impact | Risk if ignored |",
          "|---:|:------------|:------:|-----------------|",
          "| 1 | **Virtualize** streams | High | Jank on long sessions |",
          "| 2 | `Shared UI` | Medium | Forever-N skins |",
        ].join("\n")}
      />,
    );

    expect(html).toContain('class="official-markdown-table-wrap"');
    expect(html).toContain("<table>");
    expect(html).toContain('<th style="text-align:right">#</th>');
    expect(html).toContain('<th style="text-align:center">Impact</th>');
    expect(html).toContain("<strong>Virtualize</strong> streams");
    expect(html).toContain("<code>Shared UI</code>");
    expect(html).not.toContain("|---:|");
  });

  test("supports tables without outer pipes and pipes inside inline code", () => {
    const html = renderToStaticMarkup(
      <AssistantMarkdown
        text={"Command | Result\n--- | ---\n`foo | bar` | Passed\nA \\| B | Kept together"}
      />,
    );

    expect(html).toContain('<th style="text-align:left">Command</th>');
    expect(html).toContain("<code>foo | bar</code>");
    expect(html).toContain('<td style="text-align:left">Passed</td>');
    expect(html).toContain('<td style="text-align:left">A | B</td>');
  });

  test("escapes HTML supplied by an agent", () => {
    const html = renderToStaticMarkup(<AssistantMarkdown text={'<script>alert("x")</script>'} />);
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script>");
  });

  test("renders Markdown and bare http links as external links", () => {
    const html = renderToStaticMarkup(
      <AssistantMarkdown
        text={
          "Open [the docs](https://example.com/docs) or visit https://example.com/billing."
        }
      />,
    );

    expect(html).toContain(
      '<a href="https://example.com/docs" target="_blank" rel="noreferrer">the docs</a>',
    );
    expect(html).toContain(
      '<a href="https://example.com/billing" target="_blank" rel="noreferrer">https://example.com/billing</a>.',
    );
  });

  test("renders local artifact links from the reported example in every custom agent", () => {
    const native = globalThis as typeof globalThis & { isTauri?: boolean };
    const previous = native.isTauri;
    native.isTauri = true;
    try {
      const text = "Ready: [**Open HTML summary**](<D:/The stuff you'll need/YouTube Research/summary.html>).\n\n![Summary preview](<D:/The stuff you'll need/YouTube Research/summary-preview.jpg>)";
      for (const agent of ["codex", "claude", "grok", "cursor", "opencode"] as const) {
        const html = renderAgentActivity(agent, [{
          kind: "assistant", id: "artifact-answer", at: 1, text, streaming: false,
        }], "idle");
        expect(html).toContain('<strong>Open HTML summary</strong></a>.');
        expect(html).toContain('href="D:/The stuff you&#x27;ll need/YouTube Research/summary.html"');
        expect(html).toContain('href="D:/The stuff you&#x27;ll need/YouTube Research/summary-preview.jpg"');
        expect(html).toContain('class="official-markdown-image-fallback">Summary preview</span>');
        expect(html).not.toContain("![Summary preview]");
        expect(html).not.toContain("[**Open HTML summary**]");
      }
    } finally {
      if (previous === undefined) delete native.isTauri;
      else native.isTauri = previous;
    }
  });

  test("renders Codex file citations as document links with intact paths and filenames", () => {
    const native = globalThis as typeof globalThis & { isTauri?: boolean };
    const previous = native.isTauri;
    native.isTauri = true;
    try {
      const directory = "C:/Users/jubar/Desktop/Michail Korolev - 2026-09-26/Pdf audio/output";
      const paths = [
        `${directory}/docx/Imagenscomaudiodescricoes.docx`,
        `${directory}/pdf/AFlordoMamulengoaudiodescricoesfp83emdianteeditavel.pdf`,
        `${directory}/docx/AFlordoMamulengoaudiodescricoesfp83em_diante.docx`,
      ];
      const text = 'Files ready.\n\n' + paths.map((path) =>
        `:codex-file-citation{path="${path}" purpose="output"}`,
      ).join('\n\n') + '\n\nAll done.';
      const html = renderAgentActivity("codex", [{
        kind: "assistant", id: "citation-answer", at: 1, text, streaming: false,
      }], "idle");
      for (const path of paths) {
        expect(html).toContain(`href="${path}" title="${path}"`);
        expect(html).toContain(`>${path.split('/').pop()}</a>`);
      }
      expect(html).not.toContain(":codex-file-citation");
      expect(html).not.toContain('purpose=');
      expect(html).toContain('All done.');
    } finally {
      if (previous === undefined) delete native.isTauri;
      else native.isTauri = previous;
    }
  });

  test("renders labeled citations inline and preserves backslashes and literal filename formatting", () => {
    const text = String.raw`Before :codex-file-citation[Open document]{purpose="output" path="D:\The stuff you'll need\report_v2_final.docx"} after. :codex-file-citation{path="/tmp/report_v2_final.pdf"}`;
    const html = renderToStaticMarkup(<AssistantMarkdown text={text} />);
    expect(html).toContain('Before <span title="D:\\The stuff you&#x27;ll need\\report_v2_final.docx">Open document</span> after.');
    expect(html).toContain('title="/tmp/report_v2_final.pdf">report_v2_final.pdf</span>');
    expect(html).not.toContain('<em>');
    expect(html).not.toContain(':codex-file-citation');
  });

  test("keeps citation examples and partial streamed citations as text", () => {
    const citation = ':codex-file-citation{path="/tmp/report.pdf" purpose="output"}';
    const partial = citation.slice(0, -1);
    const html = renderToStaticMarkup(<AssistantMarkdown text={
      '`' + citation + '`\n\n```text\n' + citation + '\n```\n\n' + partial
    } />);
    const escaped = citation.replaceAll('"', '&quot;');
    expect(html).toContain(`<code>${escaped}</code>`);
    expect(html.split(`<code>${escaped}</code>`)).toHaveLength(3);
    expect(html).toContain(partial.replaceAll('"', '&quot;'));
    expect(html).not.toContain('<a ');
    expect(html).not.toContain('title="/tmp/report.pdf"');
  });

  test("does not open unsafe destinations from file citations", () => {
    const html = renderToStaticMarkup(<AssistantMarkdown text={
      ':codex-file-citation[Run]{path="javascript:alert(1)"} :codex-file-citation[Remote]{path="file://server/report.pdf"}'
    } />);
    expect(html).toContain('Run');
    expect(html).toContain('Remote');
    expect(html).not.toContain('<a ');
  });

  test("renders remote images, titled links, and formatting inside link labels", () => {
    const html = renderToStaticMarkup(<AssistantMarkdown text={
      '[**Docs**](https://example.com/a_(b) "Documentation") ![Preview](<https://example.com/preview image.png>)'
    } />);
    expect(html).toContain('href="https://example.com/a_(b)" title="Documentation"');
    expect(html).toContain('<strong>Docs</strong></a>');
    expect(html).toContain('<img class="official-markdown-image" src="https://example.com/preview%20image.png" alt="Preview"');
    expect(html).not.toContain("![Preview]");
  });

  test("resolves relative artifact labels and keeps local previews readable on mobile", () => {
    const html = renderToStaticMarkup(
      <AgentMarkdownWorkspace.Provider value="H:/project">
        <AssistantMarkdown text="[Report](output/report.html) ![Preview](images/preview.jpg)" />
      </AgentMarkdownWorkspace.Provider>,
    );
    expect(html).toContain('title="H:/project/output/report.html">Report</span>');
    expect(html).toContain('title="H:/project/images/preview.jpg"');
    expect(html).not.toContain("![Preview]");
    expect(html).not.toContain('src="file:');
  });

  test("does not turn dangerous Markdown destinations or inline code into links", () => {
    const html = renderToStaticMarkup(<AssistantMarkdown text={
      '[Run](javascript:alert(1)) ![Bad](data:text/html,bad) `[Docs](https://example.com)`'
    } />);
    expect(html).not.toContain('href="javascript:');
    expect(html).not.toContain('src="data:');
    expect(html).toContain('<code>[Docs](https://example.com)</code>');
  });

  test("keeps incomplete artifact tokens readable during streaming", () => {
    const html = renderToStaticMarkup(<AssistantMarkdown text="![Preview](<D:/Reports/preview.jpg>" />);
    expect(html).toContain("![Preview](&lt;D:/Reports/preview.jpg&gt;");
    expect(html).not.toContain("<img");
  });

  test("settles the Grok matrix with every point dimmed", () => {
    const html = renderToStaticMarkup(<GrokDotMatrix active={false} />);
    expect(html).toContain("is-settled");
    expect(html).toContain('cx="12" cy="12" r="1.6" opacity="0.2"');
    expect(html).not.toContain('opacity="1"');
    expect(html).not.toContain("<animate");
  });

  test("keeps Grok progress comments between their activity phases", () => {
    const fullThought =
      "I should inspect the package metadata, then compare the entry points before answering. " +
      "This final sentence must remain available when the completed thought is expanded.";
    const html = renderToStaticMarkup(
      <GrokExperience
        agent="grok"
        label="Grok Build"
        mark="GR"
        program="grok"
        cwd="H:\\project"
        started
        status="idle"
        items={[
          { kind: "user", id: "u1", at: 1_000, text: "Explain this repo" },
          { kind: "thinking", id: "t1", at: 2_000, text: fullThought, streaming: false },
          {
            kind: "assistant",
            id: "progress-1",
            at: 3_000,
            text: "I will inspect the metadata now.",
            streaming: false,
          },
          {
            kind: "tool",
            id: "tool-1",
            at: 4_000,
            callId: "call-1",
            name: "Read",
            tool: "read",
            title: "Read package metadata",
            status: "done",
            command: null,
            output: "",
            changes: [],
          },
          {
            kind: "thinking",
            id: "t2",
            at: 5_000,
            text: "Now I should inspect the frontend entry point.",
            streaming: false,
          },
          {
            kind: "tool",
            id: "tool-2",
            at: 6_000,
            callId: "call-2",
            name: "Read",
            tool: "read",
            title: "Read frontend entry",
            status: "done",
            command: null,
            output: "",
            changes: [],
          },
          {
            kind: "assistant",
            id: "a1",
            at: 7_000,
            text: "### Report\nIt is **Duckweed**.",
            streaming: false,
          },
        ]}
      />,
    );

    expect(html.match(/agent-activity-cluster/g)?.length).toBe(1);
    expect(html.match(/agent-activity-pulse/g)?.length).toBe(1);
    expect(html.match(/>Thinking</g)?.length).toBe(1);
    expect(html).toContain("2 tool calls");
    expect(html).toContain("Now I should inspect the frontend entry point.");
    expect(html).toContain("Read frontend entry");
    expect(html).not.toContain("Read package metadata");
    expect(html).toContain("I will inspect the metadata now.");
    expect(html).toContain("is-interim-update");
    expect(html).not.toContain("This final sentence must remain available");
    expect(html).toContain("<h3>Report</h3>");
    expect(html).toContain("<strong>Duckweed</strong>");
    expect(html.indexOf("I will inspect the metadata now.")).toBeLessThan(
      html.indexOf("Now I should inspect the frontend entry point."),
    );
  });

  for (const agent of ["codex", "claude", "grok", "cursor", "opencode"] as const) {
    test(`${agent} always shows the full latest thinking trace and latest tool call`, () => {
      const items: AgentItem[] = [
        { kind: "user", id: "u1", at: 1, text: "Inspect the project" },
        {
          kind: "thinking",
          id: "thinking-old",
          at: 2,
          text: "OLD_THINKING_TRACE",
          streaming: false,
        },
        {
          kind: "tool",
          id: "tool-old",
          at: 3,
          callId: "call-old",
          name: "Read",
          tool: "read",
          title: "OLD_TOOL_CALL",
          status: "done",
          command: null,
          output: "",
          changes: [],
        },
        {
          kind: "thinking",
          id: "thinking-latest",
          at: 4,
          text: "LATEST THINKING FIRST LINE\n\nLATEST THINKING FINAL LINE",
          streaming: true,
        },
        {
          kind: "tool",
          id: "tool-latest",
          at: 5,
          callId: "call-latest",
          name: "Search",
          tool: "search",
          title: "LATEST_TOOL_CALL",
          status: "running",
          command: null,
          output: "",
          changes: [],
        },
      ];
      const html = renderAgentActivity(agent, items);

      expect(html.match(/agent-activity-history is-thinking/g)).toHaveLength(1);
      expect(html.match(/agent-activity-history is-tools/g)).toHaveLength(1);
      expect(html).toContain("LATEST THINKING FIRST LINE");
      expect(html).toContain("LATEST THINKING FINAL LINE");
      expect(html).toContain("LATEST_TOOL_CALL");
      expect(html).not.toContain("OLD_THINKING_TRACE");
      expect(html).not.toContain("OLD_TOOL_CALL");
      expect(html).not.toContain("2 traces");
      expect(html).toContain("2 tool calls");
      expect(html).toContain("official-chevron");
      expect(html).not.toContain("is-shimmering");
    });
  }

  for (const agent of ["codex", "claude", "grok", "cursor", "opencode"] as const) {
    test(`${agent} preserves an interim comment and moves fresh activity below it`, () => {
      const items: AgentItem[] = [
        { kind: "user", id: "user", at: 1, text: "Inspect" },
        {
          kind: "thinking",
          id: "thinking-before",
          at: 2,
          text: "Reviewing the entry point",
          streaming: false,
        },
        {
          kind: "assistant",
          id: "interim",
          at: 3,
          text: "I found the entry point. I am checking the callers now.",
          streaming: true,
        },
        {
          kind: "thinking",
          id: "thinking-after",
          at: 4,
          text: "Checking every caller in full",
          streaming: false,
        },
        {
          kind: "tool",
          id: "tool-after",
          at: 5,
          callId: "call-after",
          name: "Search",
          tool: "search",
          title: "Find entry point callers",
          status: "running",
          command: null,
          output: "",
          changes: [],
        },
      ];
      const html = renderAgentActivity(agent, items);

      expect(html).not.toContain("Reviewing the entry point");
      expect(html.match(/agent-activity-cluster/g)).toHaveLength(1);
      if (agent === "codex") {
        expect(html).not.toContain("I found the entry point. I am checking the callers now.");
        expect(html).not.toContain("is-interim-update");
        expect(html).toContain("Checking every caller in full");
        expect(html).toContain("agent-thinking-latest");
      } else {
        expect(html).toContain("I found the entry point. I am checking the callers now.");
        expect(html).toContain(agent === "claude" ? "is-compact-update" : "is-interim-update");
        expect(html.indexOf("I found the entry point. I am checking the callers now.")).toBeLessThan(
          html.indexOf("Checking every caller in full"),
        );
      }
      if (agent === "cursor") {
        expect(html).toContain("cx-prose is-interim-update");
      } else if (agent === "opencode") {
        expect(html).toContain("oc-prose is-interim-update");
      } else {
        expect(html).not.toContain("official-stream-caret");
      }
    });
  }

  for (const agent of ["codex", "claude", "grok", "cursor", "opencode"] as const) {
    test(`${agent} replaces the old activity area as soon as a live comment arrives`, () => {
      const html = renderAgentActivity(agent, [
        { kind: "user", id: "user", at: 1, text: "Inspect" },
        {
          kind: "thinking",
          id: "thinking-before-comment",
          at: 2,
          text: "THIS_OLD_ACTIVITY_MUST_MOVE_OUT",
          streaming: false,
        },
        {
          kind: "assistant",
          id: "live-comment",
          at: 3,
          text: "I found the boundary. I am continuing below this update.",
          streaming: true,
        },
      ]);

      expect(html).toContain("I found the boundary. I am continuing below this update.");
      expect(html).not.toContain("THIS_OLD_ACTIVITY_MUST_MOVE_OUT");
      if (agent === "codex") {
        expect(html).not.toContain("is-interim-update");
        expect(html).toContain("agent-activity-cluster");
        expect(html).toContain("agent-thinking-latest");
      } else {
        expect(html).toContain(agent === "claude" ? "is-compact-update" : "is-interim-update");
        if (agent !== "claude") expect(html).not.toContain("agent-activity-cluster");
      }
    });
  }

  test("marks a live Codex thinking cluster so WebView2 cannot skip its paint", () => {
    const html = renderAgentActivity("codex", [
      { kind: "user", id: "user", at: 1, text: "Inspect" },
      {
        kind: "thinking",
        id: "thinking-live",
        at: 2,
        text: "Checking the first path.",
        streaming: true,
      },
    ]);

    expect(html).toContain("agent-activity-cluster is-live");
    expect(html).toContain("Checking the first path.");
  });

  test("keeps the thinking animation active through running and completed tool calls", () => {
    for (const toolStatus of ["running", "done"] as const) {
      const html = renderAgentActivity("claude", [
        { kind: "user", id: "user", at: 1, text: "Inspect" },
        {
          kind: "thinking",
          id: "completed-thinking",
          at: 2,
          text: "I will inspect the package metadata.",
          streaming: false,
        },
        {
          kind: "tool",
          id: `tool-${toolStatus}`,
          at: 3,
          callId: `call-${toolStatus}`,
          name: "Read",
          tool: "read",
          title: "Read package metadata",
          status: toolStatus,
          command: null,
          output: "",
          changes: [],
        },
      ]);

      expect(html).toContain("agent-activity-pulse is-active");
      expect(html).not.toContain("agent-activity-pulse is-settled");
    }
  });

  /**
   * Tab switches remount the custom UI. The thinking matrix is keyed by cluster
   * id, so a remount during the same wait must keep the same pattern instead of
   * drawing a new animation.
   */
  test("keeps the thinking matrix pattern across remounts of the same wait", () => {
    const items: AgentItem[] = [
      { kind: "user", id: "user-remount", at: 1, text: "Keep the matrix" },
      {
        kind: "thinking",
        id: "thinking-remount",
        at: 2,
        text: "Still working.",
        streaming: true,
      },
    ];

    const first = renderAgentActivity("claude", items);
    const second = renderAgentActivity("claude", items);
    const pattern = first.match(/data-pattern="([^"]+)"/)?.[1];

    expect(pattern).toBeTruthy();
    expect(second).toContain(`data-pattern="${pattern}"`);
  });

  /**
   * An interim agent message closes one activity phase and opens another under
   * it. That second matrix must roll a new pattern even though it is still the
   * same user turn — only tab remounts should freeze the draw.
   */
  test("draws a new thinking matrix after an interim agent message", () => {
    const phaseOne: AgentItem[] = [
      { kind: "user", id: "user-phase", at: 1, text: "Inspect" },
      {
        kind: "thinking",
        id: "thinking-before-interim",
        at: 2,
        text: "Planning the search carefully before I write anything.",
        streaming: false,
      },
    ];
    const phaseTwo: AgentItem[] = [
      ...phaseOne,
      {
        kind: "assistant",
        id: "interim-phase",
        at: 3,
        text: "I found the entry point and I will keep checking every caller next.",
        streaming: false,
      },
      {
        kind: "thinking",
        id: "thinking-after-interim",
        at: 4,
        text: "Checking callers now thoroughly after that update.",
        streaming: true,
      },
      {
        kind: "tool",
        id: "tool-after-interim",
        at: 5,
        callId: "call-after-interim",
        name: "Search",
        tool: "search",
        title: "Find entry point callers",
        status: "running",
        command: null,
        output: "",
        changes: [],
      },
    ];

    // Grok keeps interim comments as assistant messages, so activity reappears
    // as a fresh cluster under the comment — that is the case that must re-roll.
    const before = renderAgentActivity("grok", phaseOne);
    const after = renderAgentActivity("grok", phaseTwo);
    const firstPattern = before.match(/data-pattern="([^"]+)"/)?.[1];
    const secondPattern = after.match(/data-pattern="([^"]+)"/)?.[1];

    expect(firstPattern).toBeTruthy();
    expect(secondPattern).toBeTruthy();
    expect(secondPattern).not.toBe(firstPattern);

    // Remounting the second phase still has to keep the second pattern.
    const remounted = renderAgentActivity("grok", phaseTwo);
    expect(remounted).toContain(`data-pattern="${secondPattern}"`);
  });

  test("keeps Grok planning prose visible when work continues", () => {
    const html = renderAgentActivity("grok", [
        { kind: "user", id: "u1", at: 1, text: "Inspect" },
        { kind: "thinking", id: "t1", at: 2, text: "Planning", streaming: false },
        {
          kind: "assistant",
          id: "progress",
          at: 3,
          text: "I will inspect the repository now.",
          streaming: true,
        },
        {
          kind: "tool",
          id: "tool-after-comment",
          at: 4,
          callId: "call-after-comment",
          name: "Read",
          tool: "read",
          title: "Read repository",
          status: "running",
          command: null,
          output: "",
          changes: [],
        },
      ]);
    expect(html).toContain("I will inspect the repository now.");
    expect(html).toContain("is-interim-update");
    expect(html.indexOf("I will inspect the repository now.")).toBeLessThan(
      html.indexOf("Read repository"),
    );
  });

  test("does not label prose as the Grok answer while its latest tool is running", () => {
    const html = renderToStaticMarkup(
      <GrokExperience
        agent="grok"
        label="Grok Build"
        mark="GR"
        program="grok"
        cwd="H:\\project"
        started
        status="working"
        items={[
          { kind: "user", id: "u1", at: 1, text: "Inspect" },
          { kind: "thinking", id: "t1", at: 2, text: "Planning", streaming: false },
          {
            kind: "tool",
            id: "tool-1",
            at: 3,
            callId: "call-1",
            name: "Read",
            tool: "read",
            title: "Read package metadata",
            status: "running",
            command: null,
            output: "",
            changes: [],
          },
          {
            kind: "assistant",
            id: "progress",
            at: 4,
            text: "This is still progress narration.",
            streaming: true,
          },
        ]}
      />,
    );
    expect(html).toContain("This is still progress narration.");
    expect(html).not.toContain("grok-answer-layer");
  });

  for (const agent of ["codex", "claude", "grok"] as const) {
    test(`${agent} gives a completed answer the shared hairline`, () => {
      const session = activitySession(agent, [
        { kind: "user", id: "u1", at: 1, text: "Inspect" },
        {
          kind: "tool",
          id: "tool-1",
          at: 2,
          callId: "call-1",
          name: "Read",
          tool: "read",
          title: "Read package metadata",
          status: "done",
          command: null,
          output: "",
          changes: [],
        },
        { kind: "assistant", id: "answer-1", at: 3, text: "Done.", streaming: false },
      ]);
      session.status = "idle";
      const props = {
        items: session.items,
        termId: session.termId,
        agent,
        status: session.status,
        started: session.started,
        label: session.label,
        mark: session.mark,
        program: session.program,
        cwd: session.cwd,
      };
      const html =
        agent === "codex"
          ? renderToStaticMarkup(<ChatGPTExperience {...props} />)
          : agent === "claude"
            ? renderToStaticMarkup(<ClaudeExperience {...props} />)
            : renderToStaticMarkup(<GrokExperience {...props} />);

      expect(html).toContain("official-answer-layer");
      expect(html).toContain("official-answer-divider");
      expect(html).toContain(">Answer<");
    });
  }

  test("uses provider artwork instead of the old letter badge", () => {
    const html = renderToStaticMarkup(<AgentProviderIcon agent="codex" />);
    expect(html).toContain("<svg");
    expect(html).not.toContain(">CX<");
  });

  test("collapses completed Claude activity to its latest trace and tool call", () => {
    const html = renderToStaticMarkup(
      <ClaudeExperience
        agent="claude"
        label="Claude Code"
        mark="CC"
        program="claude"
        cwd="H:\\project"
        started
        status="idle"
        items={[
          { kind: "thinking", id: "t1", at: 1, text: "Inspecting", streaming: false },
          {
            kind: "tool",
            id: "tool-1",
            at: 2,
            callId: "call-1",
            name: "Bash",
            tool: "execute",
            title: "Read package metadata",
            status: "done",
            command: "Get-Content package.json",
            output: "",
            changes: [],
          },
          {
            kind: "tool",
            id: "tool-2",
            at: 3,
            callId: "call-2",
            name: "Bash",
            tool: "execute",
            title: "Run tests",
            status: "done",
            command: "bun test",
            output: "",
            changes: [],
          },
          { kind: "assistant", id: "a1", at: 4, text: "Done.", streaming: false },
        ]}
      />,
    );
    expect(html).toContain("agent-activity-cluster");
    expect(html).toContain("2 tool calls");
    expect(html).toContain(">Thinking<");
    expect(html).not.toContain("Read package metadata");
    expect(html).toContain("Run tests");
    expect(html).not.toContain("Get-Content package.json");
  });

  test("keeps activity grouped within its own user turn", () => {
    const groups = activityGroups([
      { kind: "user", id: "u1", at: 1, text: "first" },
      { kind: "thinking", id: "think-1", at: 2, text: "one", streaming: false },
      {
        kind: "tool",
        id: "tool-1",
        at: 3,
        callId: "call-1",
        name: "Read",
        tool: "read",
        title: "First command",
        status: "done",
        command: null,
        output: "",
        changes: [],
      },
      { kind: "assistant", id: "answer-1", at: 4, text: "first answer", streaming: false },
      { kind: "user", id: "u2", at: 5, text: "second" },
      {
        kind: "tool",
        id: "tool-2",
        at: 6,
        callId: "call-2",
        name: "Read",
        tool: "read",
        title: "Second command",
        status: "done",
        command: null,
        output: "",
        changes: [],
      },
      { kind: "assistant", id: "answer-2", at: 7, text: "second answer", streaming: false },
    ]);

    expect(groups).toHaveLength(2);
    expect(groups[0].activities.map((item) => item.id)).toEqual(["think-1", "tool-1"]);
    expect(groups[0].answerId).toBe("answer-1");
    expect(groups[1].activities.map((item) => item.id)).toEqual(["tool-2"]);
    expect(groups[1].answerId).toBe("answer-2");
  });

  test("starts fresh activity below an interim assistant comment", () => {
    const items: AgentItem[] = [
      { kind: "user", id: "user", at: 1, text: "Inspect" },
      { kind: "thinking", id: "thinking-1", at: 2, text: "First phase", streaming: false },
      {
        kind: "assistant",
        id: "comment",
        at: 3,
        text: "I found the entry point. I am checking its callers now.",
        streaming: true,
      },
      {
        kind: "tool",
        id: "tool-2",
        at: 4,
        callId: "call-2",
        name: "Search",
        tool: "search",
        title: "Find callers",
        status: "running",
        command: null,
        output: "",
        changes: [],
      },
    ];

    const groups = activityGroups(items);
    expect(groups).toHaveLength(2);
    expect(groups[0].activities.map((item) => item.id)).toEqual(["thinking-1"]);
    expect(groups[0].replacedByCommentId).toBe("comment");
    expect(groups[1].activities.map((item) => item.id)).toEqual(["tool-2"]);
    expect(continuedAssistantIds(items).has("comment")).toBe(true);
    expect(activeAssistantId(items, true)).toBe(null);
  });

  test("turns short running assistant updates into thinking and keeps longer responses", () => {
    const items: AgentItem[] = [
      { kind: "user", id: "user", at: 1, text: "Inspect" },
      { kind: "assistant", id: "short", at: 2, text: "a".repeat(250), streaming: false },
      { kind: "assistant", id: "long", at: 3, text: "b".repeat(251), streaming: true },
    ];

    const presented = shortAssistantUpdatesAsThinking(items, true, 250);

    expect(presented[1]).toMatchObject({ id: "short", kind: "thinking" });
    expect(presented[2]).toMatchObject({ id: "long", kind: "assistant" });
  });

  test("keeps transformed historical updates stable across streaming renders", () => {
    const items: AgentItem[] = [
      { kind: "user", id: "user", at: 1, text: "Inspect" },
      { kind: "assistant", id: "update", at: 2, text: "Checking files", streaming: false },
      { kind: "assistant", id: "live", at: 3, text: "Working", streaming: true },
    ];

    const first = shortAssistantUpdatesAsThinking(items, true, 250);
    const second = shortAssistantUpdatesAsThinking(items, true, 250);

    expect(first[1]).toBe(second[1]);
    expect(first[1]).not.toBe(items[1]);
  });

  test("keeps the character limit based on Unicode code points", () => {
    const withinLimit: AgentItem[] = [
      { kind: "user", id: "user", at: 1, text: "Inspect" },
      { kind: "assistant", id: "emoji", at: 2, text: "🦆🦆", streaming: true },
    ];
    const overLimit: AgentItem[] = [
      withinLimit[0],
      { kind: "assistant", id: "emoji-long", at: 3, text: "🦆🦆🦆", streaming: true },
    ];

    expect(shortAssistantUpdatesAsThinking(withinLimit, true, 2)[1].kind).toBe("thinking");
    expect(shortAssistantUpdatesAsThinking(overLimit, true, 2)[1].kind).toBe("assistant");
  });

  test("shows a varied waiting message after a long Codex update until fresh activity arrives", () => {
    const interimItems: AgentItem[] = [
      { kind: "user", id: "user", at: 1, text: "Inspect" },
      {
        kind: "thinking",
        id: "thinking-before-update",
        at: 2,
        text: "Reviewing the existing documentation.",
        streaming: false,
      },
      {
        kind: "assistant",
        id: "long-update",
        at: 3,
        text: `I found the relevant section and I am continuing with the remaining checks. ${"x".repeat(240)}`,
        streaming: false,
      },
    ];

    const waitingHtml = renderAgentActivity("codex", interimItems);
    const waitingMessage = PREPARING_MESSAGES.find((message) =>
      waitingHtml.includes(`>${escapeHtmlText(message)}<`),
    );

    expect(waitingHtml).toContain("I found the relevant section");
    expect(waitingHtml).toContain("agent-still-working");
    expect(waitingMessage).toBeDefined();
    expect(waitingHtml).toContain("agent-activity-pulse is-active");
    expect(waitingHtml).not.toContain("Reviewing the existing documentation.");

    const resumedHtml = renderAgentActivity("codex", [
      ...interimItems,
      {
        kind: "thinking",
        id: "thinking-after-update",
        at: 4,
        text: "Checking the remaining references.",
        streaming: true,
      },
      {
        kind: "tool",
        id: "tool-after-update",
        at: 5,
        callId: "call-after-update",
        name: "Search",
        tool: "search",
        title: "Find remaining references",
        status: "running",
        command: null,
        output: "",
        changes: [],
      },
    ]);

    expect(resumedHtml).not.toContain("agent-still-working");
    expect(resumedHtml).not.toContain(`>${escapeHtmlText(waitingMessage ?? "")}<`);
    expect(resumedHtml).toContain("Checking the remaining references.");
    expect(resumedHtml).toContain("Find remaining references");
  });

  test("rarely swaps the live Thinking label for a stand-in line while working", () => {
    setFunnyThinkingLabelRandomForTests(() => 0);

    const html = renderAgentActivity("codex", [
      { kind: "user", id: "user", at: 1, text: "Inspect" },
      {
        kind: "thinking",
        id: "thinking-live",
        at: 2,
        text: "Looking through the current files.",
        streaming: true,
      },
    ]);

    const funnyLabel = PREPARING_MESSAGES.find((message) =>
      html.includes(`>${escapeHtmlText(message)}<`),
    );
    expect(funnyLabel).toBeDefined();
    expect(html).not.toContain(">Thinking<");
    expect(html).toContain("Looking through the current files.");
  });

  test("keeps a completed turn's final response even when it is short", () => {
    const items: AgentItem[] = [
      { kind: "user", id: "user", at: 1, text: "Inspect" },
      { kind: "assistant", id: "update", at: 2, text: "Checking.", streaming: false },
      { kind: "assistant", id: "final", at: 3, text: "Done.", streaming: false },
    ];

    const presented = shortAssistantUpdatesAsThinking(items, false, 250);

    expect(presented[1]).toMatchObject({ id: "update", kind: "thinking" });
    expect(presented[2]).toMatchObject({ id: "final", kind: "assistant" });
  });

  test("uses provider-specific limits for Codex and Claude Code", () => {
    // Codex keeps short updates as thinking up to 300 chars; Claude promotes
    // anything above 110 chars to a normal assistant message.
    const codexHtml = renderAgentActivity("codex", [
      { kind: "user", id: "codex-user", at: 1, text: "Inspect" },
      {
        kind: "assistant",
        id: "codex-update",
        at: 2,
        text: "c".repeat(275),
        streaming: true,
      },
    ]);
    const claudeHtml = renderAgentActivity("claude", [
      { kind: "user", id: "claude-user", at: 1, text: "Inspect" },
      {
        kind: "assistant",
        id: "claude-update",
        at: 2,
        text: "c".repeat(275),
        streaming: true,
      },
    ]);

    expect(codexHtml).toContain("agent-thinking-latest");
    expect(codexHtml).not.toContain("official-answer official-answer--chatgpt");
    expect(claudeHtml).toContain("official-answer official-answer--claude");
    expect(claudeHtml).not.toContain("agent-thinking-latest");
  });

  test("keeps every Claude progress message in order and promotes the final reply", () => {
    const items: AgentItem[] = [
      { kind: "user", id: "user", at: 1, text: "Inspect the project" },
      { kind: "assistant", id: "first", at: 2, text: "Checking files.", streaming: false },
      {
        kind: "tool", id: "read", at: 3, callId: "read", name: "Read", tool: "read",
        title: "Read files", status: "done", command: null, output: "", changes: [],
      },
      { kind: "assistant", id: "second", at: 4, text: "I found the entry point.", streaming: false },
      {
        kind: "assistant", id: "long", at: 5,
        text: "I am checking the remaining callers and verifying which ones need the same change. ".repeat(2),
        streaming: false,
      },
      { kind: "assistant", id: "final", at: 6, text: "Done.", streaming: false },
    ];
    const html = renderAgentActivity("claude", items, "idle");

    for (const text of ["Checking files.", "I found the entry point.", "Done."]) {
      expect(html).toContain(text);
    }
    expect(html.match(/is-compact-update/g)).toHaveLength(2);
    expect(html).toContain("is-interim-update");
    expect(html.indexOf("Checking files.")).toBeLessThan(html.indexOf("I found the entry point."));
    expect(html.indexOf("I found the entry point.")).toBeLessThan(html.indexOf("Done."));
  });

  test("uses a single provider mark plus an ASCII startup animation", () => {
    const html = renderToStaticMarkup(
      <ProviderEmpty
        agent="codex"
        termId="pane-empty-state"
        label="Codex"
        program="codex"
        cwd="H:\\project"
        status="starting"
      />,
    );
    expect(html.match(/agent-provider-icon/g)).toHaveLength(1);
    expect(html).toContain("agent-ascii-loader");
    expect(html).toContain("Starting session");
  });

  test("uses the shared centered startup state for OpenCode", () => {
    const session: AgentSessionState = {
      termId: "opencode-empty-state",
      agent: "opencode",
      program: "opencode",
      label: "OpenCode",
      mark: "OC",
      accent: "#7be05a",
      status: "starting",
      cwd: "H:\\project",
      model: null,
      effort: null,
      models: [],
      sessionId: null,
      goal: null,
      items: [],
      pending: [],
      permission: null,
      usage: { inputTokens: 0, outputTokens: 0, costUsd: null, contextUsed: null },
      error: null,
      commands: [],
      started: false,
    };
    const html = renderToStaticMarkup(<OpenCodeExperience session={session} items={[]} />);

    expect(html).toContain("official-empty");
    expect(html).toContain("OpenCode");
    expect(html).not.toContain("oc-open");
  });

  test("keeps a new Codex prompt in its final transcript position", () => {
    const html = renderAgentActivity("codex", [
      { kind: "user", id: "prompt", at: 1, text: "Inspect the project" },
    ]);

    expect(html).toContain("Inspect the project");
    expect(html).not.toContain("is-prompt-docked");
    expect(html).toContain("agent-activity-cluster");
  });
});


describe("activity group projection reuse", () => {
  test("keeps settled groups stable across a later streaming response", () => {
    const user: AgentItem = { kind: "user", id: "projection-user", at: 1, text: "Inspect" };
    const thought: AgentItem = {
      kind: "thinking", id: "projection-thought", at: 2, text: "Inspecting", streaming: false,
    };
    const answer: AgentItem = {
      kind: "assistant", id: "projection-answer", at: 3, text: "Complete", streaming: false,
    };
    const nextUser: AgentItem = { kind: "user", id: "projection-next", at: 4, text: "Continue" };
    const items = [user, thought, answer, nextUser];
    const previous = activityGroups(items);
    for (let index = 0; index < 25; index += 1) {
      const streamed: AgentItem[] = [...items, {
        kind: "assistant", id: "projection-live", at: 5,
        text: `Progress ${index}`, streaming: true,
      }];
      const next = activityGroups(streamed);
      expect(next[0]).toBe(previous[0]);
      expect(next[0].activities).toBe(previous[0].activities);
      expect(next[0].answerId).toBe(answer.id);
    }
  });

  test("updates group metadata and contents when the phase changes", () => {
    const thought: AgentItem = {
      kind: "thinking", id: "projection-phase", at: 1, text: "Inspecting", streaming: false,
    };
    const answer: AgentItem = {
      kind: "assistant", id: "projection-comment", at: 2, text: "Progress", streaming: false,
    };
    const laterThought: AgentItem = {
      kind: "thinking", id: "projection-later", at: 3, text: "Checking", streaming: true,
    };
    const unanswered = activityGroups([thought])[0];
    const answered = activityGroups([thought, answer])[0];
    expect(answered).not.toBe(unanswered);
    expect(answered.answerId).toBe(answer.id);
    const replaced = activityGroups([thought, answer, laterThought]);
    expect(replaced[0]).not.toBe(answered);
    expect(replaced[0].answerId).toBeNull();
    expect(replaced[0].replacedByCommentId).toBe(answer.id);
    const updated: AgentItem = { ...laterThought, text: "Done", streaming: false };
    const refreshed = activityGroups([thought, answer, updated]);
    expect(refreshed[0]).toBe(replaced[0]);
    expect(refreshed[1]).not.toBe(replaced[1]);
    expect(refreshed[1].activities).toEqual([updated]);
    const shifted = activityGroups([
      { kind: "notice", id: "projection-notice", at: 0, text: "Resumed", tone: "info" },
      thought, answer, updated,
    ]);
    expect(shifted[0]).not.toBe(refreshed[0]);
    expect(shifted[0].firstIndex).toBe(1);
    expect(activityGroups([thought])[0]).toEqual(unanswered);
  });

  test("renders the Antigravity experience and icon cleanly", () => {
    const iconHtml = renderToStaticMarkup(<AgentProviderIcon agent="antigravity" program="agy" />);
    expect(iconHtml).toContain("is-antigravity");
    expect(iconHtml).toContain("<path");

    const html = renderAgentActivity(
      "antigravity",
      [
        { kind: "user", id: "u1", at: 1, text: "Check package.json" },
        { kind: "thinking", id: "r1", at: 2, text: "Reading package manifest", streaming: false },
        {
          kind: "tool",
          id: "t1",
          at: 3,
          callId: "c1",
          name: "read_file",
          tool: "read",
          title: "File package.json",
          status: "done",
          command: null,
          output: "",
          changes: [],
        },
        { kind: "assistant", id: "a1", at: 4, text: "The package is duckweed.", streaming: false },
      ],
      "idle",
    );
    expect(html).toContain("antigravity-experience");
    expect(html).toContain('data-variant="antigravity"');
    expect(html).toContain("official-answer-divider");
    expect(html).toContain("The package is duckweed.");
  });

  test("promotes substantive Antigravity mid-turn milestones while keeping brief and oversized thoughts in Thinking", () => {
    const milestoneBody =
      "Initial assessment indicates the task involves recreating the animated short in Portuguese with two distinct music tracks. " +
      "The reference video has 171 seconds of visual storytelling and scene cuts that must be extracted into frame contact sheets. " +
      "After inspecting both repositories, the plan is to extract frames first, verify the animation pipeline, and then compose both audio versions in parallel so each scene matches the original pacing and emotional arc.";
    const preAnswerBody =
      "Final verification confirms both rendered outputs match every scene boundary and audio transition. " +
      "Every timestamp in the frame timeline aligns with the Portuguese subtitles, the custom synthesized soundtrack builds at the climax, " +
      "and the copyright-free alternate track fits the exact same duration without clipping or drift across the entire sequence.";
    const tool = (id: string, callId: string): AgentItem => ({
      kind: "tool",
      id,
      at: 10,
      callId,
      name: "run_command",
      tool: "execute",
      title: `Run ${callId}`,
      status: "done",
      command: null,
      output: "",
      changes: [],
    });

    const items: AgentItem[] = [
      { kind: "user", id: "u1", at: 1, text: "Recreate the video" },
      {
        kind: "thinking",
        id: "r-milestone",
        at: 2,
        text: `I'm thinking through how to approach this.\n\n\n${milestoneBody}`,
        streaming: false,
      },
      tool("t1", "c1"),
      {
        kind: "thinking",
        id: "r-short",
        at: 4,
        text: "Package installed successfully. Proceeding to set up the virtual environment next.",
        streaming: false,
      },
      tool("t2", "c2"),
      {
        kind: "thinking",
        id: "r-huge",
        at: 6,
        text: "Deep internal scratchpad. ".repeat(120),
        streaming: false,
      },
      tool("t3", "c3"),
      {
        kind: "assistant",
        id: "a-short-interim",
        at: 8,
        text: "Moving to the final export step now.",
        streaming: false,
      },
      tool("t4", "c4"),
      {
        kind: "thinking",
        id: "r-pre-answer",
        at: 10,
        text: preAnswerBody,
        streaming: false,
      },
      {
        kind: "assistant",
        id: "a-final",
        at: 11,
        text: "Done.",
        streaming: false,
      },
    ];

    const first = antigravityTranscriptItems(items, false);
    const second = antigravityTranscriptItems(items, false);

    // Substantive mid-turn milestone promotes to assistant and strips boilerplate lead-in.
    expect(first[1]).toMatchObject({
      id: "r-milestone",
      kind: "assistant",
      text: milestoneBody,
      streaming: false,
    });
    expect(first[1]).toBe(second[1]);

    // Brief thought, oversized deep-reasoning dump, short interim assistant, and pre-answer thought stay as thinking.
    expect(first[3]).toMatchObject({ id: "r-short", kind: "thinking" });
    expect(first[5]).toMatchObject({ id: "r-huge", kind: "thinking" });
    expect(first[7]).toMatchObject({ id: "a-short-interim", kind: "thinking" });
    expect(first[9]).toMatchObject({ id: "r-pre-answer", kind: "thinking" });

    // Final answer stays an assistant response even when short.
    expect(first[10]).toMatchObject({ id: "a-final", kind: "assistant", text: "Done." });

    // Rendered Antigravity HTML highlights the milestone permanently as an interim update and frames the final answer cleanly.
    const html = renderAgentActivity("antigravity", items, "idle");
    expect(html).toContain("official-answer official-answer--antigravity is-interim-update");
    expect(html).toContain(milestoneBody);
    expect(html).not.toContain("I&#x27;m thinking through how to approach this.");
    expect(html).toContain("official-answer-divider");
    expect(html).toContain("Done.");

    // While a long thought is still streaming with no later tool yet, it stays in Thinking.
    const streamingTurn: AgentItem[] = [
      { kind: "user", id: "u2", at: 1, text: "Work" },
      { kind: "thinking", id: "r-live", at: 2, text: milestoneBody, streaming: true },
    ];
    expect(antigravityTranscriptItems(streamingTurn, true)[1]).toMatchObject({
      id: "r-live",
      kind: "thinking",
    });
  });

  test("truncates long latest thinking traces after 500 characters with an expand toggle", () => {
    const shortTrace = "Checking the animation frames and audio sync.";
    expect(truncateThinkingPreview(shortTrace)).toEqual({
      text: shortTrace,
      truncated: false,
    });

    const longTrace =
      "Analyzing every scene transition and audio cue in the video timeline. ".repeat(14);
    const preview = truncateThinkingPreview(longTrace, 500);
    expect(preview.truncated).toBe(true);
    expect(preview.text.endsWith("...")).toBe(true);
    expect(preview.text.length).toBeLessThanOrEqual(503);

    const html = renderAgentActivity(
      "antigravity",
      [
        { kind: "user", id: "u-long", at: 1, text: "Analyze frames" },
        { kind: "thinking", id: "r-long", at: 2, text: longTrace, streaming: true },
      ],
      "working",
    );
    expect(html).toContain("agent-thinking-latest is-streaming is-truncated");
    expect(html).toContain("...");
    expect(html).toContain("Show more");
    expect(html).toContain('aria-expanded="false"');

    const shortHtml = renderAgentActivity(
      "antigravity",
      [
        { kind: "user", id: "u-short", at: 1, text: "Analyze frames" },
        { kind: "thinking", id: "r-short", at: 2, text: shortTrace, streaming: true },
      ],
      "working",
    );
    expect(shortHtml).not.toContain("is-truncated");
    expect(shortHtml).not.toContain("Show more");
  });

  test("renders the sent clock time in the center of interim update dividers", () => {
    const sentAt = new Date(2026, 4, 15, 8, 7, 0).getTime();
    expect(formatMessageTime(sentAt)).toBe("08:07");
    expect(formatMessageTime(0)).toBeNull();
    expect(formatMessageTime(42)).toBeNull();
    expect(formatMessageTime(Number.NaN)).toBeNull();

    const longInterim =
      "Completed the first audio mix pass across all forty-five custom segments and verified every digital silence interval cleanly.";
    const claudeHtml = renderAgentActivity(
      "claude",
      [
        { kind: "user", id: "u-time", at: sentAt - 60_000, text: "Check status" },
        { kind: "assistant", id: "a-interim", at: sentAt, text: longInterim, streaming: false },
        { kind: "assistant", id: "a-final", at: sentAt + 30_000, text: "All done.", streaming: false },
      ],
      "idle",
    );
    expect(claudeHtml).toContain("official-interim-divider");
    expect(claudeHtml).toContain("official-interim-time");
    expect(claudeHtml).toContain(">08:07</time>");
    expect(claudeHtml).toContain('aria-label="Sent at 08:07"');
    // The final answer also shows its own sent time.
    expect(claudeHtml).toContain("official-answer-time");
    expect(claudeHtml.match(/>08:07<\/time>/g)).toHaveLength(2);

    // Synthetic test timestamps fall back to a plain hairline with no bogus 1970 clock.
    const syntheticHtml = renderAgentActivity(
      "claude",
      [
        { kind: "user", id: "u-synth", at: 1, text: "Check status" },
        { kind: "assistant", id: "a-synth", at: 2, text: longInterim, streaming: false },
        { kind: "assistant", id: "a-synth-final", at: 3, text: "Done.", streaming: false },
      ],
      "idle",
    );
    expect(syntheticHtml).toContain("official-interim-divider--plain");
    expect(syntheticHtml).not.toContain("official-interim-time");

    for (const agent of ["cursor", "opencode"] as const) {
      const providerHtml = renderAgentActivity(
        agent,
        [
          { kind: "user", id: `${agent}-u`, at: sentAt - 60_000, text: "Check" },
          { kind: "assistant", id: `${agent}-a`, at: sentAt, text: longInterim, streaming: false },
          {
            kind: "tool",
            id: `${agent}-t`,
            at: sentAt + 5_000,
            callId: `${agent}-call`,
            name: "Read",
            tool: "read",
            title: "Read file",
            status: "running",
            command: null,
            output: "",
            changes: [],
          },
        ],
        "working",
      );
      expect(providerHtml).toContain("official-interim-divider");
      expect(providerHtml).toContain(">08:07</time>");
    }
  });
});
