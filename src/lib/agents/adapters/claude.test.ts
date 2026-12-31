import { afterEach, describe, expect, jest, test } from "bun:test";

import type { AdapterContext, ClaudeSubagentSnapshot } from "../adapter";
import {
  autoQuestionAnswers,
  handleUnattendedPermission,
} from "../autoApproval";
import { applyEvent, type AgentEvent } from "../events";
import type { AgentLaunch } from "../launch";
import { subagentInteractions } from "../subagentInteractions";
import { subagentRosters, subagentsForTurn } from "../subagents";
import { emptyUsage, type AgentSessionState } from "../types";
import { createClaudeAdapter } from "./claude";

const launch: AgentLaunch = {
  agent: "claude",
  program: "claude",
  env: {},
  wrapperArgs: [],
  forwardArgs: [],
  args: [],
  prompt: null,
  model: null,
  effort: null,
  resume: false,
  resumeId: null,
};

const image = {
  id: "image-1",
  name: "screenshot.png",
  mimeType: "image/png" as const,
  dataUrl: "data:image/png;base64,aGVsbG8=",
  thumbnailDataUrl: "data:image/webp;base64,dGh1bWJuYWls",
  size: 5,
};

function harness(overrides: Partial<AgentLaunch> = {}) {
  const events: AgentEvent[] = [];
  const sent: unknown[] = [];
  const adapter = createClaudeAdapter();
  const ctx: AdapterContext = {
    cwd: "H:/project",
    launch: { ...launch, ...overrides },
    send: (message) => sent.push(message),
    emit: (event) => events.push(event),
  };
  const feed = (frame: unknown) => adapter.receive(JSON.stringify(frame), ctx);
  const state = () =>
    events.reduce<AgentSessionState>(applyEvent, {
      termId: "t1",
      agent: "claude",
      program: "claude",
      label: "Claude Code",
      mark: "CC",
      accent: "#d97757",
      status: "starting",
      cwd: "H:/project",
      model: null,
      effort: null,
      models: [],
      sessionId: null,
      goal: null,
      items: [],
      pending: [],
      permission: null,
      usage: emptyUsage(),
      error: null,
      commands: [],
      started: false,
    });
  return { adapter, ctx, events, sent, feed, state };
}

/** The delta pair that opens and fills one streamed content block. */
function streamBlock(index: number, block: unknown, deltas: unknown[]) {
  return [
    { type: "stream_event", event: { type: "content_block_start", index, content_block: block } },
    ...deltas.map((delta) => ({
      type: "stream_event",
      event: { type: "content_block_delta", index, delta },
    })),
    { type: "stream_event", event: { type: "content_block_stop", index } },
  ];
}

function launchBackgroundAgent(h: ReturnType<typeof harness>, callId: string, taskId: string) {
  h.feed({ type: "assistant", message: { content: [{
    type: "tool_use", id: callId, name: "Agent", input: { description: `Work on ${taskId}` },
  }] } });
  h.feed({ type: "user", toolUseResult: { status: "async_launched", agentId: taskId },
    message: { content: [{ type: "tool_result", tool_use_id: callId,
      content: `Async agent launched successfully. Agent ID: ${taskId}` }] },
  });
}

describe("claude adapter", () => {
  test("applies Fast Mode as a session flag and follows acknowledgements and provider state", () => {
    const h = harness({ model: "opus" });
    h.adapter.start(h.ctx);
    const ack = (response: unknown, subtype = "success") => h.feed({ type: "control_response",
      response: { request_id: (h.sent.at(-1) as { request_id: string }).request_id, subtype, response } });
    ack({ fast_mode_state: "off", fast_mode_disabled_reason: "sdk_opt_in_required",
      models: [{ value: "opus", supportsFastMode: true }] });
    expect(h.state().models[0].supportsFastMode).toBe(true);
    expect(h.adapter.command?.("/fast", h.ctx)).toBe("handled");
    expect(h.sent.at(-1)).toMatchObject({ request: { subtype: "apply_flag_settings", settings: { fastMode: true } } });
    expect(h.state()).toMatchObject({ fastMode: "off", fastModePending: true });
    ack({});
    expect(h.state()).toMatchObject({ fastMode: "on", fastModePending: false });
    h.feed({ type: "system", subtype: "init", fast_mode_state: "cooldown" });
    expect(h.state().fastMode).toBe("cooldown");
    h.adapter.command?.("/fast off", h.ctx);
    expect(h.sent.at(-1)).toMatchObject({ request: { settings: { fastMode: false } } });
    ack({}, "error");
    expect(h.state()).toMatchObject({ fastMode: "cooldown", fastModePending: false });
    h.feed({ type: "result", fast_mode_state: "off", fast_mode_disabled_reason: "free" });
    expect(h.state().fastMode).toBeNull();
  });

  test("discovers new models before the first prompt and can select them", async () => {
    const h = harness();
    h.adapter.start(h.ctx);
    const initialize = h.sent[0] as { request_id: string };
    expect(initialize).toMatchObject({ request: { subtype: "initialize" } });
    h.feed({
      type: "control_response",
      response: {
        subtype: "success", request_id: initialize.request_id,
        response: { models: [
          { value: "sonnet", displayName: "Sonnet 5.5", supportedEffortLevels: ["low", "high"] },
          { value: "future-model", displayName: "Future model", supportsEffort: false },
          { value: "sonnet", displayName: "Duplicate" },
          null, { displayName: "Missing ID" },
        ] },
      },
    });
    expect(h.state().models).toEqual([
      { id: "sonnet", label: "Sonnet 5.5", efforts: ["low", "high"] },
      { id: "future-model", label: "Future model", efforts: [] },
    ]);
    const change = h.adapter.configure?.("model", "future-model", h.ctx);
    const request = h.sent.at(-1) as { request_id: string };
    expect(request).toMatchObject({ request: { subtype: "set_model", model: "future-model" } });
    h.feed({ type: "control_response", response: { subtype: "success", request_id: request.request_id } });
    await change;
    expect(h.state().model).toBe("future-model");
  });

  test("refreshes the live catalog and selects a newly released Haiku without a chat turn", async () => {
    const h = harness();
    h.adapter.start(h.ctx);
    const initialize = h.sent[0] as { request_id: string };
    h.adapter.refreshModels?.(h.ctx);
    expect(h.sent).toHaveLength(1);
    h.feed({ type: "control_response", response: {
      subtype: "success", request_id: initialize.request_id,
      response: { models: [{ value: "haiku", displayName: "Haiku", resolvedModel: "claude-haiku-4-5-20251001" }] },
    } });
    const first = h.sent.at(-1) as { request_id: string };
    expect(first).toMatchObject({ request: { subtype: "list_models" } });
    h.feed({ type: "control_response", response: {
      subtype: "success", request_id: first.request_id,
      response: { models: [{ value: "haiku", displayName: "Haiku", resolvedModel: "claude-haiku-4-5-20251001" }] },
    } });
    h.ctx.emit({ type: "status", status: "working" });
    h.adapter.refreshModels?.(h.ctx);
    const refresh = h.sent.at(-1) as { request_id: string };
    const sentCount = h.sent.length;
    h.adapter.refreshModels?.(h.ctx);
    expect(h.sent).toHaveLength(sentCount);
    h.feed({ type: "control_response", response: {
      subtype: "success", request_id: refresh.request_id,
      response: { models: [
        { value: "haiku", displayName: "Haiku", resolvedModel: "claude-haiku-5-5", supportedEffortLevels: ["low", "high"] },
        { value: "new-family", displayName: "New family" },
        { value: "retired", displayName: "Retired", disabled: true },
      ] },
    } });
    expect(h.state().models).toEqual([
      { id: "haiku", label: "Haiku 5.5", resolvedModel: "claude-haiku-5-5", efforts: ["low", "high"] },
      { id: "new-family", label: "New family", efforts: [], reportsEfforts: false },
    ]);
    expect(h.state().status).toBe("working");
    expect(h.state().items).toEqual([]);
    const change = h.adapter.configure?.("model", "haiku", h.ctx);
    const request = h.sent.at(-1) as { request_id: string };
    expect(request).toMatchObject({ request: { subtype: "set_model", model: "haiku" } });
    h.feed({ type: "control_response", response: { subtype: "success", request_id: request.request_id } });
    await change;
    expect(h.state().model).toBe("haiku");
    expect(h.sent.every((message) => (message as { type: string }).type === "control_request")).toBe(true);
  });

  test("validates new effort IDs against the selected Claude model and preserves their wire spelling", async () => {
    const h = harness();
    h.adapter.start(h.ctx);
    const ack = (response: unknown) => h.feed({ type: "control_response", response: {
      subtype: "success", request_id: (h.sent.at(-1) as { request_id: string }).request_id, response,
    } });
    ack({ models: [
      { value: "default", supportedEffortLevels: ["low"] },
      { value: "novel", resolvedModel: "claude-novel-8-2", supportedEffortLevels: [
        { value: "Deep-2" }, "Deep-2", "", { value: "hidden", disabled: true },
      ] },
    ] });
    expect(h.adapter.command?.("/effort Deep-2", h.ctx)).toBe("handled");
    expect(h.state().effort).toBeNull();
    const change = h.adapter.configure?.("model", "novel", h.ctx);
    ack({});
    await change;
    expect(h.state().models[1]).toEqual({
      id: "novel", label: "Novel 8.2", resolvedModel: "claude-novel-8-2", efforts: ["Deep-2"],
    });
    expect(h.adapter.command?.("/effort Deep-2", h.ctx)).toBe("prompt");
    h.feed({ type: "assistant", message: { model: "<synthetic>", content: [
      { type: "text", text: "Set effort level to deep-2 (this session only)" },
    ] } });
    expect(h.state().effort).toBe("Deep-2");
    expect(h.adapter.command?.("/effort low", h.ctx)).toBe("handled");
    expect(h.state().effort).toBe("Deep-2");
  });

  test("uses the settings selection before the first prompt and clears an incompatible effort on switch", async () => {
    const h = harness();
    h.ctx.modelSelection = () => ({ model: "sable", effort: "new" });
    h.adapter.start(h.ctx);
    h.feed({ type: "control_response", response: {
      subtype: "success", request_id: (h.sent[0] as { request_id: string }).request_id,
      response: { models: [
        { value: "default", supportedEffortLevels: ["low"] },
        { value: "sable", supportedEffortLevels: ["new"] },
      ] },
    } });
    expect(h.adapter.command?.("/effort new", h.ctx)).toBe("prompt");
    const change = h.adapter.configure?.("model", "default", h.ctx);
    h.feed({ type: "control_response", response: {
      subtype: "success", request_id: (h.sent.at(-1) as { request_id: string }).request_id,
    } });
    await change;
    expect(h.state().effort).toBeNull();
  });

  test("retains legacy effort commands and selection until a model explicitly rules them out", async () => {
    const h = harness({ effort: "high" });
    const ack = (response: unknown) => h.feed({ type: "control_response", response: {
      subtype: "success", request_id: (h.sent.at(-1) as { request_id: string }).request_id, response,
    } });
    const switchTo = async (id: string) => {
      const pending = h.adapter.configure?.("model", id, h.ctx);
      ack({});
      await pending;
    };
    h.adapter.start(h.ctx);
    ack({ models: [
      { value: "default" }, { value: "opus" },
      { value: "no-effort", supportsEffort: false }, { value: "no-levels", supportedEffortLevels: [] },
    ] });
    expect(h.adapter.command?.("/effort high", h.ctx)).toBe("prompt");
    await switchTo("opus");
    expect(h.state().effort).toBe("high");
    expect(h.adapter.command?.("/effort high", h.ctx)).toBe("prompt");
    for (const id of ["no-effort", "no-levels"]) {
      await switchTo(id);
      expect(h.state().effort).toBeNull();
      expect(h.adapter.command?.("/effort high", h.ctx)).toBe("handled");
    }
  });

  test.each([true, false])("keeps commands from a late initialize without replacing newer models (query answered first: %s)", (queryFirst) => {
    const h = harness();
    const now = jest.spyOn(Date, "now");
    try {
      now.mockReturnValue(1_000);
      h.adapter.start(h.ctx);
      now.mockReturnValue(11_500);
      h.adapter.refreshModels?.(h.ctx);
      expect(h.sent).toHaveLength(2);
      for (const i of queryFirst ? [1, 0] : [0, 1]) {
        h.feed({ type: "control_response", response: {
          subtype: "success", request_id: (h.sent[i] as { request_id: string }).request_id,
          response: {
            models: [{ value: i ? "updated" : "obsolete" }],
            commands: i ? [] : [{ name: "late", description: "Available after startup" }],
          },
        } });
      }
      expect(h.sent).toHaveLength(2);
      expect(h.state().models.map(row => row.id)).toEqual(["updated"]);
      expect(h.state().commands).toEqual([{ name: "/late", description: "Available after startup" }]);
    } finally { now.mockRestore(); }
  });

  test("retains the discovered catalog on refresh errors and allows another refresh", () => {
    for (const reply of [
      { subtype: "error", error: "Unsupported request" },
      { subtype: "success", response: { models: [] } },
      { subtype: "success", response: { models: [null, {}, { value: " " }] } },
    ]) {
      const h = harness();
      const models = [{ id: "haiku", label: "Haiku 5.5", resolvedModel: "claude-haiku-5-5", efforts: [] }];
      h.ctx.emit({ type: "session", models });
      h.adapter.refreshModels?.(h.ctx);
      const request = h.sent.at(-1) as { request_id: string };
      h.feed({ type: "control_response", response: { ...reply, request_id: request.request_id } });
      expect(h.state().models).toEqual(models);
      h.adapter.refreshModels?.(h.ctx);
      expect(h.sent).toHaveLength(2);
    }
  });

  test("uses resolved CLI versions, preserves selection aliases and discovers native commands", async () => {
    const h = harness();
    h.adapter.start(h.ctx);
    const initialize = h.sent[0] as { request_id: string };
    h.feed({ type: "control_response", response: { subtype: "success", request_id: initialize.request_id, response: {
      models: [
        { value: "default", displayName: "Default (recommended)", resolvedModel: "claude-opus-7-2", supportedEffortLevels: ["medium", "max"] },
        { value: "opus", displayName: "Opus", resolvedModel: "claude-opus-7-2", supportedEffortLevels: ["medium", "max"] },
        { value: "claude-fable-6-1[1m]", displayName: "Fable", resolvedModel: "claude-fable-6-1", supportedEffortLevels: ["high"] },
        { value: "haiku", displayName: "Haiku", resolvedModel: "claude-haiku-5-1" },
      ], commands: [{ name: "new-command", description: "Native capability" }, { name: "__internal" }],
    } } });
    expect(h.state().models).toEqual([
      { id: "default", label: "Default (Opus 7.2)", resolvedModel: "claude-opus-7-2", efforts: ["medium", "max"] },
      { id: "opus", label: "Opus 7.2", resolvedModel: "claude-opus-7-2", efforts: ["medium", "max"] },
      { id: "claude-fable-6-1[1m]", label: "Fable 6.1 (1M)", resolvedModel: "claude-fable-6-1[1m]", efforts: ["high"] },
      { id: "haiku", label: "Haiku 5.1", resolvedModel: "claude-haiku-5-1", efforts: [], reportsEfforts: false },
    ]);
    expect(h.state().commands).toEqual([{ name: "/new-command", description: "Native capability" }]);
    const change = h.adapter.configure?.("model", "opus", h.ctx);
    const request = h.sent.at(-1) as { request_id: string };
    expect(request).toMatchObject({ request: { subtype: "set_model", model: "opus" } });
    h.feed({ type: "control_response", response: { subtype: "success", request_id: request.request_id } });
    await change;
    h.feed({ type: "system", subtype: "init", model: "claude-opus-6-1", slash_commands: ["new-command"] });
    expect(h.state().models[1].label).toBe("Opus 7.2");
    expect(h.state().model).toBe("claude-opus-6-1");
    expect(h.state().commands[0].description).toBe("Native capability");
  });

  test("keeps fallback models when discovery fails or returns no valid models", () => {
    for (const reply of [
      { subtype: "error", error: "Unsupported request" },
      { subtype: "success", response: {} },
      { subtype: "success", response: { models: [null, {}, { value: " " }] } },
    ]) {
      const h = harness();
      h.ctx.emit({ type: "session", models: [{ id: "sonnet", label: "Sonnet", efforts: [] }] });
      h.adapter.start(h.ctx);
      const request = h.sent[0] as { request_id: string };
      h.feed({ type: "control_response", response: { ...reply, request_id: request.request_id } });
      expect(h.state().models.map((model) => model.id)).toEqual(["sonnet"]);
      expect(h.state().status).toBe("idle");
    }
  });

  test("does not discover Anthropic models for the Claudex proxy", () => {
    const h = harness({ program: "claudex" });
    h.adapter.start(h.ctx);
    h.adapter.refreshModels?.(h.ctx);
    expect(h.sent).toEqual([]);
  });

  test("reads identity out of the init frame", () => {
    const h = harness();
    h.feed({
      type: "system",
      subtype: "init",
      session_id: "abc",
      model: "claude-opus-5",
      cwd: "H:/project",
      slash_commands: ["review", "compact"],
    });
    const state = h.state();
    expect(state.sessionId).toBe("abc");
    expect(state.model).toBe("claude-opus-5");
    expect(state.commands.map((c) => c.name)).toEqual(["/review", "/compact"]);
  });

  test("streams thinking and prose into separate timeline items", () => {
    const h = harness();
    h.feed({ type: "stream_event", event: { type: "message_start" } });
    for (const frame of streamBlock(0, { type: "thinking" }, [
      { type: "thinking_delta", thinking: "The user wants" },
      { type: "thinking_delta", thinking: " a one-word greeting." },
    ])) {
      h.feed(frame);
    }
    for (const frame of streamBlock(1, { type: "text" }, [
      { type: "text_delta", text: "Hey!" },
    ])) {
      h.feed(frame);
    }

    const items = h.state().items;
    expect(items.map((item) => item.kind)).toEqual(["thinking", "assistant"]);
    expect(items[0]).toMatchObject({
      text: "The user wants a one-word greeting.",
      streaming: false,
    });
    expect(items[1]).toMatchObject({ text: "Hey!", streaming: false });
  });

  test("uses the settled assistant message to catch up a lagging text stream", () => {
    const h = harness();
    h.feed({ type: "stream_event", event: { type: "message_start" } });
    h.feed({
      type: "stream_event",
      event: {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text" },
      },
    });
    h.feed({
      type: "stream_event",
      event: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "The partial answer" },
      },
    });

    const streamedId = h.state().items[0]?.id;
    h.feed({
      type: "assistant",
      message: {
        id: "message-1",
        content: [
          {
            type: "text",
            text: "The partial answer is replaced immediately by the complete response.",
          },
        ],
      },
    });

    expect(h.state().items).toEqual([
      expect.objectContaining({
        kind: "assistant",
        id: streamedId,
        text: "The partial answer is replaced immediately by the complete response.",
        streaming: false,
      }),
    ]);
  });

  test("does not duplicate text when the settled message omits streamed thinking", () => {
    const h = harness();
    h.feed({ type: "stream_event", event: { type: "message_start" } });
    for (const frame of streamBlock(0, { type: "thinking" }, [
      { type: "thinking_delta", thinking: "Checking the implementation." },
    ])) {
      h.feed(frame);
    }
    for (const frame of streamBlock(1, { type: "text" }, [
      { type: "text_delta", text: "The partial answer." },
    ])) {
      h.feed(frame);
    }

    const streamedId = h.state().items.find((item) => item.kind === "assistant")?.id;
    h.feed({
      type: "assistant",
      message: {
        id: "message-with-hidden-thinking",
        content: [{ type: "text", text: "The complete answer." }],
      },
    });

    const answers = h.state().items.filter((item) => item.kind === "assistant");
    expect(answers).toEqual([
      expect.objectContaining({
        id: streamedId,
        text: "The complete answer.",
        streaming: false,
      }),
    ]);
  });

  test("recovers thinking from a settled message when partial events are missing", () => {
    const h = harness();
    h.feed({
      type: "assistant",
      message: {
        id: "settled-thinking",
        content: [
          { type: "thinking", thinking: "Checking the affected paths." },
          { type: "text", text: "I found the affected paths." },
        ],
      },
    });

    expect(h.state().items.map((item) => [item.kind, item.text])).toEqual([
      ["thinking", "Checking the affected paths."],
      ["assistant", "I found the affected paths."],
    ]);
  });

  test("settled thinking completes its streamed block without a duplicate", () => {
    const h = harness();
    h.feed({ type: "stream_event", event: { type: "message_start" } });
    for (const frame of streamBlock(0, { type: "thinking" }, [
      { type: "thinking_delta", thinking: "Checking" },
    ])) h.feed(frame);
    const streamedId = h.state().items[0]?.id;
    h.feed({
      type: "assistant",
      message: {
        id: "thinking-message",
        content: [{ type: "thinking", thinking: "Checking the affected paths." }],
      },
    });

    expect(h.state().items).toEqual([
      expect.objectContaining({
        kind: "thinking", id: streamedId, text: "Checking the affected paths.", streaming: false,
      }),
    ]);
  });

  test("settled messages without stream events do not overwrite earlier blocks", () => {
    const h = harness();
    h.feed({ type: "stream_event", event: { type: "message_start" } });
    for (const frame of streamBlock(0, { type: "text" }, [
      { type: "text_delta", text: "First update." },
    ])) h.feed(frame);
    h.feed({
      type: "assistant",
      message: { id: "first", content: [{ type: "text", text: "First update." }] },
    });
    h.feed({
      type: "assistant",
      message: { id: "second", content: [{ type: "text", text: "Second update." }] },
    });

    expect(h.state().items.filter((item) => item.kind === "assistant").map((item) => item.text))
      .toEqual(["First update.", "Second update."]);
  });

  test("keeps interim comments single across tool rounds", () => {
    const h = harness();
    const comments = [
      "I will inspect the end of the array.",
      "I will validate the new entries.",
      "Three entries overlap. I will replace them.",
    ];

    for (const [round, comment] of comments.entries()) {
      h.feed({ type: "stream_event", event: { type: "message_start" } });
      for (const frame of streamBlock(0, { type: "thinking" }, [
        { type: "thinking_delta", thinking: `Planning round ${round + 1}.` },
      ])) {
        h.feed(frame);
      }
      for (const frame of streamBlock(1, { type: "text" }, [
        { type: "text_delta", text: comment },
      ])) {
        h.feed(frame);
      }
      h.feed({
        type: "assistant",
        message: {
          id: `message-${round + 1}`,
          content: [{ type: "text", text: comment }],
        },
      });
      for (const frame of streamBlock(
        2,
        { type: "tool_use", id: `tool-${round + 1}`, name: "Bash" },
        [{ type: "input_json_delta", partial_json: '{"command":"echo ok"}' }],
      )) {
        h.feed(frame);
      }
    }

    const answers = h.state().items.filter((item) => item.kind === "assistant");
    expect(answers.map((item) => item.text)).toEqual(comments);
  });

  test("shows settled assistant text even when no text delta was received", () => {
    const h = harness();
    h.feed({
      type: "assistant",
      message: {
        id: "message-2",
        content: [{ type: "text", text: "Already complete." }],
      },
    });

    expect(h.state().items[0]).toMatchObject({
      kind: "assistant",
      id: "message-2-b0",
      text: "Already complete.",
      streaming: false,
    });
  });

  test("names a tool call from its streamed input before the result lands", () => {
    const h = harness();
    h.feed({ type: "stream_event", event: { type: "message_start" } });
    for (const frame of streamBlock(0, { type: "tool_use", id: "toolu_1", name: "Bash" }, [
      { type: "input_json_delta", partial_json: '{"command":"bun ' },
      { type: "input_json_delta", partial_json: 'test"}' },
    ])) {
      h.feed(frame);
    }

    const tool = h.state().items[0];
    expect(tool).toMatchObject({
      kind: "tool",
      callId: "toolu_1",
      tool: "execute",
      title: "Bash · bun test",
      command: "bun test",
      status: "running",
    });
  });

  test("lifts Agent identity and prompt into structured subagent metadata", () => {
    const h = harness();
    h.feed({
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "task-1",
            name: "Agent",
            input: {
              description: "Inspect parser tests",
              subagent_type: "Explore",
              prompt: "Find the fixture that breaks the parser",
              model: "haiku",
            },
          },
        ],
      },
    });

    expect(h.state().items[0]).toMatchObject({
      kind: "tool",
      tool: "task",
      title: "Inspect parser tests",
      subagent: {
        label: "Inspect parser tests",
        role: "Explore",
        prompt: "Find the fixture that breaks the parser",
        model: "haiku",
      },
    });
  });

  test("keeps an asynchronously launched Agent running until its task notification", () => {
    const h = harness();
    h.adapter.prompt({ text: "Build the animations", images: [] }, h.ctx);
    h.feed({
      type: "assistant",
      message: {
        content: [{
          type: "tool_use",
          id: "agent-background",
          name: "Agent",
          input: { description: "Author the shots", prompt: "Build the animations" },
        }],
      },
    });
    h.feed({
      type: "user",
      message: {
        content: [{
          type: "tool_result",
          tool_use_id: "agent-background",
          content: "Async agent launched successfully. Agent ID: agent-42",
        }],
      },
      toolUseResult: { status: "async_launched", agentId: "agent-42" },
    });
    h.feed({ type: "result", subtype: "success", is_error: false });

    expect(h.state().items.find((item) => item.kind === "tool")).toMatchObject({
      kind: "tool",
      status: "running",
      subagent: { activity: "Working" },
    });
    expect(h.state().status).toBe("working");
    expect(h.state().workStartedAt).not.toBeNull();
    expect(h.events.filter((event) => event.type === "turn-end")).toHaveLength(0);

    h.feed({
      type: "queue-operation",
      content: "<task-notification><task-id>agent-42</task-id><status>completed</status><summary>All shots rendered</summary></task-notification>",
    });
    expect(h.state().items.find((item) => item.kind === "tool")).toMatchObject({
      kind: "tool",
      status: "done",
      output: "All shots rendered",
    });
    expect(h.state().status).toBe("working");
    h.feed({ type: "assistant", message: { stop_reason: "end_turn",
      content: [{ type: "text", text: "The animations are ready." }] } });
    expect(h.state().status).toBe("idle");
    expect(h.events.filter((event) => event.type === "turn-end")).toHaveLength(1);
  });

  test.each(["completed", "failed", "stopped"])(
    "waits for all background agents and the parent continuation when a child is %s", (status) => {
      const h = harness();
      h.adapter.prompt({ text: "Review the project", images: [] }, h.ctx);
      launchBackgroundAgent(h, "call-1", "agent-1");
      launchBackgroundAgent(h, "call-2", "agent-2");
      h.feed({ type: "result", is_error: false });
      h.feed({ type: "system", subtype: "task_notification", task_id: "agent-1",
        status, summary: "First child finished" });
      h.feed({ type: "assistant", message: { stop_reason: "end_turn",
        content: [{ type: "text", text: "Still waiting for the other agent." }] } });
      h.feed({ type: "result", is_error: false });
      expect(h.state().status).toBe("working");
      expect(h.state().workStartedAt).not.toBeNull();
      expect(h.state().items.find((item) => item.kind === "tool" && item.callId === "call-1"))
        .toMatchObject({ status: status === "completed" ? "done" : "error" });
      expect(h.events.filter((event) => event.type === "turn-end")).toHaveLength(0);

      h.feed({ type: "system", subtype: "task_notification", task_id: "agent-2",
        status: "completed", summary: "Second child finished" });
      // A child end_turn belongs to the child, not the parent continuation.
      h.feed({ type: "assistant", parent_tool_use_id: "call-2", message: {
        stop_reason: "end_turn", content: [{ type: "text", text: "Done." }],
      } });
      expect(h.state().status).toBe("working");
      h.feed({ type: "assistant", message: { stop_reason: "tool_use", content: [{
        type: "tool_use", id: "verify", name: "Bash", input: { command: "bun test" },
      }] } });
      expect(h.state().status).toBe("working");
      h.feed({ type: "assistant", message: { stop_reason: "end_turn",
        content: [{ type: "text", text: "The review is ready." }] } });
      expect(h.state().status).toBe("idle");
      expect(h.events.filter((event) => event.type === "turn-end")).toHaveLength(1);

      // Completed agents must not keep the next ordinary prompt open.
      h.adapter.prompt({ text: "Thanks", images: [] }, h.ctx);
      h.feed({ type: "result", is_error: false });
      expect(h.state().status).toBe("idle");
    },
  );

  test("tracks structured task lifecycle and ignores late progress and launch acknowledgements", () => {
    const h = harness();
    h.adapter.prompt({ text: "Review", images: [] }, h.ctx);
    h.feed({ type: "assistant", message: { content: [{ type: "tool_use", id: "call-1",
      name: "Agent", input: { description: "Inspect parser" } }] } });
    h.feed({ type: "system", subtype: "task_started", task_id: "agent-1", tool_use_id: "call-1" });
    h.feed({ type: "system", subtype: "task_progress", task_id: "agent-1",
      description: "Checking parser fixtures" });
    expect(h.state().items.find((item) => item.kind === "tool"))
      .toMatchObject({ status: "running", subagent: { activity: "Checking parser fixtures" } });
    h.feed({ type: "result", is_error: false });
    expect(h.state().status).toBe("working");
    h.feed({ type: "system", subtype: "task_notification", task_id: "agent-1",
      status: "completed", summary: "Parser reviewed" });
    h.feed({ type: "system", subtype: "task_progress", task_id: "agent-1", description: "Late update" });
    h.feed({ type: "user", tool_use_result: { status: "async_launched", agent_id: "agent-1" },
      message: { content: [{ type: "tool_result", tool_use_id: "call-1", content: "Launched" }] } });
    expect(h.state().items.find((item) => item.kind === "tool"))
      .toMatchObject({ status: "done", output: "Parser reviewed" });
    h.feed({ type: "assistant", message: { stop_reason: "end_turn", content: [] } });
    expect(h.state().status).toBe("idle");
  });

  test("reopens a finished background agent that SendMessage resumes", () => {
    const h = harness();
    h.adapter.prompt({ text: "Review", images: [] }, h.ctx);
    launchBackgroundAgent(h, "call-1", "agent-1");
    expect(h.state().items.find((item) => item.kind === "tool"))
      .toMatchObject({ status: "running", subagent: { taskId: "agent-1" } });
    h.feed({ type: "result", is_error: false });
    h.feed({ type: "system", subtype: "task_notification", task_id: "agent-1",
      status: "completed", summary: "First pass done" });
    h.feed({ type: "assistant", message: { stop_reason: "end_turn", content: [] } });
    expect(h.state().status).toBe("idle");

    h.adapter.prompt({ text: "Ask it for more", images: [] }, h.ctx);
    h.feed({ type: "assistant", message: { content: [{ type: "tool_use", id: "send-1",
      name: "SendMessage", input: { to: "agent-1", message: "Add the sources" } }] } });
    h.feed({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "send-1",
      content: "{\"success\":true}" }] } });
    h.feed({ type: "system", subtype: "task_started", task_id: "agent-1", tool_use_id: "send-1",
      description: "Adding sources" });
    const tasks = () => h.state().items.filter((item) => item.kind === "tool" && item.tool === "task");
    expect(tasks()).toHaveLength(1);
    expect(tasks()[0]).toMatchObject({ callId: "call-1", status: "running",
      subagent: { activity: "Adding sources" } });
    h.feed({ type: "result", is_error: false });
    expect(h.state().status).toBe("working");
    h.feed({ type: "system", subtype: "task_notification", task_id: "agent-1", tool_use_id: "send-1",
      status: "completed", summary: "Sources added" });
    expect(tasks()[0]).toMatchObject({ status: "done", output: "Sources added" });
    const { items } = h.state();
    expect(subagentInteractions(items, subagentRosters(items).flatMap(row => row.subagents))).toContainEqual(
      expect.objectContaining({ from: "root", to: "call-1", kind: "message", text: "Add the sources" }),
    );
  });

  test("retains the sender of a nested Claude message and the recipient's worktree", () => {
    const h = harness();
    h.feed({ type: "assistant", message: { content: [
      { type: "tool_use", id: "a", name: "Agent", input: { name: "builder" } },
      { type: "tool_use", id: "b", name: "Agent", input: { name: "reviewer" } },
    ] } });
    h.feed({ type: "assistant", parent_tool_use_id: "a", message: { content: [
      { type: "tool_use", id: "send", name: "SendMessage",
        input: { type: "message", recipient: "reviewer", content: "Check this" } },
    ] } });
    h.feed({ type: "user", parent_tool_use_id: "a", message: { content: [
      { type: "tool_result", tool_use_id: "send", content: "Sent" },
    ] } });
    h.feed({ type: "user", tool_use_result: { worktreePath: "H:/review" }, message: { content: [
      { type: "tool_result", tool_use_id: "b", content: "Reviewed" },
    ] } });
    const { items } = h.state();
    const fleet = subagentsForTurn(items);
    expect(fleet[1].item.subagent).toMatchObject({ agentPath: "reviewer", cwd: "H:/review" });
    expect(subagentInteractions(items, fleet)).toMatchObject([
      { from: "a", to: "b", kind: "message", text: "Check this" },
      { from: "b", to: "root", kind: "result", text: "Reviewed" },
    ]);
  });

  describe("background agent reconciliation", () => {
    afterEach(() => jest.useRealTimers());

    /** Lets the reconciler's awaited disk read and its follow-ups run. */
    async function settle() {
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
    }

    function diskHarness(read: (ids: string[]) => ClaudeSubagentSnapshot[]) {
      const h = harness();
      const reads: string[][] = [];
      h.ctx.readClaudeSubagents = async (sessionId, ids) => {
        expect(sessionId).toBe("session-1");
        reads.push(ids);
        return read(ids);
      };
      h.feed({ type: "system", subtype: "init", session_id: "session-1" });
      return { ...h, reads };
    }

    function snapshot(agentId: string, fields: Partial<ClaudeSubagentSnapshot>): ClaudeSubagentSnapshot {
      return {
        agentId, found: true, metaReadable: true, finished: false, stoppedByUser: false,
        updatedAt: Date.now() - 120_000, transcriptEnded: false, finalText: null, ...fields,
      };
    }

    const task = (h: ReturnType<typeof harness>) =>
      h.state().items.find((item) => item.kind === "tool" && item.tool === "task");

    test("visits all 80 children beyond the native cap even when an earlier group fails", async () => {
      jest.useFakeTimers();
      let failed = false;
      const h = diskHarness(ids => {
        if (!failed) {
          failed = true;
          throw new Error("Disk temporarily unavailable");
        }
        return ids.map(id => snapshot(id, { finished: true, transcriptEnded: true }));
      });
      h.adapter.prompt({ text: "Delegate this", images: [] }, h.ctx);
      for (let i = 0; i < 80; i++) launchBackgroundAgent(h, "call-" + i, "agent-" + i);
      h.feed({ type: "result", is_error: false });
      jest.advanceTimersByTime(15_000);
      await settle();
      await settle();
      expect(h.reads.map(batch => batch.length)).toEqual([16, 16, 16, 16, 16]);
      expect(new Set(h.reads.flat()).size).toBe(80);
      expect(h.state().items.filter(item => item.kind === "tool" && item.status === "done")).toHaveLength(64);
      jest.advanceTimersByTime(15_000);
      await settle();
      expect(h.reads.at(-1)).toEqual(h.reads[0]);
      expect(h.state().items.filter(item => item.kind === "tool" && item.status === "done")).toHaveLength(80);
      await h.adapter.dispose?.(h.ctx);
    });

    test("settles an agent Claude finished on disk but never reported", async () => {
      jest.useFakeTimers();
      const h = diskHarness((ids) => ids.map((id) => snapshot(id, {
        finished: true, transcriptEnded: true,
        finalText: "All 24 segments are delivered.\nDetails follow.",
      })));
      h.adapter.prompt({ text: "Make the video", images: [] }, h.ctx);
      launchBackgroundAgent(h, "call-1", "agent-1");
      h.feed({ type: "result", is_error: false });
      expect(task(h)).toMatchObject({ status: "running" });
      expect(h.state().status).toBe("working");

      jest.advanceTimersByTime(15_000);
      await settle();
      expect(h.reads).toEqual([["agent-1"]]);
      expect(task(h)).toMatchObject({
        status: "done",
        output: "All 24 segments are delivered.\nDetails follow.",
        subagent: { activity: "All 24 segments are delivered." },
      });

      // Claude went quiet, so the turn held open for that agent is released.
      jest.setSystemTime(new Date(Date.now() + 60_000));
      jest.advanceTimersByTime(15_000);
      await settle();
      expect(h.state().status).toBe("idle");
      expect(h.events.filter((event) => event.type === "turn-end")).toHaveLength(1);
    });

    test("leaves working agents alone and gives Claude's notification time to land", async () => {
      jest.useFakeTimers();
      let finishedAt = 0;
      const h = diskHarness((ids) => ids.map((id) => snapshot(id, finishedAt
        ? { finished: true, transcriptEnded: true, updatedAt: finishedAt }
        : { updatedAt: Date.now() })));
      launchBackgroundAgent(h, "call-1", "agent-1");
      jest.advanceTimersByTime(15_000);
      await settle();
      expect(task(h)).toMatchObject({ status: "running" });

      finishedAt = Date.now();
      jest.advanceTimersByTime(15_000);
      await settle();
      expect(h.reads.length).toBe(2);
      expect(task(h)).toMatchObject({ status: "running" });

      h.feed({ type: "system", subtype: "task_notification", task_id: "agent-1",
        status: "completed", summary: "Reported normally" });
      expect(task(h)).toMatchObject({ status: "done", output: "Reported normally" });
      jest.advanceTimersByTime(60_000);
      await settle();
      expect(h.reads.length).toBe(2);
    });

    test("uses a final answer when a crash zeroed the sidecar", async () => {
      jest.useFakeTimers();
      const h = diskHarness((ids) => ids.map((id) => snapshot(id, {
        metaReadable: false, transcriptEnded: true, finalText: "Done.",
      })));
      launchBackgroundAgent(h, "call-1", "agent-1");
      jest.advanceTimersByTime(15_000);
      await settle();
      expect(task(h)).toMatchObject({ status: "done", output: "Done." });
    });

    test("marks a run that ended without a final answer as stopped", async () => {
      jest.useFakeTimers();
      const h = diskHarness((ids) => ids.map((id) => snapshot(id, { finished: true })));
      launchBackgroundAgent(h, "call-1", "agent-1");
      jest.advanceTimersByTime(15_000);
      await settle();
      expect(task(h)).toMatchObject({
        status: "error", subagent: { activity: "Delegated work ended without a report" },
      });
    });

    test("a reattached process settles running agents it never tracked", () => {
      const h = harness();
      launchBackgroundAgent(h, "call-live", "agent-live");
      const checkpoint = h.adapter.checkpoint!();
      const restored = harness();
      expect(restored.adapter.restore!(checkpoint)).toBe(true);
      const items = [
        ...h.state().items,
        { kind: "tool" as const, id: "tool-old", at: 1, callId: "call-old", name: "Agent",
          tool: "task" as const, title: "Document animations owner", status: "running" as const,
          command: null, output: "", changes: [], subagent: { taskId: "agent-old" } },
      ];
      restored.events.push({ type: "transcript", items });
      restored.adapter.reattached!(restored.ctx, items);
      const rows = restored.state().items.filter((item) => item.kind === "tool");
      expect(rows.find((item) => item.callId === "call-live")).toMatchObject({ status: "running" });
      expect(rows.find((item) => item.callId === "call-old")).toMatchObject({
        status: "error", subagent: { activity: "Stopped before reporting back" },
      });
    });

    test("reopens a finished agent only when disk shows a new run", async () => {
      jest.useFakeTimers();
      let revived = false;
      const h = diskHarness((ids) => ids.map((id) => snapshot(id, revived
        ? { updatedAt: Date.now() + 5_000 }
        : { finished: true, transcriptEnded: true })));
      launchBackgroundAgent(h, "call-1", "agent-1");
      h.feed({ type: "system", subtype: "task_notification", task_id: "agent-1",
        status: "completed", summary: "First pass" });

      // A late frame from the run that just ended.
      h.feed({ type: "system", subtype: "task_progress", task_id: "agent-1", description: "Late" });
      jest.advanceTimersByTime(3_000);
      await settle();
      expect(task(h)).toMatchObject({ status: "done" });

      // A revival Claude did not announce with task_started.
      revived = true;
      h.feed({ type: "system", subtype: "task_progress", task_id: "agent-1", description: "Again" });
      jest.advanceTimersByTime(3_000);
      await settle();
      expect(task(h)).toMatchObject({ status: "running" });
    });
  });

  test("routes frames for agents restored from history to their original rows", () => {
    const h = harness();
    const items = [
      { kind: "user" as const, id: "user-1", at: 1, text: "Make the video" },
      { kind: "tool" as const, id: "tool-call-1", at: 2, callId: "call-1", name: "Agent",
        tool: "task" as const, title: "Research dossier", status: "error" as const, command: null,
        output: "Stopped before reporting back.", changes: [],
        subagent: { label: "Research dossier", taskId: "agent-1" } },
    ];
    h.events.push({ type: "transcript", items });
    h.adapter.adoptTranscript!(items);
    h.adapter.prompt({ text: "Ask research to continue", images: [] }, h.ctx);
    h.feed({ type: "system", subtype: "task_started", task_id: "agent-1", tool_use_id: "send-1" });
    const tasks = () => h.state().items.filter((item) => item.kind === "tool");
    expect(tasks()).toHaveLength(1);
    expect(tasks()[0]).toMatchObject({ callId: "call-1", status: "running" });
    h.feed({ type: "user", message: { content: [{ type: "text", text:
      "<task-notification><task-id>agent-1</task-id><tool-use-id>send-1</tool-use-id>" +
      "<status>completed</status><summary>Dossier saved</summary></task-notification>" }] } });
    expect(tasks()).toHaveLength(1);
    expect(tasks()[0]).toMatchObject({ status: "done", output: "Dossier saved" });
  });

  test.each(["structured", "xml"])("correlates %s completion by tool-use id without a launch task id", (format) => {
    const h = harness();
    h.adapter.prompt({ text: "Review", images: [] }, h.ctx);
    h.feed({ type: "assistant", message: { content: [{ type: "tool_use", id: "call-1",
      name: "Task", input: { description: "Inspect parser" } }] } });
    h.feed({ type: "user", toolUseResult: { status: "async_launched" },
      message: { content: [{ type: "tool_result", tool_use_id: "call-1", content: "Launched" }] } });
    h.feed({ type: "result", is_error: false });
    expect(h.state().status).toBe("working");
    h.feed(format === "structured"
      ? { type: "system", subtype: "task_notification", task_id: "agent-1", tool_use_id: "call-1",
          status: "completed", summary: "Reviewed" }
      : { type: "user", message: { content: [{ type: "text", text:
          "<task-notification><task-id>agent-1</task-id><tool-use-id>call-1</tool-use-id>" +
          "<status>completed</status><summary>Reviewed</summary></task-notification>" }] } });
    h.feed({ type: "assistant", message: { stop_reason: "end_turn", content: [] } });
    expect(h.state().status).toBe("idle");
  });

  test("a synchronous Agent result closes structured task activity", () => {
    const h = harness();
    h.adapter.prompt({ text: "Review", images: [] }, h.ctx);
    h.feed({ type: "assistant", message: { content: [{ type: "tool_use", id: "call-1",
      name: "Agent", input: { description: "Inspect parser" } }] } });
    h.feed({ type: "system", subtype: "task_started", task_id: "agent-1", tool_use_id: "call-1" });
    h.feed({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "call-1",
      content: "Parser reviewed" }] } });
    h.feed({ type: "result", is_error: false });
    expect(h.state().status).toBe("idle");
  });

  test("background agents do not swallow a failed parent result", () => {
    const h = harness();
    h.adapter.prompt({ text: "Review", images: [] }, h.ctx);
    launchBackgroundAgent(h, "call-1", "agent-1");
    h.feed({ type: "result", is_error: true, result: "Execution failed" });
    expect(h.events.filter((event) => event.type === "turn-end")).toHaveLength(1);
    expect(h.state().status).toBe("idle");
  });

  test("processes multiple task notifications in one message", () => {
    const h = harness();
    h.adapter.prompt({ text: "Review", images: [] }, h.ctx);
    launchBackgroundAgent(h, "call-1", "agent-1");
    launchBackgroundAgent(h, "call-2", "agent-2");
    h.feed({ type: "result", is_error: false });
    h.feed({ type: "attachment", attachment: { prompt: ["agent-1", "agent-2"].map((id) =>
      `<task-notification><task-id>${id}</task-id><status>completed</status></task-notification>`,
    ).join("\n") } });
    h.feed({ type: "assistant", message: { stop_reason: "end_turn", content: [] } });
    expect(h.state().status).toBe("idle");
    expect(h.state().items.filter((item) => item.kind === "tool" && item.status === "done"))
      .toHaveLength(2);
  });

  test("Stop accepts a successful foreground result while background agents remain alive", () => {
    const h = harness();
    h.adapter.prompt({ text: "Review", images: [] }, h.ctx);
    launchBackgroundAgent(h, "call-1", "agent-1");
    h.feed({ type: "result", is_error: false });
    expect(h.state().status).toBe("working");
    h.adapter.interrupt(h.ctx);
    h.feed({ type: "result", is_error: false });
    expect(h.state().status).toBe("idle");
  });

  test("tracks concurrent shell jobs through XML, failure, TaskStop and late frames", () => {
    const h = harness();
    h.adapter.prompt({ text: "Build and check", images: [] }, h.ctx);
    for (const [id, name] of [["s1", "PowerShell"], ["s2", "Bash"], ["s3", "Bash"], ["stop", "TaskStop"]]) {
      h.feed({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input: {} }] } });
    }
    h.feed({ type: "system", subtype: "task_started", task_type: "local_bash", task_id: "one", tool_use_id: "s1" });
    h.feed({ type: "user", message: { content: [{
      type: "tool_result", tool_use_id: "s2", content: "Command running in background with ID: two. Output is being written to: log",
    }] } });
    h.feed({ type: "user", toolUseResult: { backgroundTaskId: "three" },
      message: { content: [{ type: "tool_result", tool_use_id: "s3", content: "Started" }] } });
    h.feed({ type: "result", is_error: false });
    const statuses = () => h.state().runtimeTasks?.map(t => [t.id, t.status]);
    expect(statuses()).toEqual([["one", "running"], ["two", "running"], ["three", "running"]]);
    expect(h.state().status).toBe("idle");
    h.feed({ type: "user", message: { content: "<task-notification><task-id>two</task-id><status>completed</status></task-notification>" } });
    h.feed({ type: "user", toolUseResult: { task_id: "three" },
      message: { content: [{ type: "tool_result", tool_use_id: "stop", content: "Stopped" }] } });
    expect(statuses()).toEqual([["one", "running"], ["two", "done"], ["three", "stopped"]]);
    h.feed({ type: "system", subtype: "task_notification", task_id: "one", status: "failed" });
    h.feed({ type: "system", subtype: "task_progress", task_id: "one", tool_use_id: "s1" });
    h.feed({ type: "user", tool_use_result: { background_task_id: "one" },
      message: { content: [{ type: "tool_result", tool_use_id: "s1", content: "Started" }] } });
    expect(statuses()).toEqual([["one", "error"], ["two", "done"], ["three", "stopped"]]);
    h.feed({ type: "assistant", message: { content: [{ type: "text", text: "Reviewing" }], stop_reason: "tool_use" } });
    expect(h.state().status).toBe("working");
    h.feed({ type: "assistant", message: { content: [{ type: "text", text: "Reviewed" }], stop_reason: "end_turn" } });
    expect(h.state().status).toBe("idle");
  });

  test.each([true, false])("Claude timeout text after output respects intentional backgrounding (%s)", (explicit) => {
    const h = harness();
    const command = "find / -type d -name package";
    h.feed({ type: "assistant", message: { content: [{
      type: "tool_use", id: "call", name: "Bash", input: { command, run_in_background: explicit },
    }] } });
    h.feed({ type: "user", message: { content: [{
      type: "tool_result", tool_use_id: "call",
      content: "Partial output\nCommand did not complete within its 120s timeout and was moved to the background (ID: job).",
    }] } });
    const shell = {
      pid: 3, parent: 2, name: "bash.exe", command: "bash -c \"{ eval '" + command + "'; }\"",
      started_at: Date.now() - 120_000, owner_started_at: 0, depth: 0, owner_kind: "agent" as const,
      owner_id: "t1", activity: 15,
    };
    const port = { pid: 3, process: shell.name, owner_id: "t1", owner_kind: "agent" as const,
      forward: null, address: "127.0.0.1", port: 8080 };
    const scan = (at: number, listening = false) => {
      h.adapter.observeProcesses!(h.state(), {
        processes: [shell], ports: listening ? [port] : [], scanned_at: at,
      }, h.ctx);
      return h.state().runtimeTasks![0];
    };
    for (let i = 0; i <= 6; i++) expect(scan(i * 10_000, true).stalledPid).toBeUndefined();
    expect(scan(70_000).stalledPid).toBeUndefined();
    expect(scan(150_000).stalledPid).toBeUndefined();
    for (let i = 16; i < 21; i++) scan(i * 10_000);
    expect(scan(210_000).stalledPid).toBe(explicit ? undefined : 3);
    expect(scan(220_000, true).stalledPid).toBeUndefined();
    h.feed({ type: "system", subtype: "task_notification", task_id: "job", status: "completed" });
    expect(scan(230_000)).toMatchObject({ id: "job", status: "done" });
  });

  test.each(["queue-operation", "attachment", "system", "TaskOutput"])(
    "Claude's killed status settles only the matching command via %s", source => {
      const h = harness();
      for (const id of ["search", "build"]) {
        h.feed({ type: "system", subtype: "task_started", task_type: "local_bash", task_id: id });
      }
      const notification = [
        "<task-notification>", "<task-id>search</task-id>", "<tool-use-id>call</tool-use-id>",
        "<output-file>search.output</output-file>", "<status>killed</status>", "</task-notification>",
      ].join("\n");
      if (source === "system") {
        h.feed({ type: "system", subtype: "task_notification", task_id: "search", status: "killed" });
      } else if (source === "TaskOutput") {
        h.feed({ type: "assistant", message: { content: [{
          type: "tool_use", id: "check", name: "TaskOutput", input: { task_id: "search" },
        }] } });
        h.feed({ type: "user", toolUseResult: { task: { task_id: "search", status: "killed" } },
          message: { content: [{ type: "tool_result", tool_use_id: "check", content: "[killed]" }] } });
      } else if (source === "attachment") {
        h.feed({ type: source, attachment: { prompt: notification } });
      } else {
        h.feed({ type: source, content: notification });
      }
      h.feed({ type: "system", subtype: "task_progress", task_type: "local_bash", task_id: "search" });
      expect(h.state().runtimeTasks?.map(t => [t.id, t.status])).toEqual([
        ["search", "stopped"], ["build", "running"],
      ]);
    },
  );

  test("TaskOutput can confirm a command ended before the notification arrives", () => {
    const h = harness();
    h.feed({ type: "system", subtype: "task_started", task_type: "local_bash", task_id: "job" });
    h.feed({ type: "assistant", message: { content: [{ type: "tool_use", id: "check",
      name: "TaskOutput", input: { task_id: "job" } }] } });
    h.feed({ type: "user", toolUseResult: { task: { task_id: "job", status: "completed" } },
      message: { content: [{ type: "tool_result", tool_use_id: "check", content: "Finished" }] } });
    expect(h.state().runtimeTasks).toMatchObject([{ id: "job", status: "done" }]);
  });

  test("a request to run in the background is not proof of a live command", () => {
    const h = harness();
    h.feed({ type: "assistant", message: { content: [{ type: "tool_use", id: "shell",
      name: "Bash", input: { command: "build", run_in_background: true } }] } });
    h.feed({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "shell",
      is_error: true, content: "Permission denied" }] } });
    expect(h.adapter.refreshTasks?.(h.ctx)).toEqual([]);
  });

  test("unrelated background shell tasks do not block an ordinary result", () => {
    const h = harness();
    h.adapter.prompt({ text: "Review", images: [] }, h.ctx);
    h.feed({ type: "assistant", message: { content: [{ type: "tool_use", id: "shell",
      name: "Bash", input: { command: "bun test" } }] } });
    h.feed({ type: "system", subtype: "task_started", task_id: "shell-task", tool_use_id: "shell" });
    h.feed({ type: "result", is_error: false });
    expect(h.state().status).toBe("idle");
  });

  test("attributes complete child messages and tools through parent_tool_use_id", () => {
    const h = harness();
    h.feed({
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "parent-task",
            name: "Agent",
            input: {
              description: "Inspect parser tests",
              prompt: "Find the failing parser fixture",
            },
          },
        ],
      },
    });
    h.feed({
      type: "assistant",
      parent_tool_use_id: "parent-task",
      message: {
        id: "child-message",
        content: [
          { type: "text", text: "I am checking the parser fixtures." },
          {
            type: "tool_use",
            id: "child-read",
            name: "Read",
            input: { file_path: "tests/parser.test.ts" },
          },
        ],
      },
    });
    h.feed({
      type: "user",
      parent_tool_use_id: "parent-task",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "child-read",
            content: "Found the legacy fixture",
            is_error: false,
          },
        ],
      },
    });

    expect(h.state().items).toHaveLength(1);
    expect(h.state().items[0]).toMatchObject({
      kind: "tool",
      callId: "parent-task",
      tool: "task",
      subagent: {
        activity: "Found the legacy fixture",
        items: [
          {
            kind: "assistant",
            text: "I am checking the parser fixtures.",
            streaming: false,
          },
          {
            kind: "tool",
            callId: "child-read",
            tool: "read",
            title: "Read · tests/parser.test.ts",
            status: "done",
            output: "Found the legacy fixture",
          },
        ],
      },
    });
  });

  test("keeps child-created tasks in the subagent workflow", () => {
    const h = harness();
    h.feed({
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "parent-task",
            name: "Agent",
            input: { description: "Inspect parser tests" },
          },
        ],
      },
    });
    h.feed({
      type: "assistant",
      parent_tool_use_id: "parent-task",
      message: {
        content: [
          {
            type: "tool_use",
            id: "child-task-create",
            name: "TaskCreate",
            input: { subject: "Find the failing fixture" },
          },
        ],
      },
    });
    h.feed({
      type: "user",
      parent_tool_use_id: "parent-task",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "child-task-create",
            content: "Task #3 created successfully: Find the failing fixture",
          },
        ],
      },
    });

    expect(h.state().items[0]).toMatchObject({
      kind: "tool",
      callId: "parent-task",
      subagent: {
        items: [
          {
            kind: "plan",
            steps: [
              { text: "Find the failing fixture", status: "pending" },
            ],
          },
          {
            kind: "tool",
            callId: "child-task-create",
            tool: "todo",
            status: "done",
          },
        ],
      },
    });
  });

  test("turns an Edit tool into a file change with counted lines", () => {
    const h = harness();
    h.feed({
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "toolu_2",
            name: "Edit",
            input: {
              file_path: "src/app.ts",
              old_string: "const a = 1;",
              new_string: "const a = 1;\nconst b = 2;",
            },
          },
        ],
      },
    });

    const tool = h.state().items[0];
    expect(tool).toMatchObject({ kind: "tool", tool: "edit" });
    expect(tool.kind === "tool" && tool.changes[0]).toMatchObject({
      path: "src/app.ts",
      insertions: 1,
      deletions: 0,
    });
  });

  test("turns a Write tool into a new-file change", () => {
    const h = harness();
    h.feed({
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "toolu_write",
            name: "Write",
            input: {
              file_path: "src/new.ts",
              content: "one\ntwo",
            },
          },
        ],
      },
    });

    const tool = h.state().items[0];
    expect(tool.kind === "tool" && tool.changes[0]).toMatchObject({
      path: "src/new.ts",
      before: null,
      after: "one\ntwo",
      insertions: 2,
      deletions: 0,
    });
  });

  test("lifts TodoWrite out of the tool list into the plan row", () => {
    const h = harness();
    h.feed({
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "toolu_3",
            name: "TodoWrite",
            input: {
              todos: [
                { content: "Write the adapter", status: "completed" },
                { content: "Wire the UI", status: "in_progress" },
                { content: "Ship it", status: "pending" },
              ],
            },
          },
        ],
      },
    });

    const plan = h.state().items.find((item) => item.kind === "plan");
    expect(plan?.kind === "plan" && plan.planType).toBe("tasks");
    expect(plan?.kind === "plan" && plan.steps).toEqual([
      { text: "Write the adapter", status: "done" },
      { text: "Wire the UI", status: "running" },
      { text: "Ship it", status: "pending" },
    ]);
  });

  test("keeps an asynchronously launched Workflow running and exposes its phases", () => {
    const h = harness({ program: "claudex" });
    h.feed({ type: "stream_event", event: { type: "message_start" } });
    h.feed({
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "workflow-1",
            name: "Workflow",
            input: {
              script: `
export const meta = {
  name: 'repo-review',
  description: 'Review the repository',
  phases: [
    { title: 'Map', detail: 'Map the codebase' },
    { title: 'Verify', detail: 'Verify findings' },
    { title: 'Synthesize', detail: 'Write the report' },
  ],
}

phase('Map')
`,
            },
          },
        ],
      },
    });
    h.feed({
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "workflow-1",
            content:
              "Workflow launched in background. Task ID: task-123\n" +
              "You will be notified when it completes.",
            is_error: false,
          },
        ],
      },
      toolUseResult: {
        status: "async_launched",
        taskId: "task-123",
        taskType: "local_workflow",
        workflowName: "repo-review",
        summary: "Review the repository",
      },
    });
    h.feed({ type: "result", subtype: "success", is_error: false });

    expect(h.state().status).toBe("working");
    expect(h.events.filter((event) => event.type === "turn-end")).toHaveLength(0);
    expect(
      h.state().items.find(
        (item) => item.kind === "tool" && item.callId === "workflow-1",
      ),
    ).toMatchObject({
      title: "Workflow · repo-review",
      status: "running",
    });
    expect(h.state().items.find((item) => item.kind === "plan")).toMatchObject({
      steps: [
        { text: "Map", status: "running" },
        { text: "Verify", status: "pending" },
        { text: "Synthesize", status: "pending" },
      ],
    });
  });

  describe("workflow agents", () => {
    const phases = [
      { type: "workflow_phase", index: 1, title: "Build" },
      { type: "workflow_phase", index: 2, title: "Prove it" },
    ];
    const agent = (index: number, phaseIndex: number, state: string, extra = {}) => ({
      type: "workflow_agent", index, phaseIndex, state, label: `agent ${index}`,
      agentId: `a${index}`, model: "claude-opus-5-5", startedAt: 1, promptPreview: `Do part ${index}`, ...extra,
    });
    const progress = (...agents: unknown[]) => ({
      type: "system", subtype: "task_progress", task_id: "task-123", tool_use_id: "workflow-1",
      description: "Build: agent 1", summary: "Build the app", workflow_progress: [...phases, ...agents],
    });
    const notification = (status: string, extra = {}) => ({
      type: "system", subtype: "task_notification", task_id: "task-123", tool_use_id: "workflow-1",
      status, summary: `Dynamic workflow ${status}`, ...extra,
    });
    const launchResult = {
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "workflow-1",
        content: "Workflow launched in background. Task ID: task-123" }] },
    };
    function start(h: ReturnType<typeof harness>) {
      h.adapter.prompt({ text: "Build it", images: [] }, h.ctx);
      h.feed({ type: "assistant", message: { content: [{
        type: "tool_use", id: "workflow-1", name: "Workflow",
        input: { script: "export const meta = {\n  name: 'build',\n  phases: [{ title: 'Build' }, { title: 'Prove it' }],\n}\n" },
      }] } });
      h.feed({ type: "system", subtype: "task_started", task_id: "task-123", tool_use_id: "workflow-1",
        description: "Build the app", task_type: "local_workflow", workflow_name: "build" });
    }
    const fleet = (h: ReturnType<typeof harness>) => subagentsForTurn(h.state().items);
    const steps = (h: ReturnType<typeof harness>) => {
      const plan = h.state().items.find((item) => item.kind === "plan");
      return plan?.kind === "plan" ? plan.steps.map((step) => step.status) : [];
    };

    test("shows each agent with its live activity and advances the phases", () => {
      const h = harness();
      start(h);
      h.feed(launchResult);
      h.feed(progress(agent(1, 1, "start"), agent(2, 1, "start", { startedAt: undefined })));
      h.feed({ type: "result", subtype: "success", is_error: false });
      expect(fleet(h)).toMatchObject([
        { label: "agent 1", status: "running", activity: "Working", model: "claude-opus-5-5", prompt: "Do part 1" },
        { label: "agent 2", status: "pending", activity: "Waiting to start" },
      ]);
      expect(steps(h)).toEqual(["running", "pending"]);

      const second = progress(
        agent(1, 1, "progress", { lastToolName: "Bash", lastToolSummary: "bun test" }),
        agent(2, 1, "error", { error: "API Error: 400" }),
      );
      h.feed(second);
      expect(fleet(h)).toMatchObject([
        { status: "running", activity: "Bash: bun test" },
        { status: "error", output: "API Error: 400" },
      ]);
      const before = h.events.length;
      h.feed(second);
      h.feed({ ...second, workflow_progress: undefined, workflow_agent_tool_calls: [{ index: 1, toolCalls: 9 }] });
      expect(h.events).toHaveLength(before);

      const built = agent(1, 1, "done", { resultPreview: '{"summary":"Built \\"it\\".\\nAll tests pass","files":["a' });
      h.feed(progress(built, agent(2, 1, "error", { error: "API Error: 400" }), agent(3, 2, "start")));
      expect(steps(h)).toEqual(["done", "running"]);
      expect(fleet(h)[0]).toMatchObject({ status: "done", activity: 'Built "it".', output: 'Built "it".\nAll tests pass' });
      expect(h.state().status).toBe("working");

      h.feed(notification("completed", {
        workflow_progress: [...phases, built, agent(3, 2, "done", { resultPreview: "Proved" })],
      }));
      expect(fleet(h).map((row) => row.status)).toEqual(["done", "error", "done"]);
      expect(fleet(h)[2].output).toBe("Proved");
      expect(steps(h)).toEqual(["done", "done"]);
    });

    test("stops the agents with their workflow and ignores late progress", () => {
      const h = harness();
      start(h);
      h.feed(launchResult);
      h.feed(progress(agent(1, 1, "start")));
      h.feed(notification("killed"));
      h.feed(progress(agent(1, 1, "progress")));
      expect(fleet(h)).toMatchObject([{ status: "error", activity: "Delegated work stopped" }]);
    });

    test("a workflow that ends before its launch result stays ended", () => {
      const h = harness();
      start(h);
      h.feed(progress(agent(1, 1, "start")));
      h.feed(notification("completed"));
      h.feed(launchResult);
      h.feed({ type: "result", subtype: "success", is_error: false });
      expect(fleet(h)).toMatchObject([{ status: "done" }]);
      expect(h.state().status).toBe("idle");
    });

    test("brings the agents back when only the parent turn failed", () => {
      const h = harness();
      start(h);
      h.feed(launchResult);
      h.feed(progress(agent(1, 1, "start")));
      h.feed({ type: "result", subtype: "error", is_error: true, result: "API Error: 529" });
      expect(fleet(h)[0].status).toBe("error");
      h.feed(progress(agent(1, 1, "progress", { lastToolName: "Read" })));
      expect(fleet(h)).toMatchObject([{ status: "running", activity: "Using Read" }]);
      expect(h.state().runtimeTasks).toMatchObject([{ kind: "workflow", status: "running" }]);
    });

    test("keeps running agents after reattaching to the same process", () => {
      const before = harness();
      start(before);
      before.feed(launchResult);
      before.feed(progress(agent(1, 1, "start")));
      const items = before.state().items;

      const attached = harness();
      expect(attached.adapter.restore?.(before.adapter.checkpoint?.())).toBe(true);
      attached.adapter.reattached?.(attached.ctx, items);
      expect(attached.events.filter((event) => event.type === "tool")).toEqual([]);
      attached.adapter.dispose?.();

      const relaunched = harness();
      relaunched.adapter.reattached?.(relaunched.ctx, items);
      expect(relaunched.events).toContainEqual(expect.objectContaining({
        type: "tool", callId: "workflow-1:agent-1", status: "error",
      }));
      relaunched.adapter.dispose?.();
    });
  });

  test("settles a background Workflow after its automatic final response", () => {
    const h = harness();
    h.feed({ type: "stream_event", event: { type: "message_start" } });
    h.feed({
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "workflow-1",
            name: "Workflow",
            input: {
              script: `
export const meta = {
  name: "repo-review",
  phases: [{ title: "Map" }, { title: "Report" }],
}
`,
            },
          },
        ],
      },
    });
    h.feed({
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "workflow-1",
            content: "Workflow launched in background. Task ID: task-123",
          },
        ],
      },
      tool_use_result: {
        status: "async_launched",
        task_id: "task-123",
        task_type: "local_workflow",
      },
    });
    h.feed({ type: "result", subtype: "success", is_error: false });
    h.feed({
      type: "queue-operation",
      operation: "enqueue",
      content:
        "<task-notification>\n" +
        "<task-id>task-123</task-id>\n" +
        "<status>completed</status>\n" +
        '<summary>Dynamic workflow "Review the repository" completed</summary>\n' +
        "</task-notification>",
    });

    expect(
      h.state().items.find(
        (item) => item.kind === "tool" && item.callId === "workflow-1",
      ),
    ).toMatchObject({
      status: "done",
      output: 'Dynamic workflow "Review the repository" completed',
    });
    expect(h.state().items.find((item) => item.kind === "plan")).toMatchObject({
      planType: "workflow",
      steps: [
        { text: "Map", status: "done" },
        { text: "Report", status: "done" },
      ],
    });
    expect(h.state().status).toBe("working");
    expect(h.events.filter((event) => event.type === "turn-end")).toHaveLength(0);

    // Background task notifications automatically prompt Claude to summarize
    // the result. In persistent stream-json mode that continuation ends with
    // an assistant end_turn message, not another top-level result frame.
    h.feed({
      type: "assistant",
      message: {
        id: "workflow-summary",
        stop_reason: "end_turn",
        content: [
          {
            type: "text",
            text: "The research workflow finished successfully.",
          },
        ],
      },
    });

    expect(h.state().status).toBe("idle");
    expect(h.events.filter((event) => event.type === "turn-end")).toHaveLength(1);
  });

  test("shows TaskCreate and TaskUpdate as one live Claudex workflow", () => {
    const h = harness({ program: "claudex" });
    h.feed({
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "create-1",
            name: "TaskCreate",
            input: {
              subject: "Find matrix loading animation code",
              description: "Locate the animation implementation",
              activeForm: "Finding matrix animation code",
            },
          },
        ],
      },
    });

    let plan = h.state().items.find((item) => item.kind === "plan");
    expect(plan?.kind === "plan" && plan.steps).toEqual([
      { text: "Find matrix loading animation code", status: "pending" },
    ]);

    h.feed({
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "create-1",
            content:
              "Task #1 created successfully: Find matrix loading animation code",
          },
        ],
      },
    });
    h.feed({
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "update-1",
            name: "TaskUpdate",
            input: { taskId: "1", status: "in_progress" },
          },
        ],
      },
    });

    plan = h.state().items.find((item) => item.kind === "plan");
    expect(plan?.kind === "plan" && plan.steps).toEqual([
      { text: "Find matrix loading animation code", status: "running" },
    ]);
    expect(
      h.state().items.find(
        (item) => item.kind === "tool" && item.callId === "create-1",
      ),
    ).toMatchObject({
      tool: "todo",
      title: "Create task: Find matrix loading animation code",
      status: "done",
    });
  });

  test("rebuilds the workflow from a TaskList result", () => {
    const h = harness();
    h.feed({
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", id: "list-1", name: "TaskList", input: {} },
        ],
      },
    });
    h.feed({
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "list-1",
            content:
              "#2 [completed] Build Uvicorn job API\n" +
              "#5 [in_progress] Add tests and verify\n" +
              "#11 [pending] Verify correctness findings",
          },
        ],
      },
    });

    const plan = h.state().items.find((item) => item.kind === "plan");
    expect(plan?.kind === "plan" && plan.steps).toEqual([
      { text: "Build Uvicorn job API", status: "done" },
      { text: "Add tests and verify", status: "running" },
      { text: "Verify correctness findings", status: "pending" },
    ]);
  });

  test("restores a task when TaskUpdate fails", () => {
    const h = harness();
    h.feed({
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "create-1",
            name: "TaskCreate",
            input: { subject: "Inspect parser" },
          },
        ],
      },
    });
    h.feed({
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "create-1",
            content: "Task #7 created successfully: Inspect parser",
          },
        ],
      },
    });
    h.feed({
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "delete-7",
            name: "TaskUpdate",
            input: { taskId: "7", status: "deleted" },
          },
        ],
      },
    });
    h.feed({
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "delete-7",
            content: "Task could not be deleted",
            is_error: true,
          },
        ],
      },
    });

    const plan = h.state().items.find((item) => item.kind === "plan");
    expect(plan?.kind === "plan" && plan.steps).toEqual([
      { text: "Inspect parser", status: "pending" },
    ]);
  });

  test("closes a tool call when its result comes back", () => {
    const h = harness();
    h.feed({
      type: "assistant",
      message: {
        content: [{ type: "tool_use", id: "toolu_4", name: "Bash", input: { command: "ls" } }],
      },
    });
    h.feed({
      type: "user",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "toolu_4", content: "a.txt\nb.txt", is_error: false },
        ],
      },
    });

    expect(h.state().items[0]).toMatchObject({ status: "done", output: "a.txt\nb.txt" });
  });

  test("marks a failed tool result as an error", () => {
    const h = harness();
    h.feed({
      type: "assistant",
      message: {
        content: [{ type: "tool_use", id: "toolu_5", name: "Bash", input: { command: "nope" } }],
      },
    });
    h.feed({
      type: "user",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "toolu_5", content: "not found", is_error: true },
        ],
      },
    });

    expect(h.state().items[0]).toMatchObject({ status: "error" });
  });

  test("raises a permission prompt and answers it on the control channel", () => {
    const h = harness();
    h.feed({
      type: "control_request",
      request_id: "req_9",
      request: {
        subtype: "can_use_tool",
        tool_name: "Bash",
        input: { command: "rm -rf build" },
      },
    });

    const waiting = h.state();
    expect(waiting.status).toBe("waiting");
    expect(waiting.permission).toMatchObject({ command: "rm -rf build" });

    h.adapter.respond(waiting.permission!.id, "deny", h.ctx);
    expect(h.sent.at(-1)).toMatchObject({
      type: "control_response",
      response: { request_id: "req_9", response: { behavior: "deny" } },
    });
    expect(h.state().permission).toBeNull();
  });

  test("automatic approval sends Claude an allow response", () => {
    const h = harness();
    h.feed({
      type: "control_request",
      request_id: "req_auto",
      request: {
        subtype: "can_use_tool",
        tool_name: "Bash",
        input: { command: "bun run build" },
      },
    });

    const permission = h.state().permission;
    expect(
      handleUnattendedPermission(permission, {
        respond: (permissionId, optionId) =>
          h.adapter.respond(permissionId, optionId, h.ctx),
        answer: (permissionId, answers) =>
          h.adapter.answer?.(permissionId, answers, h.ctx),
      }),
    ).toBe(true);
    expect(h.sent.at(-1)).toMatchObject({
      type: "control_response",
      response: {
        request_id: "req_auto",
        response: { behavior: "allow" },
      },
    });
    expect(h.state().permission).toBeNull();
  });

  test("turns AskUserQuestion into an answerable question rather than an approval", () => {
    const h = harness();
    h.feed({
      type: "control_request",
      request_id: "req_q",
      request: {
        subtype: "can_use_tool",
        tool_name: "AskUserQuestion",
        input: {
          questions: [
            {
              question: "Which date library should we use?",
              header: "Library",
              multiSelect: false,
              options: [
                { label: "date-fns", description: "Small and tree-shakeable" },
                { label: "Luxon", description: "Rich timezone support", preview: "DateTime.now()" },
              ],
            },
          ],
        },
      },
    });

    const waiting = h.state();
    expect(waiting.status).toBe("waiting");
    expect(waiting.permission).toMatchObject({
      kind: "question",
      title: "Which date library should we use?",
    });
    expect(waiting.permission?.questions?.[0]).toMatchObject({
      header: "Library",
      multiSelect: false,
    });
    expect(waiting.permission?.questions?.[0].options).toEqual([
      { id: "o0", label: "date-fns", description: "Small and tree-shakeable", preview: null },
      {
        id: "o1",
        label: "Luxon",
        description: "Rich timezone support",
        preview: "DateTime.now()",
      },
    ]);

    const unattendedAnswers = autoQuestionAnswers(waiting.permission);
    expect(unattendedAnswers).toEqual([
      { questionId: "q0", labels: ["date-fns"], custom: null },
    ]);
    h.adapter.answer?.(waiting.permission!.id, unattendedAnswers!, h.ctx);
    expect(h.sent.at(-1)).toMatchObject({
      type: "control_response",
      response: {
        request_id: "req_q",
        response: {
          behavior: "allow",
          updatedInput: { answers: { "Which date library should we use?": "date-fns" } },
        },
      },
    });
    expect(h.state().permission).toBeNull();
  });

  test("joins multi-select answers and carries typed text alongside a choice", () => {
    const h = harness();
    h.feed({
      type: "control_request",
      request_id: "req_multi",
      request: {
        subtype: "can_use_tool",
        tool_name: "AskUserQuestion",
        input: {
          questions: [
            {
              question: "Which features should ship?",
              header: "Scope",
              multiSelect: true,
              options: [
                { label: "Search", description: "" },
                { label: "Export", description: "" },
              ],
            },
            {
              question: "Which database?",
              header: "Storage",
              multiSelect: false,
              options: [
                { label: "Postgres", description: "" },
                { label: "SQLite", description: "" },
              ],
            },
          ],
        },
      },
    });

    const waiting = h.state();
    expect(waiting.permission?.title).toBe("2 questions for you");

    h.adapter.answer?.(
      waiting.permission!.id,
      [
        { questionId: "q0", labels: ["Search", "Export"], custom: "Search matters most" },
        // Nothing picked: the typed text is the answer itself.
        { questionId: "q1", labels: [], custom: "Neither, use the existing store" },
      ],
      h.ctx,
    );

    expect(h.sent.at(-1)).toMatchObject({
      response: {
        response: {
          updatedInput: {
            answers: {
              "Which features should ship?": "Search, Export",
              "Which database?": "Neither, use the existing store",
            },
            annotations: {
              "Which features should ship?": { notes: "Search matters most" },
            },
          },
        },
      },
    });
  });

  test("tells Claude a skipped question was skipped, not that the tool was refused", () => {
    const h = harness();
    h.feed({
      type: "control_request",
      request_id: "req_skip",
      request: {
        subtype: "can_use_tool",
        tool_name: "AskUserQuestion",
        input: {
          questions: [
            {
              question: "Ship it?",
              header: "Ship",
              multiSelect: false,
              options: [
                { label: "Yes", description: "" },
                { label: "No", description: "" },
              ],
            },
          ],
        },
      },
    });

    h.adapter.respond(h.state().permission!.id, "deny", h.ctx);
    const sent = h.sent.at(-1) as {
      response: { response: { behavior: string; message: string } };
    };
    expect(sent.response.response.behavior).toBe("deny");
    expect(sent.response.response.message).toContain("skipped the question");
  });

  test("falls back to an approval when AskUserQuestion carries no usable questions", () => {
    const h = harness();
    h.feed({
      type: "control_request",
      request_id: "req_empty",
      request: {
        subtype: "can_use_tool",
        tool_name: "AskUserQuestion",
        input: { questions: [] },
      },
    });
    expect(h.state().permission).toMatchObject({ kind: "approval" });
  });

  test("names the AskUserQuestion tool call after the question it asks", () => {
    const h = harness();
    h.feed({
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "call_q",
            name: "AskUserQuestion",
            input: { questions: [{ question: "Which approach?", options: [] }] },
          },
        ],
      },
    });
    expect(h.state().items[0]).toMatchObject({ title: "Which approach?" });
  });

  test("answers a control request it does not implement instead of stalling", () => {
    const h = harness();
    h.feed({ type: "control_request", request_id: "req_x", request: { subtype: "mcp_message" } });
    expect(h.sent.at(-1)).toMatchObject({
      type: "control_response",
      response: { subtype: "error", request_id: "req_x" },
    });
  });

  test("ends the turn with usage and cost from the result frame", () => {
    const h = harness();
    h.feed({
      type: "result",
      subtype: "success",
      is_error: false,
      total_cost_usd: 0.019,
      usage: { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 86 },
    });

    const state = h.state();
    expect(state.usage).toMatchObject({ inputTokens: 100, outputTokens: 86, costUsd: 0.019 });
    expect(state.status).toBe("idle");
  });

  test("reports a failed turn as an error notice", () => {
    const h = harness();
    h.feed({ type: "result", subtype: "error_during_execution", is_error: true, result: "boom" });
    const notice = h.state().items.find((item) => item.kind === "notice");
    expect(notice).toMatchObject({ tone: "error", text: "boom" });
  });

  test("shows a repeated API failure once per submitted turn", () => {
    const h = harness();
    const text = "You've hit your session limit · resets 11:20pm (America/Fortaleza)";
    const assistantError = {
      type: "assistant",
      error: "rate_limit",
      is_api_error_message: true,
      message: {
        model: "<synthetic>",
        role: "assistant",
        content: [{ type: "text", text }],
      },
    };

    h.adapter.prompt({ text: "analyze this folder", images: [] }, h.ctx);
    h.feed(assistantError);
    h.feed(assistantError);
    h.feed({ type: "result", subtype: "success", is_error: true, result: text });

    let notices = h.state().items.filter((item) => item.kind === "notice");
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ tone: "error", text });

    h.adapter.prompt({ text: "try again", images: [] }, h.ctx);
    h.feed(assistantError);
    notices = h.state().items.filter((item) => item.kind === "notice");
    expect(notices).toHaveLength(2);
  });

  test("sends a prompt as a stream-json user message", () => {
    const h = harness();
    h.adapter.prompt({ text: "fix the bug", images: [] }, h.ctx);
    expect(h.sent[0]).toMatchObject({
      type: "user",
      message: { role: "user", content: [{ type: "text", text: "fix the bug" }] },
    });
    expect(h.state().items[0]).toMatchObject({ kind: "user", text: "fix the bug" });
  });

  test("sends the original image instead of its thumbnail to Claude", () => {
    const h = harness();
    h.adapter.prompt({ text: "Describe this", images: [image] }, h.ctx);
    expect(h.sent[0]).toMatchObject({
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" },
          },
          { type: "text", text: "Describe this" },
        ],
      },
    });
    expect(h.state().items[0]).toMatchObject({ kind: "user", images: [image] });
  });

  test("steers the active turn through the open stream-json input", async () => {
    const h = harness();
    const accepted = await h.adapter.steer?.(
      { text: "Focus on the failing test instead", images: [image] },
      h.ctx,
    );

    expect(accepted).toBe(true);
    expect(h.sent[0]).toMatchObject({
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "image",
            source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" },
          },
          { type: "text", text: "Focus on the failing test instead" },
        ],
      },
    });
    expect(h.state().items[0]).toMatchObject({
      kind: "user",
      text: "Focus on the failing test instead",
      images: [image],
    });
  });

  test("applies a selected local skill while preserving the composer text in the UI", () => {
    const h = harness();
    h.adapter.prompt(
      {
        text: "$unslop rewrite this",
        images: [],
        parts: [
          { type: "text", text: "$unslop rewrite this" },
          { type: "skill", id: "local:unslop", name: "unslop", path: "H:/skills/unslop/SKILL.md" },
        ],
      },
      h.ctx,
    );
    expect(h.state().items.at(-1)).toMatchObject({ kind: "user", text: "$unslop rewrite this" });
    const providerText = (h.sent[0] as {
      message: { content: Array<{ type: string; text: string }> };
    }).message.content[0]?.text;
    expect(providerText).toContain('Read "H:/skills/unslop/SKILL.md" completely');
    expect(providerText).toContain("rewrite this");
  });

  test("interrupts over the control channel", () => {
    const h = harness();
    h.adapter.interrupt(h.ctx);
    expect(h.sent[0]).toMatchObject({ request: { subtype: "interrupt" } });
  });

  test("ignores log lines the CLI interleaves with the protocol", () => {
    const h = harness();
    h.adapter.receive("Loading plugins…", h.ctx);
    h.adapter.receive("{ not json", h.ctx);
    expect(h.events).toHaveLength(0);
  });

  test("passes the requested model and continue flag through as arguments", () => {
    const adapter = createClaudeAdapter();
    expect(adapter.args({ ...launch, model: "opus", resume: true })).toEqual([
      "--model",
      "opus",
      "--continue",
    ]);
    expect(adapter.args(launch)).toEqual([]);
  });

  test("resumes a named session with --resume, not --continue", () => {
    const adapter = createClaudeAdapter();
    expect(adapter.args({ ...launch, resumeId: "abc123" })).toEqual(["--resume", "abc123"]);
    // A picked session wins over "the most recent one".
    expect(adapter.args({ ...launch, resume: true, resumeId: "abc123" })).toEqual([
      "--resume",
      "abc123",
    ]);
  });

  test("has no in-protocol resume, so the session store relaunches the CLI", () => {
    expect(createClaudeAdapter().resume).toBeUndefined();
  });

  test("passes a requested effort through as an argument", () => {
    const adapter = createClaudeAdapter();
    expect(adapter.args({ ...launch, effort: "high" })).toEqual(["--effort", "high"]);
  });

  test.each(["/btw", "/side"] as const)("runs %s through Claude's side-question control channel", (command) => {
    const h = harness();
    expect(h.adapter.commandAvailableDuringTurn?.(`${command} which file was that?`)).toBe(true);
    expect(h.adapter.command?.(`${command} which file was that?`, h.ctx)).toBe("handled");

    const sent = h.sent.at(-1) as {
      request_id: string;
      request: { subtype: string; question: string };
    };
    expect(sent).toMatchObject({
      type: "control_request",
      request: { subtype: "side_question", question: "which file was that?" },
    });
    expect(h.state().sideQuestion).toMatchObject({
      command,
      question: "which file was that?",
      status: "asking",
    });
    expect(h.state().items).toEqual([]);

    h.feed({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: sent.request_id,
        response: { response: "It was src/config.ts.", synthetic: false },
      },
    });

    expect(h.state().sideQuestion).toMatchObject({
      answer: "It was src/config.ts.",
      status: "answered",
    });
    expect(h.state().items).toEqual([]);
  });

  test("keeps follow-ups in the same side conversation until it is closed", () => {
    const h = harness();
    const answer = (text: string) => {
      const sent = h.sent.at(-1) as { request_id: string };
      h.feed({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: sent.request_id,
          response: { response: text, synthetic: false },
        },
      });
    };

    expect(h.adapter.command?.("/side which file was that?", h.ctx)).toBe("handled");
    answer("It was src/config.ts.");
    expect(h.adapter.command?.("/side what does it export?", h.ctx)).toBe("handled");
    const followup = h.sent.at(-1) as { request: { question: string } };
    expect(followup.request.question).toContain("User: which file was that?");
    expect(followup.request.question).toContain("Assistant: It was src/config.ts.");
    expect(followup.request.question).toContain("Follow-up question:\nwhat does it export?");
    answer("A default config object.");

    const conversation = h.state().sideConversation;
    expect(conversation?.turns.map((turn) => turn.answer)).toEqual([
      "It was src/config.ts.",
      "A default config object.",
    ]);
    expect(h.state().items).toEqual([]);

    h.adapter.closeSide?.(h.ctx);
    expect(h.adapter.command?.("/side fresh topic", h.ctx)).toBe("handled");
    expect((h.sent.at(-1) as { request: { question: string } }).request.question).toBe("fresh topic");
    expect(h.state().sideConversation?.id).not.toBe(conversation?.id);
    expect(h.state().sideConversation?.turns).toHaveLength(1);
  });

  test("opens an empty side conversation for a bare /side", () => {
    const h = harness();
    expect(h.adapter.command?.("/side", h.ctx)).toBe("handled");
    expect(h.sent).toEqual([]);
    expect(h.state().sideConversation).toMatchObject({ command: "/side", turns: [] });
  });

  test.each(["/btw", "/side"] as const)("does not mix main-turn thinking into a %s side answer", (command) => {
    const h = harness();
    expect(h.adapter.command?.(`${command} which file was that?`, h.ctx)).toBe("handled");
    const sent = h.sent.at(-1) as { request_id: string };

    for (const frame of streamBlock(0, { type: "thinking" }, [
      { type: "thinking_delta", thinking: "I should keep this out of the side card." },
    ])) {
      h.feed(frame);
    }
    for (const frame of streamBlock(1, { type: "text" }, [
      { type: "text_delta", text: "Working on the main task." },
    ])) {
      h.feed(frame);
    }

    expect(h.state().sideQuestion).toMatchObject({
      status: "asking",
      answer: "",
    });
    expect(h.state().items.find((item) => item.kind === "thinking")).toMatchObject({
      text: "I should keep this out of the side card.",
    });

    h.feed({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: sent.request_id,
        response: { response: "It was src/config.ts.", synthetic: false },
      },
    });

    expect(h.state().sideQuestion).toMatchObject({
      answer: "It was src/config.ts.",
      status: "answered",
    });
    expect(h.state().sideQuestion?.answer).not.toContain("keep this out of the side card");
    expect(h.state().sideQuestion?.answer).not.toContain("Working on the main task.");
  });

  test("routes /model through the set_model control request", () => {
    const h = harness();
    expect(h.adapter.command?.("/model opus", h.ctx)).toBe("handled");
    expect(h.sent[0]).toMatchObject({
      type: "control_request",
      request: { subtype: "set_model", model: "opus" },
    });
    // The user's command still echoes into the transcript.
    expect(h.state().items[0]).toMatchObject({ kind: "user", text: "/model opus" });

    const requestId = (h.sent[0] as { request_id: string }).request_id;
    h.feed({ type: "control_response", response: { subtype: "success", request_id: requestId } });
    const state = h.state();
    expect(state.model).toBe("opus");
    expect(state.items.find((item) => item.kind === "notice")).toMatchObject({
      tone: "info",
      text: "Model set to opus.",
    });
  });

  test("waits for a staged model control response", async () => {
    const h = harness();
    let settled = false;
    const changing = Promise.resolve(h.adapter.configure?.("model", "opus", h.ctx)).then(
      (accepted) => {
        settled = true;
        return accepted;
      },
    );

    await Promise.resolve();
    expect(settled).toBe(false);
    expect(h.sent[0]).toMatchObject({
      type: "control_request",
      request: { subtype: "set_model", model: "opus" },
    });

    const requestId = (h.sent[0] as { request_id: string }).request_id;
    h.feed({ type: "control_response", response: { subtype: "success", request_id: requestId } });
    expect(await changing).toBe(true);
    expect(h.state().model).toBe("opus");
  });

  test("changes permission mode through Claude's control protocol", () => {
    const h = harness();
    expect(h.adapter.configureAccess?.("full-access", h.ctx)).toBe(true);
    expect(h.sent[0]).toMatchObject({
      type: "control_request",
      request: { subtype: "set_permission_mode", mode: "bypassPermissions" },
    });

    const requestId = (h.sent[0] as { request_id: string }).request_id;
    h.feed({
      type: "control_response",
      response: { subtype: "success", request_id: requestId },
    });
    expect(h.state().accessMode).toBe("full-access");
    expect(h.state().items.find((item) => item.kind === "notice")).toMatchObject({
      tone: "info",
      text: "Access set to Full access.",
    });
  });

  test("applies remembered access when the session starts", () => {
    const h = harness({ accessMode: "read-only" });
    h.adapter.start(h.ctx);

    expect(h.sent[0]).toMatchObject({
      type: "control_request",
      request: { subtype: "set_permission_mode", mode: "plan" },
    });
    const requestId = (h.sent[0] as { request_id: string }).request_id;
    h.feed({
      type: "control_response",
      response: { subtype: "success", request_id: requestId },
    });
    expect(h.state().accessMode).toBe("read-only");
    expect(h.state().items.some((item) => item.kind === "notice")).toBe(false);
  });

  test("maps the other shared access levels onto Claude modes", () => {
    const h = harness();
    h.adapter.configureAccess?.("read-only", h.ctx);
    h.adapter.configureAccess?.("workspace", h.ctx);
    h.adapter.configureAccess?.("default", h.ctx);

    expect(h.sent).toMatchObject([
      { request: { subtype: "set_permission_mode", mode: "plan" } },
      { request: { subtype: "set_permission_mode", mode: "acceptEdits" } },
      { request: { subtype: "set_permission_mode", mode: "default" } },
    ]);
  });

  test("surfaces a refused model change instead of updating the header", () => {
    const h = harness();
    h.adapter.command?.("/model not-a-model", h.ctx);
    const requestId = (h.sent[0] as { request_id: string }).request_id;
    h.feed({
      type: "control_response",
      response: { subtype: "error", request_id: requestId, error: "invalid_set_model_request" },
    });
    const state = h.state();
    expect(state.model).toBeNull();
    expect(state.items.find((item) => item.kind === "notice")).toMatchObject({
      tone: "error",
      text: "invalid_set_model_request",
    });
  });

  test("lets a valid /effort through to the CLI and moves the header now", () => {
    const h = harness();
    expect(h.adapter.command?.("/effort high", h.ctx)).toBe("prompt");
    expect(h.state().effort).toBe("high");
    // The session then sends it as a normal user message, which the CLI
    // intercepts and confirms with a synthetic message of its own.
    h.adapter.prompt({ text: "/effort high", images: [] }, h.ctx);
    expect(h.sent[0]).toMatchObject({
      type: "user",
      message: { role: "user", content: [{ type: "text", text: "/effort high" }] },
    });
  });

  test("mirrors a supported /goal response into the shared header state", () => {
    const h = harness();
    expect(
      h.adapter.command?.(
        "/goal research only, no code changes",
        h.ctx,
      ),
    ).toBe("prompt");
    expect(h.state().goal).toEqual({
      objective: "research only, no code changes",
      status: "active",
    });

    h.adapter.prompt(
      { text: "/goal research only, no code changes", images: [] },
      h.ctx,
    );
    h.feed({
      type: "assistant",
      message: {
        model: "<synthetic>",
        role: "assistant",
        content: [
          {
            type: "text",
            text: "Goal set: research only, no code changes, with five findings",
          },
        ],
      },
    });

    expect(h.state().goal).toEqual({
      objective: "research only, no code changes, with five findings",
      status: "active",
    });
  });

  test("rolls back the provisional goal when the CLI rejects /goal", () => {
    const h = harness();
    h.adapter.command?.("/goal inspect the repository", h.ctx);
    expect(h.state().goal?.status).toBe("active");

    h.feed({
      type: "assistant",
      message: {
        model: "<synthetic>",
        role: "assistant",
        content: [{ type: "text", text: "Unknown command: /goal" }],
      },
    });

    expect(h.state().goal).toBeNull();
  });

  test("mirrors Claudex goal tools into the shared header state", () => {
    const h = harness({ program: "claudex" });
    h.feed({
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "goal-create-1",
            name: "mcp__functions__create_goal",
            input: { objective: "Ship the session parser safely" },
          },
        ],
      },
    });

    expect(h.state().goal).toEqual({
      objective: "Ship the session parser safely",
      status: "active",
    });

    h.feed({
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "goal-create-1",
            content:
              '{"goal":{"objective":"Ship the session parser safely","status":"active"}}',
          },
        ],
      },
    });
    h.feed({
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "goal-update-1",
            name: "update_goal",
            input: { status: "blocked" },
          },
        ],
      },
    });

    expect(h.state().goal).toEqual({
      objective: "Ship the session parser safely",
      status: "blocked",
    });
  });

  test("restores the previous goal when a Claudex goal tool fails", () => {
    const h = harness({ program: "claudex" });
    h.feed({
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "goal-create-failed",
            name: "create_goal",
            input: { objective: "A goal that will be rejected" },
          },
        ],
      },
    });
    expect(h.state().goal?.objective).toBe("A goal that will be rejected");

    h.feed({
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "goal-create-failed",
            content: "Goal creation failed",
            is_error: true,
          },
        ],
      },
    });

    expect(h.state().goal).toBeNull();
  });

  test("rejects an invalid effort locally instead of wasting a turn", () => {
    const h = harness();
    expect(h.adapter.command?.("/effort ludicrous", h.ctx)).toBe("handled");
    expect(h.sent).toHaveLength(0);
    expect(h.state().items.find((item) => item.kind === "notice")).toMatchObject({
      tone: "error",
      text: 'Unknown effort "ludicrous". Pick low, medium, high, xhigh, max, auto, or ultracode.',
    });
  });

  test("renders the synthetic message that answers a slash command", () => {
    const h = harness();
    h.feed({
      type: "assistant",
      message: {
        model: "<synthetic>",
        role: "assistant",
        content: [{ type: "text", text: "Set effort level to high (this session only)" }],
      },
    });
    expect(h.state().items[0]).toMatchObject({
      kind: "notice",
      tone: "info",
      text: "Effort set to high.",
    });
  });

  test("isolates child stream_event frames from root tools and parses camelCase agentId", () => {
    const h = harness();
    h.adapter.prompt({ text: "Run background research", images: [] }, h.ctx);
    h.feed({
      type: "assistant",
      message: {
        content: [{
          type: "tool_use",
          id: "agent-bg-camel",
          name: "Agent",
          input: { description: "Audit code", prompt: "Inspect modules", run_in_background: true },
        }],
      },
    });
    h.feed({
      type: "user",
      message: {
        content: [{
          type: "tool_result",
          tool_use_id: "agent-bg-camel",
          content: "Async agent launched successfully.\nagentId: a-camel-77.",
        }],
      },
    });
    // Child stream events must never leak onto the root timeline as orphaned tools.
    h.feed({
      type: "stream_event",
      parent_tool_use_id: "agent-bg-camel",
      event: {
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "child-stream-only", name: "Read" },
      },
    });
    expect(h.state().items.filter((item) => item.kind === "tool")).toHaveLength(1);
    expect(h.state().items.find((item) => item.kind === "tool")).toMatchObject({
      callId: "agent-bg-camel",
      status: "running",
      subagent: { taskId: "a-camel-77", activity: "Using Read" },
    });

    h.feed({
      type: "queue-operation",
      content: "<task-notification><task-id>a-camel-77</task-id><status>completed</status><summary>Audit done</summary><result>All checks clean.</result></task-notification>",
    });
    expect(h.state().items.find((item) => item.kind === "tool")).toMatchObject({
      callId: "agent-bg-camel",
      status: "done",
      output: "All checks clean.",
      subagent: { activity: "Audit done" },
    });
  });

  test("settles stopped agents via TaskStop, reopens via SendMessage, and cleans up on interrupt", () => {
    const h = harness();
    h.adapter.prompt({ text: "Delegate work", images: [] }, h.ctx);
    launchBackgroundAgent(h, "bg-1", "agent-stop-1");
    h.feed({
      type: "assistant",
      message: {
        content: [{
          type: "tool_use",
          id: "stop-call",
          name: "TaskStop",
          input: { task_id: "agent-stop-1" },
        }],
      },
    });
    h.feed({
      type: "user",
      message: {
        content: [{
          type: "tool_result",
          tool_use_id: "stop-call",
          content: "Stopped",
        }],
      },
      toolUseResult: { task_id: "agent-stop-1", task_type: "local_agent", message: "Stopped" },
    });
    expect(h.state().items.find((item) => item.kind === "tool" && item.callId === "bg-1"))
      .toMatchObject({ status: "error", subagent: { activity: "Delegated work stopped" } });

    h.feed({
      type: "assistant",
      message: {
        content: [{
          type: "tool_use",
          id: "msg-call",
          name: "SendMessage",
          input: { to: "agent-stop-1", message: "Continue" },
        }],
      },
    });
    h.feed({
      type: "user",
      message: {
        content: [{
          type: "tool_result",
          tool_use_id: "msg-call",
          content: "Sent",
        }],
      },
      toolUseResult: { revivedAgentId: "agent-stop-1", success: true },
    });
    expect(h.state().items.find((item) => item.kind === "tool" && item.callId === "bg-1"))
      .toMatchObject({ status: "running" });

    h.adapter.interrupt(h.ctx);
    expect(h.state().items.find((item) => item.kind === "tool" && item.callId === "bg-1"))
      .toMatchObject({ status: "error", subagent: { activity: "Delegated work stopped" } });
  });
});
