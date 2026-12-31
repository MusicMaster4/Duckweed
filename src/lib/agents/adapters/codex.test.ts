import { describe, expect, jest, test } from "bun:test";

import { agentModes } from "../../agentModelMenu";
import { mobileSlashCommands } from "../../mobileWorkspace";
import type { AdapterContext } from "../adapter";
import { applyEvent, type AgentEvent } from "../events";
import { subagentInteractions } from "../subagentInteractions";
import { subagentForCallId, subagentRosters, subagentsForTurn } from "../subagents";
import type { AgentLaunch } from "../launch";
import { emptyUsage, type AgentSessionState } from "../types";
import { createCodexAdapter } from "./codex";

const launch: AgentLaunch = {
  agent: "codex",
  program: "codex",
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

function harness(
  overrides: Partial<AgentLaunch> = {},
  adapterOptions: Parameters<typeof createCodexAdapter>[0] = { completionQuietMs: 0 },
) {
  const events: AgentEvent[] = [];
  const sent: Record<string, unknown>[] = [];
  const adapter = createCodexAdapter({ childStreamPublishMs: 0, authPollIntervalMs: 0, childSettleGraceMs: 0, ...adapterOptions });
  const ctx: AdapterContext = {
    cwd: "H:/project",
    launch: { ...launch, ...overrides },
    send: (message) => sent.push(message as Record<string, unknown>),
    emit: (event) => events.push(event),
  };
  const feed = (frame: unknown) => adapter.receive(JSON.stringify(frame), ctx);
  const notify = (method: string, params: unknown) => feed({ jsonrpc: "2.0", method, params });
  const state = () =>
    events.reduce<AgentSessionState>(applyEvent, {
      termId: "t1",
      agent: "codex",
      program: "codex",
      label: "Codex",
      mark: "CX",
      accent: "#8f9aa6",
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

  /** `initialize` → `initialized` → `thread/start` (+ a fire-and-forget `model/list`). */
  const handshake = async (threadResult: Record<string, unknown> = {}, accountResult: Record<string, unknown> = { account: { type: "chatgpt", email: null }, requiresOpenaiAuth: true }) => {
    adapter.start(ctx);
    await Promise.resolve();
    feed({ jsonrpc: "2.0", id: 1, result: {} });
    await Promise.resolve();
    await Promise.resolve();
    feed({
      jsonrpc: "2.0",
      id: "duckweed-account-read",
      result: accountResult,
    });
    await Promise.resolve();
    await Promise.resolve();
    feed({
      jsonrpc: "2.0",
      id: 2,
      result: {
        thread: { id: "thread_1", sessionId: "sess_1" },
        model: "gpt-5.6-sol",
        reasoningEffort: "high",
        ...threadResult,
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  };

  /** Answer the `model/list` the handshake fired, with two made-up models. */
  const loadModels = async () => {
    feed({
      jsonrpc: "2.0",
      id: 3,
      result: {
        data: [
          {
            id: "gpt-5.6-sol",
            displayName: "GPT-5.6-Sol",
            isDefault: true,
            defaultReasoningEffort: "low",
            supportedReasoningEfforts: [
              { reasoningEffort: "low", description: "" },
              { reasoningEffort: "medium", description: "" },
              { reasoningEffort: "high", description: "" },
            ],
            serviceTiers: [
              { id: "priority", name: "Fast", description: "1.5x speed, increased usage" },
            ],
          },
          {
            id: "gpt-5.5",
            displayName: "GPT-5.5",
            isDefault: false,
            defaultReasoningEffort: "medium",
            supportedReasoningEfforts: [
              { reasoningEffort: "low", description: "" },
              { reasoningEffort: "medium", description: "" },
            ],
            serviceTiers: [],
          },
          {
            id: "codex-auto-review",
            displayName: "Codex Auto Review",
            hidden: true,
            isDefault: false,
            defaultReasoningEffort: "medium",
            supportedReasoningEfforts: [
              { reasoningEffort: "medium", description: "" },
            ],
            serviceTiers: [],
          },
        ],
        nextCursor: null,
      },
    });
    await Promise.resolve();
    await Promise.resolve();
  };

  return { adapter, ctx, events, sent, feed, notify, state, handshake, loadModels };
}

describe("codex adapter", () => {

  test("reconnecting disposes local state without interrupting provider-owned work", async () => {
    const h = harness();
    await h.handshake();
    h.adapter.prompt({ text: "Active task", images: [] }, h.ctx);
    const turn = h.sent.findLast((message) => message.method === "turn/start");
    h.feed({ id: turn?.id, result: { turn: { id: "active-turn" } } });
    await Promise.resolve();
    const before = h.sent.length;
    await h.adapter.dispose?.(h.ctx, { preserveWork: true });
    expect(h.sent.slice(before)).toEqual([]);
  });

  test("connection loss preserves an unconfirmed prompt before adapter disposal", async () => {
    const h = harness();
    await h.handshake();
    const prompt = { text: "Unconfirmed input", images: [image] };
    h.adapter.prompt(prompt, h.ctx);
    h.adapter.connectionLost?.(h.ctx);
    for (let step = 0; step < 8; step += 1) await Promise.resolve();
    expect(h.events).toEqual(expect.arrayContaining([{ type: "prompt-failed", prompt }]));
    await h.adapter.dispose?.(h.ctx, { preserveWork: true });
  });

  test("initializes, then opens a thread in the launch directory", async () => {
    const h = harness();
    await h.handshake();

    expect(h.sent[0]).toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        clientInfo: { name: "duckweed", title: "Duckweed", version: "0.1.0" },
        capabilities: {
          experimentalApi: true,
          requestAttestation: false,
        },
      },
    });
    expect(h.sent[1]).toMatchObject({ method: "initialized" });
    // No override: app-server inherits the same config as the normal TUI.
    expect(h.sent[2]).toEqual({
      jsonrpc: "2.0",
      id: "duckweed-account-read",
      method: "account/read",
      params: { refreshToken: false },
    });
    expect(h.sent[3]).toEqual({
      jsonrpc: "2.0",
      id: 2,
      method: "thread/start",
      params: { cwd: "H:/project" },
    });
    expect(h.state()).toMatchObject({ status: "idle", sessionId: "sess_1" });
  });

  test("stops before opening a thread when Codex requires a login", async () => {
    const h = harness();
    h.adapter.start(h.ctx);
    await Promise.resolve();
    h.feed({ jsonrpc: "2.0", id: 1, result: {} });
    await Promise.resolve();
    await Promise.resolve();
    h.feed({
      jsonrpc: "2.0",
      id: "duckweed-account-read",
      result: { account: null, requiresOpenaiAuth: true },
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(h.state()).toMatchObject({ status: "idle", authenticationRequired: true });
    expect(h.sent.some((message) => message.method === "thread/start")).toBe(false);
  });

  test("stops a retrying 401 and keeps sign-in available in the same pane", async () => {
    const h = harness();
    await h.handshake();
    h.adapter.prompt({ text: "hello", images: [] }, h.ctx);
    h.notify("error", {
      error: {
        message: "Reconnecting... 2/5",
        additionalDetails: "401 Unauthorized: Missing bearer authentication",
      },
      willRetry: true,
    });

    expect(h.state()).toMatchObject({
      status: "idle",
      authenticationRequired: true,
    });
    expect(h.state().items.at(-1)).toMatchObject({ kind: "notice", text: expect.stringContaining("401 Unauthorized") });
  });

  test("shows a retrying 429 without losing the active turn's Stop target", async () => {
    const h = harness();
    await h.handshake();
    h.adapter.prompt({ text: "hello", images: [] }, h.ctx);
    h.notify("turn/started", { threadId: "thread_1", turn: { id: "limited-turn", status: "inProgress" } });
    h.notify("error", {
      threadId: "thread_1", turnId: "limited-turn", willRetry: true,
      error: { message: "Reconnecting... 1/5", additionalDetails: "Exceeded retry limit, last status: 429 Too Many Requests" },
    });
    expect(h.state()).toMatchObject({ status: "working", authenticationRequired: false });
    expect(h.state().items.at(-1)).toMatchObject({ kind: "notice", tone: "error",
      text: expect.stringContaining("waiting for the provider's retry deadline") });
    expect(h.state().items.at(-1)).toMatchObject({ text: expect.stringContaining("429 Too Many Requests") });
    h.adapter.interrupt(h.ctx);
    const stop = h.sent.findLast((frame) => frame.method === "turn/interrupt")!;
    expect(stop).toMatchObject({ params: { threadId: "thread_1", turnId: "limited-turn" } });
    h.feed({ id: stop.id, result: {} });
    const clean = h.sent.findLast((frame) => frame.method === "thread/backgroundTerminals/clean")!;
    h.feed({ id: clean.id, result: {} });
    for (let step = 0; step < 8; step += 1) await Promise.resolve();
    expect(h.state().status).toBe("idle");
    await h.adapter.dispose?.(h.ctx, { preserveWork: true });
  });

  test("settles a non-retrying error even without a turn/completed notification", async () => {
    const h = harness();
    await h.handshake();
    h.adapter.prompt({ text: "hello", images: [] }, h.ctx);
    h.notify("turn/started", { threadId: "thread_1", turn: { id: "failed-turn", status: "inProgress" } });
    h.notify("error", { threadId: "thread_1", turnId: "failed-turn", willRetry: false,
      error: { message: "The usage limit has been reached" } });
    expect(h.state().status).toBe("idle");
    expect(h.state().items.at(-1)).toMatchObject({ kind: "notice", tone: "error", text: "The usage limit has been reached" });
    // Delayed provider output cannot revive a definitively failed turn.
    h.notify("item/agentMessage/delta", { threadId: "thread_1", turnId: "failed-turn", itemId: "late", delta: "Late output" });
    expect(h.state().items.some((item) => item.kind === "assistant")).toBe(false);
    await h.adapter.dispose?.(h.ctx, { preserveWork: true });
  });

  test("ignores retry errors belonging to another thread or a retired turn", async () => {
    const h = harness();
    await h.handshake();
    h.notify("turn/started", { threadId: "thread_1", turn: { id: "old-turn", status: "inProgress" } });
    h.notify("turn/completed", { threadId: "thread_1", turn: { id: "old-turn", status: "completed" } });
    h.notify("turn/started", { threadId: "thread_1", turn: { id: "new-turn", status: "inProgress" } });
    const before = h.events.length;
    for (const [threadId, turnId] of [["foreign-thread", "foreign-turn"], ["thread_1", "old-turn"]]) {
      h.notify("error", { threadId, turnId, willRetry: false, error: { message: "429 Too Many Requests" } });
    }
    expect(h.events).toHaveLength(before);
    expect(h.state().status).toBe("working");
    await h.adapter.dispose?.(h.ctx, { preserveWork: true });
  });

  test("routes a child's retry notice into its transcript without settling the parent", async () => {
    const h = harness();
    await h.handshake();
    h.notify("turn/started", { threadId: "thread_1", turn: { id: "parent-turn", status: "inProgress" } });
    h.notify("item/started", { threadId: "thread_1", item: {
      id: "child-activity", type: "subAgentActivity", kind: "started",
      agentThreadId: "limited-child", agentPath: "/root/reviewer",
    } });
    h.notify("turn/started", { threadId: "limited-child", turn: { id: "child-turn", status: "inProgress" } });
    h.notify("error", { threadId: "limited-child", turnId: "child-turn", willRetry: true,
      error: { message: "Reconnecting... 1/5", codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 429 } } } });
    const tool = h.state().items.find((item) => item.kind === "tool" && item.subagent?.threadId === "limited-child");
    expect(tool?.kind === "tool" && tool.subagent?.items?.at(-1)).toMatchObject({ kind: "notice", tone: "error",
      text: expect.stringContaining("waiting for the provider's retry deadline") });
    expect(h.state().status).toBe("working");
    expect(h.state().items.some((item) => item.kind === "notice")).toBe(false);
    await h.adapter.dispose?.(h.ctx, { preserveWork: true });
  });

  test("adopts a CLI login after starting signed out without reinitializing", async () => {
    const h = harness();
    h.adapter.start(h.ctx);
    h.feed({ id: 1, result: {} });
    await Promise.resolve(); await Promise.resolve();
    h.feed({ id: "duckweed-account-read", result: { account: null, requiresOpenaiAuth: true } });
    await Promise.resolve(); await Promise.resolve();
    h.notify("account/updated", { authMode: "chatgpt", planType: "plus" });
    expect(h.sent.at(-1)).toMatchObject({ method: "account/read", params: { refreshToken: false } });
    h.feed({ id: "duckweed-account-sync", result: { account: { type: "chatgpt", email: "user@example.com", planType: "plus" }, requiresOpenaiAuth: true } });
    await Promise.resolve(); await Promise.resolve();
    const opened = h.sent.find((frame) => frame.method === "thread/start");
    expect(opened).toBeDefined();
    h.feed({ id: opened?.id, result: { thread: { id: "thread_1" }, model: "test-model" } });
    await Promise.resolve(); await Promise.resolve();
    expect(h.state()).toMatchObject({ status: "idle", authenticationRequired: false });
    expect(h.sent.filter((frame) => frame.method === "initialize")).toHaveLength(1);
  });

  test("logs out through the shared server and retains the conversation", async () => {
    const h = harness();
    await h.handshake();
    await h.loadModels();
    const logout = h.adapter.authenticate?.("logout", h.ctx);
    const request = h.sent.at(-1);
    expect(request).toMatchObject({ method: "account/logout" });
    h.feed({ id: request?.id, result: {} });
    await logout;
    h.feed({ id: "duckweed-account-sync", result: { account: null, requiresOpenaiAuth: true } });
    await Promise.resolve(); await Promise.resolve();
    expect(h.state()).toMatchObject({ status: "idle", authenticationRequired: true, sessionId: "sess_1", models: [] });
    const before = h.sent.length;
    h.adapter.prompt({ text: "must wait", images: [] }, h.ctx);
    expect(h.sent).toHaveLength(before);
    await h.adapter.dispose?.(h.ctx);
    expect(h.sent.at(-1)).toMatchObject({ method: "thread/unsubscribe", params: { threadId: "thread_1" } });
  });

  test("opens managed browser login and waits for the provider callback", async () => {
    const h = harness();
    await h.handshake();
    const opened: string[] = [];
    h.ctx.openUrl = async (url) => { opened.push(url); };
    const login = h.adapter.authenticate?.("login", h.ctx);
    const request = h.sent.at(-1);
    expect(request).toMatchObject({ method: "account/login/start", params: { type: "chatgpt" } });
    h.feed({ id: request?.id, result: { type: "chatgpt", loginId: "login-1", authUrl: "https://auth.openai.com/test" } });
    await login;
    expect(opened).toEqual(["https://auth.openai.com/test"]);
    h.notify("account/login/completed", { loginId: "login-1", success: true });
    expect(h.state().items.at(-1)).toMatchObject({ text: "Codex sign-in completed." });
    await h.adapter.dispose?.(h.ctx);
  });

  test("paginates the provider model catalog using inference model ids", async () => {
    const h = harness();
    await h.handshake();
    h.feed({ id: 3, result: { data: [{ id: "catalog-a", model: "model-a", displayName: "A" }], nextCursor: "page-2" } });
    await Promise.resolve(); await Promise.resolve();
    const next = h.sent.at(-1);
    expect(next).toMatchObject({ method: "model/list", params: { cursor: "page-2" } });
    h.feed({ id: next?.id, result: { data: [{ id: "catalog-b", model: "model-b", displayName: "B" }], nextCursor: null } });
    await Promise.resolve(); await Promise.resolve();
    expect(h.state().models.map((model) => model.id)).toEqual(["model-a", "model-b"]);
  });

  test("discards a model catalog from the previous account", async () => {
    const h = harness();
    await h.handshake();
    h.notify("account/updated", { authMode: null });
    await h.loadModels();
    expect(h.state().models).toEqual([]);
    h.feed({ id: "duckweed-account-sync", result: { account: null, requiresOpenaiAuth: true } });
    await Promise.resolve(); await Promise.resolve();
    expect(h.state().authenticationRequired).toBe(true);
  });

  test("answers the currentTime request introduced by newer servers", async () => {
    const h = harness();
    await h.handshake();
    h.feed({ id: "time-1", method: "currentTime/read", params: { threadId: "thread_1" } });
    expect(h.sent.at(-1)).toMatchObject({ id: "time-1", result: { currentTimeAt: expect.any(Number) } });
  });

  test("reads the model and effort the thread actually started with", async () => {
    const h = harness();
    await h.handshake();
    expect(h.state()).toMatchObject({ model: "gpt-5.6-sol", effort: "high" });
  });

  test("reads Fast Mode from the service tier the thread started with", async () => {
    const h = harness();
    await h.handshake({ serviceTier: "priority" });
    expect(h.state().serviceTier).toBe("priority");
  });

  test("publishes model/list rows for the header and composer pickers", async () => {
    const h = harness();
    await h.handshake();
    await h.loadModels();
    const models = h.state().models;
    expect(models.map((model) => model.id)).toEqual(["gpt-5.6-sol", "gpt-5.5"]);
    expect(models[0].efforts).toEqual(["low", "medium", "high"]);
    expect(models[0].label).toBe("GPT-5.6-Sol");
  });

  test("refreshes Codex choices without prompting and uses a new effort token verbatim", async () => {
    const h = harness();
    await h.handshake();
    await h.loadModels();
    h.adapter.refreshModels?.(h.ctx);
    h.adapter.refreshModels?.(h.ctx);
    const requests = h.sent.filter(message => message.method === "model/list");
    expect(requests).toHaveLength(2);
    h.feed({ id: requests.at(-1)?.id, result: { data: [
      { id: "gpt-5.6-sol", supportedReasoningEfforts: ["low", "high"] },
      { model: "novel-id", displayName: "Novel", supportedReasoningEfforts: [
        "high", " high ", { reasoningEffort: "Deep-2" }, { reasoningEffort: "hidden", hidden: true },
      ] },
      { id: "novel-id", displayName: "Duplicate" },
      { id: "retired", disabled: true },
    ] } });
    await Promise.resolve();
    expect(h.state().models).toEqual([
      { id: "gpt-5.6-sol", label: "gpt-5.6-sol", efforts: ["low", "high"] },
      { id: "novel-id", label: "Novel", efforts: ["high", "Deep-2"] },
    ]);
    expect(h.state().items).toEqual([]);
    expect(h.sent.some(message => message.method === "turn/start")).toBe(false);
    h.adapter.command?.("/model novel-id", h.ctx);
    expect(h.state().effort).toBe("high");
    h.adapter.command?.("/effort deep-2", h.ctx);
    h.adapter.prompt({ text: "hello", images: [] }, h.ctx);
    expect(h.sent.at(-1)).toMatchObject({ method: "turn/start", params: { model: "novel-id", effort: "Deep-2" } });
  });

  test("coalesces invalidations during a Codex catalog read and favors an exact model ID", async () => {
    const h = harness();
    await h.handshake();
    const requests = () => h.sent.filter(m => m.method === "model/list");
    h.notify("model/list/updated", {});
    h.notify("model/list/updated", {});
    expect(requests()).toHaveLength(1);
    h.feed({ id: requests()[0].id, result: { data: [{ id: "old" }] } });
    await Promise.resolve();
    expect(requests()).toHaveLength(2);
    h.feed({ id: requests()[1].id, result: { data: [
      { id: "old", displayName: "NEW" }, { id: "NEW", displayName: "New version" },
    ] } });
    await Promise.resolve();
    expect(requests()).toHaveLength(2);
    h.adapter.command?.("/model NEW", h.ctx);
    expect(h.state().model).toBe("NEW");
  });

  test("retains the last successful Codex catalog on empty, incomplete and failed reads", async () => {
    const h = harness();
    await h.handshake();
    await h.loadModels();
    const previous = h.state().models;
    for (const reply of [{ result: { data: [] } }, { result: { data: [{ id: " " }] } },
      { error: { code: -32601, message: "Unavailable" } }]) {
      h.adapter.refreshModels?.(h.ctx);
      h.feed({ id: h.sent.at(-1)?.id, ...reply });
      await Promise.resolve();
      expect(h.state().models).toEqual(previous);
    }
    h.notify("model/list/updated", {});
    for (let index = 0; index < 2; index++) {
      h.feed({ id: h.sent.at(-1)?.id, result: { data: [{ id: "partial" }], nextCursor: "loop" } });
      await Promise.resolve();
    }
    expect(h.state().models).toEqual(previous);
    expect(h.sent.filter(message => message.method === "model/list")).toHaveLength(6);
  });

  async function openWithCatalog(config: Record<string, unknown> = { model_provider: "cliproxy" }) {
    const model = "gpt-6.3-astra";
    const catalog = { path: "C:/cache/models.json", models: [model] };
    const h = harness({}, { persistentCatalog: async () => catalog });
    const data = [model, "gpt-6.2-astra"].map(id => ({
      id, defaultReasoningEffort: "medium",
      supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
    }));
    const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
    const answer = (method: string, result: unknown) => {
      const frame = h.sent.findLast(message => message.method === method)!;
      h.feed({ id: frame.id, result });
    };
    h.adapter.start(h.ctx);
    answer("initialize", { codexHome: "C:/codex" });
    await flush();
    answer("config/read", { config });
    answer("account/read", { requiresOpenaiAuth: false });
    await flush();
    if (h.sent.some(frame => frame.method === "model/list")) {
      answer("model/list", { data });
      await flush();
    }
    return { ...h, catalog, data, answer, flush, model };
  }

  test("uses the thread catalog for Android effort choices, sending and resuming", async () => {
    const h = await openWithCatalog();
    const thread = { thread: { id: "thread_1" }, model: h.model, modelProvider: "cliproxy" };
    const config = { model_catalog_json: h.catalog.path };
    expect(h.sent.at(-1)).toMatchObject({ method: "thread/start", params: { config } });
    h.answer("thread/start", thread);
    await h.flush();
    h.answer("model/list", { data: h.data });
    await h.flush();
    const options = () => mobileSlashCommands(h.state()).find(command => command.name === "/effort")?.options;
    expect(options()?.map(row => row.value)).toEqual(h.data[0].supportedReasoningEfforts);
    expect(agentModes(h.state()).persistent).toBeFalse();
    h.adapter.command?.("/effort", h.ctx);
    expect(JSON.stringify(h.state().items.at(-1))).not.toContain("persistent");
    const resumed = h.adapter.resume?.("thread_1", h.ctx);
    expect(h.sent.at(-1)).toMatchObject({ method: "thread/resume", params: { config } });
    h.answer("thread/resume", thread);
    await h.flush();
    h.answer("model/list", { data: h.data });
    await resumed;
    h.adapter.command?.("/effort persistent", h.ctx);
    expect(agentModes(h.state()).persistent).toBeTrue();
    expect(options()).toBeUndefined();
    h.adapter.command?.("/effort", h.ctx);
    expect(h.state().items.at(-1)).toMatchObject({ text: "Reasoning effort is fixed in Persistent mode." });
    h.adapter.prompt({ text: "hello", images: [] }, h.ctx);
    expect(h.sent.at(-1)).toMatchObject({ method: "turn/start", params: { model: h.model, effort: "persistent" } });
    h.notify("thread/settings/updated", { threadId: "thread_1", threadSettings: { model: h.model, effort: "persistent" } });
    expect(agentModes(h.state()).persistent).toBeTrue();
    expect(options()).toBeUndefined();
    h.adapter.command?.("/model gpt-6.2-astra", h.ctx);
    expect(agentModes(h.state()).persistent).toBeNull();
    expect(options()?.some(row => row.value === "persistent")).toBeFalse();
    expect(h.state().effort).toBe("medium");
    await h.adapter.dispose?.(h.ctx, { preserveWork: true });
  });

  test("keeps explicit catalogs and other providers, and falls back if Codex rejects the catalog", async () => {
    for (const config of [{ model_provider: "openai" }, { model_provider: "cliproxy", model_catalog_json: "custom.json" }, undefined]) {
      const h = await openWithCatalog(config);
      if (!config) {
        h.feed({ id: h.sent.at(-1)?.id, error: { code: -32600, message: "invalid catalog" } });
        await h.flush();
      }
      expect(h.sent.at(-1)).toMatchObject({ method: "thread/start", params: { cwd: h.ctx.cwd } });
      expect(h.sent.at(-1)?.params).not.toHaveProperty("config");
      h.answer("thread/start", { thread: { id: "thread_1" }, model: h.model, modelProvider: config?.model_provider ?? "cliproxy" });
      await h.flush();
      h.answer("model/list", { data: h.data });
      await h.flush();
      expect(h.state().models[0].efforts).not.toContain("persistent");
      await h.adapter.dispose?.(h.ctx, { preserveWork: true });
    }
  });

  test("offers only the efforts the CLIProxy catalog lets Codex run and sends the selection", async () => {
    const h = harness();
    await h.handshake({ modelProvider: "cliproxy", model: "gpt-6.3-astra" });
    const request = h.sent.find(message => message.method === "model/list")!;
    const row = (id: string, levels = ["medium", "ultra"]) => ({
      id, defaultReasoningEffort: "medium",
      supportedReasoningEfforts: levels.map(reasoningEffort => ({ reasoningEffort })),
    });
    h.feed({ id: request.id, result: { data: [
      row("gpt-6.3-astra"), row("gpt-6.2-astra"),
      row("openai/gpt-6.3-astra", ["ultra", "persistent"]),
    ] } });
    await Promise.resolve();
    // Codex runs an unlisted level at the model default, so it must not be offered.
    expect(h.state().models.map(model => model.efforts)).toEqual([
      ["medium", "ultra"], ["medium", "ultra"], ["ultra", "persistent"],
    ]);
    h.adapter.command?.("/effort persistent", h.ctx);
    expect(h.state().effort).toBe("medium");
    h.adapter.command?.("/effort ultra", h.ctx);
    h.adapter.prompt({ text: "hello", images: [] }, h.ctx);
    expect(h.sent.at(-1)).toMatchObject({
      method: "turn/start", params: { model: "gpt-6.3-astra", effort: "ultra" },
    });
  });

  test("sends Persistent when the provider catalog lists it and keeps it after the echo", async () => {
    const h = harness();
    await h.handshake({ modelProvider: "cliproxy", model: "gpt-6.3-astra" });
    const request = h.sent.find(message => message.method === "model/list")!;
    h.feed({ id: request.id, result: { data: [{
      id: "gpt-6.3-astra", defaultReasoningEffort: "medium",
      supportedReasoningEfforts: ["medium", "ultra", "persistent"].map(reasoningEffort => ({ reasoningEffort })),
    }] } });
    await Promise.resolve();
    h.adapter.command?.("/effort persistent", h.ctx);
    h.adapter.prompt({ text: "hello", images: [] }, h.ctx);
    expect(h.sent.at(-1)).toMatchObject({
      method: "turn/start", params: { model: "gpt-6.3-astra", effort: "persistent" },
    });
    const notices = () => h.state().items.filter(item => item.kind === "notice" && item.tone === "error");
    h.notify("thread/settings/updated", {
      threadId: "thread_1", threadSettings: { model: "gpt-6.3-astra", effort: "persistent" },
    });
    expect(h.state().effort).toBe("persistent");
    expect(notices()).toHaveLength(0);
  });

  test("reports when Codex runs a message with a different effort than requested", async () => {
    const h = harness({ effort: "persistent" });
    await h.handshake({ modelProvider: "cliproxy", model: "gpt-6.3-astra" });
    h.adapter.prompt({ text: "hello", images: [] }, h.ctx);
    expect(h.sent.at(-1)).toMatchObject({ method: "turn/start", params: { effort: "persistent" } });
    h.notify("thread/settings/updated", {
      threadId: "thread_1", threadSettings: { model: "gpt-6.3-astra", effort: "medium" },
    });
    expect(h.state().effort).toBe("medium");
    const notices = () => h.state().items.filter(item => item.kind === "notice" && item.tone === "error");
    expect(notices()).toHaveLength(1);
    expect(JSON.stringify(notices()[0])).toContain("did not accept persistent");
    // A later settings change from another client is not blamed on this message.
    h.notify("thread/settings/updated", {
      threadId: "thread_1", threadSettings: { model: "gpt-6.3-astra", effort: "high" },
    });
    expect(notices()).toHaveLength(1);
  });

  test("learns the CLIProxy provider from thread/resume and refreshes its catalog as advertised", async () => {
    const h = harness();
    await h.handshake({ model: "gpt-6.3-astra" });
    const astra = { data: [{
      id: "gpt-6.3-astra", defaultReasoningEffort: "medium",
      supportedReasoningEfforts: ["medium", "ultra"].map(reasoningEffort => ({ reasoningEffort })),
    }] };
    const lists = () => h.sent.filter(message => message.method === "model/list");
    h.feed({ id: lists()[0].id, result: astra });
    await Promise.resolve();
    expect(h.state().models[0].efforts).toEqual(["medium", "ultra"]);

    const resumed = h.adapter.resume?.("thread_old", h.ctx);
    const call = h.sent.find(message => message.method === "thread/resume")!;
    h.feed({ id: call.id, result: {
      thread: { id: "thread_old", status: { type: "idle" }, turns: [] },
      model: "gpt-6.3-astra", modelProvider: "cliproxy",
    } });
    for (let step = 0; step < 6; step++) await Promise.resolve();
    expect(lists()).toHaveLength(2);
    h.feed({ id: lists()[1].id, result: astra });
    await Promise.resolve();
    expect(h.state().models[0].efforts).toEqual(["medium", "ultra"]);
    await resumed;
    await h.adapter.dispose?.(h.ctx, { preserveWork: true });
  });

  test("respects other providers and clears an unsupported saved Persistent choice", async () => {
    const h = harness({ effort: "persistent" });
    await h.handshake({ modelProvider: "custom-server", model: "gpt-6.3-astra" });
    const request = h.sent.find(message => message.method === "model/list")!;
    h.feed({ id: request.id, result: { data: [
      { id: "gpt-6.3-astra", supportedReasoningEfforts: [{ reasoningEffort: "ultra" }] },
    ] } });
    await Promise.resolve();
    expect(h.state().models[0].efforts).toEqual(["ultra"]);
    expect(h.state().effort).toBeNull();
  });

  test("scopes the mixed CLIProxy catalog to Codex models without changing other providers", async () => {
    for (const modelProvider of ["cliproxy", "custom-server"]) {
      const h = harness();
      await h.handshake({ modelProvider });
      const request = h.sent.find(message => message.method === "model/list")!;
      h.feed({ id: request.id, result: { data: [
        { id: "gpt-9-future", displayName: "Future Codex", supportedReasoningEfforts: [{ reasoningEffort: "ultra" }] },
        { id: "claude-opus-7-2", displayName: "Opus 7.2" },
        { id: "gemini-future" }, { id: "grok-future" }, { id: "or/selected" },
        { id: "o3" }, { id: "codex-mini-latest" }, { id: "openai/gpt-9" },
      ] } });
      await Promise.resolve(); await Promise.resolve();
      expect(h.state().models.map(model => model.id)).toEqual(modelProvider === "cliproxy"
        ? ["gpt-9-future", "o3", "codex-mini-latest", "openai/gpt-9"]
        : ["gpt-9-future", "claude-opus-7-2", "gemini-future", "grok-future", "or/selected", "o3", "codex-mini-latest", "openai/gpt-9"]);
      expect(h.state().models[0].efforts).toEqual(["ultra"]);
    }
  });

  test("refreshes cached configuration and exposes the standalone Computer Use skill", async () => {
    const h = harness();
    await h.handshake();

    const refresh = h.adapter.refreshExtensions?.(h.ctx);
    const reload = h.sent.find(message => message.method === "config/mcpServer/reload")!;
    expect(reload).toBeDefined();
    expect(h.sent.some(message => message.method === "skills/list")).toBe(false);
    h.feed({ id: reload.id, result: {} });
    await Promise.resolve(); await Promise.resolve();
    const calls = h.sent.filter((message) =>
      ["skills/list", "app/list", "plugin/installed", "hooks/list", "mcpServerStatus/list"].includes(
        String(message.method),
      ),
    );
    for (const call of calls) {
      const result =
        call.method === "skills/list"
          ? {
              data: [
                {
                  cwd: "H:/project",
                  skills: [
                    {
                      name: "documents:documents",
                      description: "Create and edit documents",
                      interface: { displayName: "Documents" },
                      path: "H:/skills/documents/SKILL.md",
                      scope: "user",
                      enabled: true,
                    },
                    {
                      name: "computer-use:computer-use",
                      description: "Control Windows apps",
                      path: "H:/skills/computer-use/SKILL.md",
                      scope: "user",
                      enabled: true,
                    },
                  ],
                  errors: [],
                },
              ],
            }
          : call.method === "app/list"
            ? {
                data: [
                  {
                    id: "calendar",
                    name: "Calendar",
                    description: "Read calendar events",
                    isEnabled: true,
                    isAccessible: true,
                  },
                ],
                nextCursor: null,
              }
            : call.method === "plugin/installed"
              ? { marketplaces: [] }
              : { data: [] };
      h.feed({ jsonrpc: "2.0", id: call.id, result });
    }

    expect(calls.find(call => call.method === "skills/list")?.params).toMatchObject({ forceReload: true });
    expect(calls.find(call => call.method === "app/list")?.params).toMatchObject({ forceRefetch: true, threadId: "thread_1" });
    expect(calls.find(call => call.method === "plugin/installed")?.params).toEqual({ cwds: [h.ctx.cwd] });
    // The full catalog is large enough to end the service connection.
    expect(h.sent.some(message => message.method === "plugin/list")).toBe(false);
    const extensions = await refresh;
    expect(extensions).toEqual([
      expect.objectContaining({
        kind: "skill",
        name: "documents:documents",
        path: "H:/skills/documents/SKILL.md",
        callable: true,
      }),
      expect.objectContaining({
        kind: "skill",
        name: "computer-use:computer-use",
        enabled: true,
        callable: true,
        status: "ready",
      }),
      expect.objectContaining({
        id: "app:calendar",
        kind: "app",
        name: "Calendar",
        uri: "app://calendar",
        enabled: true,
        callable: true,
      }),
    ]);
  });

  test("desktop links use the actual thread id rather than a distinct session alias", async () => {
    const h = harness();
    await h.handshake({ thread: { id: "local-thread", sessionId: "session-alias" } });
    expect(h.state().sessionId).toBe("session-alias");
    expect(h.adapter.desktopThreadId?.()).toBe("local-thread");
  });

  test("surfaces desktop bridge errors even when the MCP tool call completed", async () => {
    const h = harness();
    await h.handshake();
    h.notify("item/completed", {
      threadId: "thread_1",
      item: { id: "desktop-call", type: "mcpToolCall", server: "cua_repl", tool: "js", status: "completed",
        result: { content: [{ type: "text", text: JSON.stringify({ apps: [], browsers: [], errors: ["The browser access host is unavailable"] }) }] } },
    });
    expect(h.state().desktopConnectionError).toContain("Browser control is not connected");
    expect(h.events).toContainEqual(expect.objectContaining({ type: "tool", callId: "desktop-call", status: "error" }));
  });

  test("does not claim MCP startup or authentication failures are ready", async () => {
    const h = harness();
    await h.handshake();
    const refresh = h.adapter.refreshExtensions?.(h.ctx);
    const reload = h.sent.find(message => message.method === "config/mcpServer/reload")!;
    h.feed({ id: reload.id, error: { code: -32601, message: "Method not found" } });
    await Promise.resolve(); await Promise.resolve();
    for (const call of h.sent.filter(message => ["skills/list", "app/list", "plugin/installed", "hooks/list", "mcpServerStatus/list"].includes(String(message.method)))) {
      h.feed({ id: call.id, result: call.method === "mcpServerStatus/list" ? { data: [
        { name: "connected", runtimeStatus: "connected" },
        { name: "starting", runtimeStatus: "starting" },
        { name: "auth", runtimeStatus: "authenticationRequired" },
        { name: "stale", runtimeStatus: null },
        { name: "tools-error", runtimeStatus: "connected", toolsError: "Discovery failed" },
      ] } : { data: [], marketplaces: [] } });
    }
    expect((await refresh)?.map(row => [row.name, row.status])).toEqual([
      ["connected", "ready"], ["starting", "connecting"], ["auth", "error"], ["stale", "connecting"], ["tools-error", "error"],
    ]);
  });

  test("reports reload failures without pretending the cached inventory was refreshed", async () => {
    const h = harness();
    await h.handshake();
    const refresh = h.adapter.refreshExtensions?.(h.ctx);
    const reload = h.sent.find(message => message.method === "config/mcpServer/reload")!;
    h.feed({ id: reload.id, error: { code: -32000, message: "Configuration is invalid" } });
    await expect(refresh).rejects.toMatchObject({ message: "Configuration is invalid" });
    expect(h.sent.some(message => message.method === "skills/list")).toBe(false);
  });

  test("preserves MCP boolean, numeric, and multi-select form values", async () => {
    const h = harness();
    await h.handshake();
    h.feed({
      jsonrpc: "2.0",
      id: "elicitation-1",
      method: "mcpServer/elicitation/request",
      params: {
        mode: "form",
        serverName: "Reports",
        message: "Configure the report",
        requestedSchema: {
          type: "object",
          required: ["confirmed", "count", "ratio", "features", "mode"],
          properties: {
            confirmed: { type: "boolean", title: "Confirmed" },
            count: { type: "integer", title: "Count", minimum: 1, maximum: 10 },
            ratio: { type: "number", title: "Ratio" },
            features: {
              type: "array",
              title: "Features",
              items: { type: "string", enum: ["Search", "Export"] },
            },
            mode: {
              type: "string",
              title: "Mode",
              oneOf: [
                { const: "fast", title: "Fast mode" },
                { const: "safe", title: "Safe mode" },
              ],
            },
          },
        },
      },
    });

    const permission = h.state().permission!;
    expect(permission.questions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "confirmed", inputKind: "select" }),
        expect.objectContaining({
          id: "count",
          inputKind: "integer",
          minimum: 1,
          maximum: 10,
        }),
        expect.objectContaining({ id: "ratio", inputKind: "number" }),
        expect.objectContaining({ id: "features", inputKind: "multiselect", multiSelect: true }),
      ]),
    );

    h.adapter.answer?.(
      permission.id,
      [
        { questionId: "confirmed", labels: ["True"], custom: null },
        { questionId: "count", labels: [], custom: "3" },
        { questionId: "ratio", labels: [], custom: "1.5" },
        { questionId: "features", labels: ["Search", "Export"], custom: null },
        { questionId: "mode", labels: ["Fast mode"], custom: null },
      ],
      h.ctx,
    );

    expect(h.sent.at(-1)).toEqual({
      jsonrpc: "2.0",
      id: "elicitation-1",
      result: {
        action: "accept",
        content: {
          confirmed: true,
          count: 3,
          ratio: 1.5,
          features: ["Search", "Export"],
          mode: "fast",
        },
        _meta: null,
      },
    });
  });

  test("hides internal models and repairs an internal current model", async () => {
    const h = harness();
    await h.handshake({ model: "codex-auto-review" });
    await h.loadModels();

    expect(h.state().models.map((model) => model.id)).toEqual([
      "gpt-5.6-sol",
      "gpt-5.5",
    ]);
    expect(h.state().model).toBe("gpt-5.6-sol");
  });

  test("passes a requested model into the thread", async () => {
    const h = harness({ model: "gpt-5.6" });
    await h.handshake({ model: "gpt-5.6" });
    expect(h.sent[3]).toMatchObject({ params: { model: "gpt-5.6" } });
    expect(h.state().model).toBe("gpt-5.6");
  });

  test("passes a requested effort into the first turn", async () => {
    const h = harness({ effort: "xhigh" });
    await h.handshake({ reasoningEffort: "xhigh" });
    h.adapter.prompt({ text: "fix the bug", images: [] }, h.ctx);
    expect(h.sent.at(-1)).toMatchObject({
      method: "turn/start",
      params: { effort: "xhigh" },
    });
  });

  test("switches model with /model and replaces the old unsupported effort with its default", async () => {
    const h = harness();
    await h.handshake();
    await h.loadModels();

    expect(h.adapter.command?.("/model gpt-5.5", h.ctx)).toBe("handled");
    expect(h.state().model).toBe("gpt-5.5");

    h.adapter.prompt({ text: "hello", images: [] }, h.ctx);
    expect(h.sent.at(-1)).toMatchObject({
      method: "turn/start",
      params: { model: "gpt-5.5", effort: "medium" },
    });
  });

  test("rejects a model the server never advertised", async () => {
    const h = harness();
    await h.handshake();
    await h.loadModels();

    h.adapter.command?.("/model gpt-4.1", h.ctx);
    const state = h.state();
    expect(state.model).toBe("gpt-5.6-sol");
    expect(state.items.find((item) => item.kind === "notice")).toMatchObject({
      tone: "error",
      text: 'Unknown model "gpt-4.1". Available: gpt-5.6-sol, gpt-5.5.',
    });
  });

  test("switches effort with /effort, validating against the model's own list", async () => {
    const h = harness();
    await h.handshake();
    await h.loadModels();

    h.adapter.command?.("/effort xhigh", h.ctx);
    expect(h.state().items.find((item) => item.kind === "notice")).toMatchObject({
      tone: "error",
      text: 'gpt-5.6-sol does not take "xhigh" effort. Pick low, medium, high.',
    });
    expect(h.state().effort).toBe("high");

    h.adapter.command?.("/effort low", h.ctx);
    expect(h.state().effort).toBe("low");
    h.adapter.prompt({ text: "hello", images: [] }, h.ctx);
    expect(h.sent.at(-1)).toMatchObject({
      method: "turn/start",
      params: { effort: "low" },
    });
  });

  test("answers /model and /effort with the current values when asked bare", async () => {
    const h = harness();
    await h.handshake();
    await h.loadModels();

    h.adapter.command?.("/model", h.ctx);
    expect(h.state().items.find((item) => item.kind === "notice")).toMatchObject({
      tone: "info",
      text: "Model: gpt-5.6-sol. Available: gpt-5.6-sol (current), gpt-5.5.",
    });

    h.adapter.command?.("/effort", h.ctx);
    expect(h.state().items.filter((item) => item.kind === "notice").at(-1)).toMatchObject({
      tone: "info",
      text: "Effort: high. gpt-5.6-sol supports: low, medium, high.",
    });
  });

  test("toggles Fast Mode through thread settings and carries it on later turns", async () => {
    const h = harness();
    await h.handshake();
    await h.loadModels();

    expect(h.adapter.command?.("/fast", h.ctx)).toBe("handled");
    expect(h.sent.at(-2)).toMatchObject({
      id: 4,
      method: "thread/settings/update",
      params: { threadId: "thread_1", serviceTier: "priority" },
    });
    expect(h.sent.at(-1)).toMatchObject({
      id: 5,
      method: "config/batchWrite",
      params: {
        edits: [
          {
            keyPath: "service_tier",
            value: "fast",
            mergeStrategy: "replace",
          },
        ],
        reloadUserConfig: true,
      },
    });
    h.feed({ jsonrpc: "2.0", id: 4, result: {} });
    h.feed({ jsonrpc: "2.0", id: 5, result: {} });
    await Promise.resolve();
    await Promise.resolve();
    expect(h.state().serviceTier).toBe("priority");
    expect(h.state().items.at(-1)).toMatchObject({
      kind: "notice",
      tone: "info",
      text: "Fast Mode enabled.",
    });

    h.adapter.prompt({ text: "hello", images: [] }, h.ctx);
    expect(h.sent.at(-1)).toMatchObject({
      method: "turn/start",
      params: { serviceTier: "priority" },
    });
  });

  test("a fresh thread inherits Fast Mode and the selected effort without resuming", async () => {
    const h = harness({ serviceTier: "priority", model: "gpt-5.6-sol", effort: "medium" });
    await h.handshake();
    expect(h.sent.find(frame => frame.method === "thread/start")).toMatchObject({
      params: { serviceTier: "priority", model: "gpt-5.6-sol", cwd: "H:/project" },
    });
    expect(h.sent.some(frame => frame.method === "thread/resume")).toBeFalse();
    h.adapter.prompt({ text: "hello", images: [] }, h.ctx);
    expect(h.sent.at(-1)).toMatchObject({
      method: "turn/start", params: { effort: "medium", serviceTier: "priority" },
    });
  });

  test("keeps the current reasoning effort when toggling Fast Mode", async () => {
    const h = harness();
    await h.handshake();
    await h.loadModels();

    expect(h.state().effort).toBe("high");
    h.adapter.command?.("/fast", h.ctx);
    expect(h.sent.at(-2)).toMatchObject({
      method: "thread/settings/update",
      params: { threadId: "thread_1", serviceTier: "priority", effort: "high" },
    });

    // Codex announces the full thread settings after a tier change, and the
    // stored effort is often still the model default.
    h.notify("thread/settings/updated", {
      threadId: "thread_1",
      threadSettings: { model: "gpt-5.6-sol", effort: "low", serviceTier: "priority" },
    });
    h.feed({ jsonrpc: "2.0", id: 4, result: {} });
    h.feed({ jsonrpc: "2.0", id: 5, result: {} });
    await Promise.resolve();
    await Promise.resolve();

    expect(h.state()).toMatchObject({
      effort: "high",
      serviceTier: "priority",
    });
    expect(h.state().items.at(-1)).toMatchObject({ text: "Fast Mode enabled." });

    h.adapter.prompt({ text: "hello", images: [] }, h.ctx);
    expect(h.sent.at(-1)).toMatchObject({
      method: "turn/start",
      params: { effort: "high", serviceTier: "priority" },
    });
  });

  test("a second /fast persists the default service tier", async () => {
    const h = harness();
    await h.handshake({ serviceTier: "priority" });
    await h.loadModels();

    h.adapter.command?.("/fast", h.ctx);
    expect(h.sent.at(-2)).toMatchObject({
      id: 4,
      method: "thread/settings/update",
      params: { threadId: "thread_1", serviceTier: "default" },
    });
    expect(h.sent.at(-1)).toMatchObject({
      id: 5,
      method: "config/batchWrite",
      params: {
        edits: [
          {
            keyPath: "service_tier",
            value: "default",
            mergeStrategy: "replace",
          },
        ],
        reloadUserConfig: true,
      },
    });
    h.feed({ jsonrpc: "2.0", id: 4, result: {} });
    h.feed({ jsonrpc: "2.0", id: 5, result: {} });
    await Promise.resolve();
    await Promise.resolve();
    expect(h.state().serviceTier).toBe("default");
    expect(h.state().items.at(-1)).toMatchObject({ text: "Fast Mode disabled." });
  });

  test("uses the default tier for models that do not support active Fast Mode", async () => {
    const h = harness();
    await h.handshake({ serviceTier: "priority" });
    await h.loadModels();

    h.adapter.command?.("/model gpt-5.5", h.ctx);
    expect(h.state().model).toBe("gpt-5.5");
    expect(h.state().items.at(-1)).toMatchObject({
      tone: "info",
      text: "Model set to gpt-5.5.",
    });

    h.adapter.prompt({ text: "hello", images: [] }, h.ctx);
    expect(h.sent.at(-1)).toMatchObject({
      method: "turn/start",
      params: { model: "gpt-5.5", serviceTier: "default" },
    });

    h.adapter.command?.("/model gpt-5.6-sol", h.ctx);
    h.adapter.prompt({ text: "hello again", images: [] }, h.ctx);
    expect(h.sent.at(-1)).toMatchObject({
      method: "turn/start",
      params: { model: "gpt-5.6-sol", serviceTier: "priority" },
    });
  });

  test("sends /compact to the thread", async () => {
    const h = harness();
    await h.handshake();
    h.adapter.command?.("/compact", h.ctx);
    expect(h.sent.at(-1)).toMatchObject({
      method: "thread/compact/start",
      params: { threadId: "thread_1" },
    });
  });

  test.each(["/btw", "/side"] as const)("runs %s in an ephemeral read-only fork without touching the main transcript", async (command) => {
    const h = harness();
    await h.handshake();

    expect(h.adapter.commandAvailableDuringTurn?.(`${command} what changed?`)).toBe(true);
    expect(h.adapter.command?.(`${command} what changed?`, h.ctx)).toBe("handled");
    expect(h.sent.at(-1)).toMatchObject({
      id: 4,
      method: "thread/fork",
      params: {
        threadId: "thread_1",
        ephemeral: true,
        excludeTurns: true,
        sandbox: "read-only",
        model: "gpt-5.6-sol",
      },
    });
    expect(h.state().sideQuestion).toMatchObject({
      command,
      question: "what changed?",
      status: "asking",
    });
    expect(h.state().items).toEqual([]);

    h.feed({ jsonrpc: "2.0", id: 4, result: { thread: { id: "side_1" } } });
    await Promise.resolve();
    await Promise.resolve();
    expect(h.sent.at(-1)).toMatchObject({
      id: 5,
      method: "turn/start",
      params: {
        threadId: "side_1",
        input: [{ type: "text", text: "what changed?" }],
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly" },
      },
    });
    h.feed({ jsonrpc: "2.0", id: 5, result: { turn: { id: "side_turn_1" } } });
    h.notify("item/agentMessage/delta", {
      threadId: "side_1",
      turnId: "side_turn_1",
      itemId: "side_message_1",
      delta: "Only the parser changed.",
    });
    h.notify("item/completed", {
      threadId: "side_1",
      turnId: "side_turn_1",
      item: { id: "side_message_1", type: "agentMessage", text: "Only the parser changed." },
    });
    h.notify("turn/completed", {
      threadId: "side_1",
      turn: { id: "side_turn_1", status: "completed", items: [] },
    });

    expect(h.state().sideQuestion).toMatchObject({
      answer: "Only the parser changed.",
      status: "answered",
    });
    expect(h.state().items).toEqual([]);
    // The fork stays open for follow-ups in the same side conversation.
    expect(h.sent.at(-1)).toMatchObject({ id: 5, method: "turn/start" });

    expect(h.adapter.command?.(`${command} and the tests?`, h.ctx)).toBe("handled");
    expect(h.sent.at(-1)).toMatchObject({
      id: 6,
      method: "turn/start",
      params: { threadId: "side_1", input: [{ type: "text", text: "and the tests?" }] },
    });
    h.feed({ jsonrpc: "2.0", id: 6, result: { turn: { id: "side_turn_2" } } });
    h.notify("item/completed", {
      threadId: "side_1",
      turnId: "side_turn_2",
      item: { id: "side_message_2", type: "agentMessage", text: "They still pass." },
    });
    h.notify("turn/completed", {
      threadId: "side_1",
      turn: { id: "side_turn_2", status: "completed", items: [] },
    });
    const conversation = h.state().sideConversation;
    expect(conversation?.turns.map((turn) => [turn.question, turn.answer, turn.status])).toEqual([
      ["what changed?", "Only the parser changed.", "answered"],
      ["and the tests?", "They still pass.", "answered"],
    ]);
    expect(h.state().items).toEqual([]);

    h.adapter.closeSide?.(h.ctx);
    expect(h.sent.at(-1)).toMatchObject({
      id: 7,
      method: "thread/unsubscribe",
      params: { threadId: "side_1" },
    });

    // After closing, the next side command forks a fresh conversation.
    expect(h.adapter.command?.(`${command} new topic`, h.ctx)).toBe("handled");
    expect(h.sent.at(-1)).toMatchObject({ method: "thread/fork" });
    expect(h.state().sideConversation?.id).not.toBe(conversation?.id);
    expect(h.state().sideConversation?.turns).toHaveLength(1);
  });

  test("settles /side on thread idle when turn/completed is omitted", async () => {
    const h = harness();
    await h.handshake();

    expect(h.adapter.command?.("/side what changed?", h.ctx)).toBe("handled");
    h.feed({ jsonrpc: "2.0", id: 4, result: { thread: { id: "side_1" } } });
    await Promise.resolve();
    await Promise.resolve();
    h.feed({ jsonrpc: "2.0", id: 5, result: { turn: { id: "side_turn_1" } } });
    h.notify("item/agentMessage/delta", {
      threadId: "side_1",
      turnId: "side_turn_1",
      itemId: "side_message_1",
      delta: "Only the parser changed.",
    });
    h.notify("item/completed", {
      threadId: "side_1",
      turnId: "side_turn_1",
      item: { id: "side_message_1", type: "agentMessage", text: "Only the parser changed." },
    });
    h.notify("thread/status/changed", {
      threadId: "side_1",
      status: { type: "idle" },
    });

    expect(h.state().sideQuestion).toMatchObject({
      answer: "Only the parser changed.",
      status: "answered",
    });

    h.notify("turn/completed", {
      threadId: "side_1",
      turn: { id: "side_turn_1", status: "completed", items: [] },
    });
    expect(h.state().sideQuestion).toMatchObject({
      answer: "Only the parser changed.",
      status: "answered",
    });

    expect(h.adapter.command?.("/btw and the tests?", h.ctx)).toBe("handled");
    expect(h.state().sideQuestion).toMatchObject({
      command: "/btw",
      question: "and the tests?",
      status: "asking",
    });
    expect(h.sent.at(-1)).toMatchObject({
      method: "turn/start",
      params: { threadId: "side_1" },
    });
  });

  test("ignores side-thread idle until the forked turn has started", async () => {
    const h = harness();
    await h.handshake();

    expect(h.adapter.command?.("/side what changed?", h.ctx)).toBe("handled");
    h.feed({ jsonrpc: "2.0", id: 4, result: { thread: { id: "side_1" } } });
    await Promise.resolve();
    await Promise.resolve();
    h.notify("thread/status/changed", {
      threadId: "side_1",
      status: { type: "idle" },
    });

    expect(h.state().sideQuestion).toMatchObject({
      question: "what changed?",
      status: "asking",
      answer: "",
    });
    expect(h.sent.at(-1)).toMatchObject({
      method: "turn/start",
      params: { threadId: "side_1" },
    });
  });

  test("keeps Codex commentary and reasoning out of the side-question answer", async () => {
    const h = harness();
    await h.handshake();

    expect(h.adapter.command?.("/side what changed?", h.ctx)).toBe("handled");
    h.feed({ jsonrpc: "2.0", id: 4, result: { thread: { id: "side_1" } } });
    await Promise.resolve();
    await Promise.resolve();
    h.feed({ jsonrpc: "2.0", id: 5, result: { turn: { id: "side_turn_1" } } });

    h.notify("item/started", {
      threadId: "side_1",
      turnId: "side_turn_1",
      item: { id: "side_think_1", type: "reasoning" },
    });
    h.notify("item/reasoning/textDelta", {
      threadId: "side_1",
      turnId: "side_turn_1",
      itemId: "side_think_1",
      delta: "The user asked about the parser. I should inspect the last edit.",
    });
    h.notify("item/completed", {
      threadId: "side_1",
      turnId: "side_turn_1",
      item: {
        id: "side_think_1",
        type: "reasoning",
        content: ["The user asked about the parser. I should inspect the last edit."],
      },
    });
    h.notify("item/started", {
      threadId: "side_1",
      turnId: "side_turn_1",
      item: { id: "side_comment_1", type: "agentMessage", phase: "commentary" },
    });
    h.notify("item/agentMessage/delta", {
      threadId: "side_1",
      turnId: "side_turn_1",
      itemId: "side_comment_1",
      phase: "commentary",
      delta: "Checking the last parser commit.",
    });
    h.notify("item/completed", {
      threadId: "side_1",
      turnId: "side_turn_1",
      item: {
        id: "side_comment_1",
        type: "agentMessage",
        phase: "commentary",
        text: "Checking the last parser commit.",
      },
    });

    expect(h.state().sideQuestion).toMatchObject({
      status: "asking",
      answer: "",
    });
    expect(h.state().items).toEqual([]);

    h.notify("item/started", {
      threadId: "side_1",
      turnId: "side_turn_1",
      item: { id: "side_answer_1", type: "agentMessage", phase: "final_answer" },
    });
    h.notify("item/agentMessage/delta", {
      threadId: "side_1",
      turnId: "side_turn_1",
      itemId: "side_answer_1",
      phase: "final_answer",
      delta: "Only the parser changed.",
    });
    h.notify("item/completed", {
      threadId: "side_1",
      turnId: "side_turn_1",
      item: {
        id: "side_answer_1",
        type: "agentMessage",
        phase: "final_answer",
        text: "Only the parser changed.",
      },
    });
    h.notify("turn/completed", {
      threadId: "side_1",
      turn: { id: "side_turn_1", status: "completed", items: [] },
    });

    expect(h.state().sideQuestion).toMatchObject({
      answer: "Only the parser changed.",
      status: "answered",
    });
    expect(h.state().sideQuestion?.answer).not.toContain("inspect the last edit");
    expect(h.state().sideQuestion?.answer).not.toContain("Checking the last parser commit.");
    expect(h.state().items).toEqual([]);
  });

  test("does not treat unphased thinking-then-answer side messages as one blob", async () => {
    const h = harness();
    await h.handshake();

    expect(h.adapter.command?.("/btw what changed?", h.ctx)).toBe("handled");
    h.feed({ jsonrpc: "2.0", id: 4, result: { thread: { id: "side_1" } } });
    await Promise.resolve();
    await Promise.resolve();
    h.feed({ jsonrpc: "2.0", id: 5, result: { turn: { id: "side_turn_1" } } });

    h.notify("item/agentMessage/delta", {
      threadId: "side_1",
      itemId: "side_trace_1",
      delta: "Let me think about the last diff.",
    });
    h.notify("item/completed", {
      threadId: "side_1",
      item: {
        id: "side_trace_1",
        type: "agentMessage",
        text: "Let me think about the last diff.",
      },
    });
    h.notify("item/agentMessage/delta", {
      threadId: "side_1",
      itemId: "side_trace_2",
      delta: "Only the parser changed.",
    });
    h.notify("item/completed", {
      threadId: "side_1",
      item: {
        id: "side_trace_2",
        type: "agentMessage",
        text: "Only the parser changed.",
      },
    });
    h.notify("turn/completed", {
      threadId: "side_1",
      turn: { id: "side_turn_1", status: "completed", items: [] },
    });

    expect(h.state().sideQuestion).toMatchObject({
      answer: "Only the parser changed.",
      status: "answered",
    });
    expect(h.state().sideQuestion?.answer).not.toContain("Let me think");
  });

  test("drops side commentary whose phase arrives only on item completion", async () => {
    const h = harness();
    await h.handshake();

    expect(h.adapter.command?.("/side what changed?", h.ctx)).toBe("handled");
    h.feed({ jsonrpc: "2.0", id: 4, result: { thread: { id: "side_1" } } });
    await Promise.resolve();
    await Promise.resolve();
    h.feed({ jsonrpc: "2.0", id: 5, result: { turn: { id: "side_turn_1" } } });

    h.notify("item/agentMessage/delta", {
      threadId: "side_1",
      itemId: "side_comment_late",
      delta: "Checking the last parser commit.",
    });
    expect(h.state().sideQuestion?.answer).toBe("Checking the last parser commit.");

    h.notify("item/completed", {
      threadId: "side_1",
      item: {
        id: "side_comment_late",
        type: "agentMessage",
        phase: "commentary",
        text: "Checking the last parser commit.",
      },
    });
    expect(h.state().sideQuestion).toMatchObject({
      status: "asking",
      answer: "",
    });

    h.notify("item/agentMessage/delta", {
      threadId: "side_1",
      itemId: "side_answer_late",
      delta: "Only the parser changed.",
    });
    h.notify("item/completed", {
      threadId: "side_1",
      item: {
        id: "side_answer_late",
        type: "agentMessage",
        phase: "final_answer",
        text: "Only the parser changed.",
      },
    });
    h.notify("turn/completed", {
      threadId: "side_1",
      turn: { id: "side_turn_1", status: "completed", items: [] },
    });

    expect(h.state().sideQuestion).toMatchObject({
      answer: "Only the parser changed.",
      status: "answered",
    });
    expect(h.state().sideQuestion?.answer).not.toContain("Checking the last parser commit.");
  });

  test("does not settle a commentary-only side thread as an answer", async () => {
    const h = harness();
    await h.handshake();

    expect(h.adapter.command?.("/side what changed?", h.ctx)).toBe("handled");
    h.feed({ jsonrpc: "2.0", id: 4, result: { thread: { id: "side_1" } } });
    await Promise.resolve();
    await Promise.resolve();
    h.feed({ jsonrpc: "2.0", id: 5, result: { turn: { id: "side_turn_1" } } });

    h.notify("item/agentMessage/delta", {
      threadId: "side_1",
      itemId: "side_comment_only",
      delta: "Still thinking about the parser.",
    });
    h.notify("item/completed", {
      threadId: "side_1",
      item: {
        id: "side_comment_only",
        type: "agentMessage",
        phase: "commentary",
        text: "Still thinking about the parser.",
      },
    });
    h.notify("turn/completed", {
      threadId: "side_1",
      turn: { id: "side_turn_1", status: "completed", items: [] },
    });

    expect(h.state().sideQuestion).toMatchObject({
      status: "error",
      answer: "Codex did not return a side-conversation response.",
    });
    expect(h.state().sideQuestion?.answer).not.toContain("Still thinking");
  });

  test("holds /side and /btw out of the same-turn path until resume hydration finishes", async () => {
    const h = harness();
    await h.handshake();

    const resumed = h.adapter.resume?.("thread_old", h.ctx);
    expect(h.state()).toMatchObject({ status: "working", loadingHistory: true });
    expect(h.adapter.commandAvailableDuringTurn?.("/side what changed?")).toBe(false);
    expect(h.adapter.commandAvailableDuringTurn?.("/btw what changed?")).toBe(false);
    expect(h.adapter.commandAvailableDuringTurn?.("/goal pause")).toBe(true);

    const call = h.sent.find((message) => message.method === "thread/resume") as { id: number };
    h.feed({
      jsonrpc: "2.0",
      id: call.id,
      result: {
        thread: {
          id: "thread_old",
          sessionId: "sess_old",
          status: { type: "idle" },
          turns: [],
        },
        initialTurnsPage: {
          data: [
            {
              id: "turn-old",
              status: "completed",
              itemsView: "full",
              items: [
                {
                  type: "userMessage",
                  id: "user-old",
                  content: [{ type: "text", text: "Inspect the parser" }],
                },
                {
                  type: "agentMessage",
                  id: "answer-old",
                  text: "The parser is compatible.",
                },
              ],
            },
          ],
          nextCursor: null,
        },
      },
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(await resumed).toBe(true);
    expect(h.state()).toMatchObject({ status: "idle", loadingHistory: false });
    expect(h.adapter.commandAvailableDuringTurn?.("/side what changed?")).toBe(true);
    expect(h.adapter.commandAvailableDuringTurn?.("/btw what changed?")).toBe(true);

    expect(h.adapter.command?.("/side what changed?", h.ctx)).toBe("handled");
    expect(h.sent.at(-1)).toMatchObject({
      method: "thread/fork",
      params: expect.objectContaining({ threadId: "thread_old" }),
    });
  });

  test("sets a fresh persistent goal through the Codex control plane", async () => {
    const h = harness();
    await h.handshake();

    expect(h.adapter.command?.("/goal Finish the migration and keep tests green", h.ctx)).toBe(
      "handled-turn",
    );
    expect(h.sent.at(-1)).toMatchObject({
      id: 4,
      method: "thread/goal/clear",
      params: { threadId: "thread_1" },
    });

    h.feed({ jsonrpc: "2.0", id: 4, result: { cleared: false } });
    await Promise.resolve();
    await Promise.resolve();
    expect(h.sent.at(-1)).toMatchObject({
      id: 5,
      method: "thread/goal/set",
      params: {
        threadId: "thread_1",
        objective: "Finish the migration and keep tests green",
        status: "active",
      },
    });

    h.feed({
      jsonrpc: "2.0",
      id: 5,
      result: {
        goal: {
          objective: "Finish the migration and keep tests green",
          status: "active",
          tokenBudget: null,
          tokensUsed: 1200,
          timeUsedSeconds: 7,
        },
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(h.state().items.at(-1)).toMatchObject({
      kind: "notice",
      tone: "info",
      text: "Goal active. Objective: Finish the migration and keep tests green · 1.2k tokens · 7s",
    });
    expect(h.state().goal).toEqual({
      objective: "Finish the migration and keep tests green",
      status: "active",
    });
  });

  test("keeps the goal indicator synchronized with provider notifications", async () => {
    const h = harness();
    await h.handshake();

    h.notify("thread/goal/updated", {
      threadId: "thread_1",
      goal: { objective: "Track the rollout", status: "active" },
    });
    expect(h.state().goal).toEqual({
      objective: "Track the rollout",
      status: "active",
    });

    h.notify("thread/goal/cleared", { threadId: "thread_1" });
    expect(h.state().goal).toBeNull();
  });

  test("distinguishes goal work from goal-only control commands", async () => {
    const h = harness();
    await h.handshake();

    expect(h.adapter.command?.("/goal", h.ctx)).toBe("handled");
    expect(h.adapter.command?.("/goal pause", h.ctx)).toBe("handled");
    expect(h.adapter.command?.("/goal clear", h.ctx)).toBe("handled");
    expect(h.adapter.command?.("/goal resume", h.ctx)).toBe("handled-turn");
    expect(h.adapter.command?.("/goal edit Finish the regression test", h.ctx)).toBe(
      "handled-turn",
    );
  });

  test("views, pauses, resumes, clears, and edits the current goal", async () => {
    const h = harness();
    await h.handshake();

    h.adapter.command?.("/goal", h.ctx);
    expect(h.sent.at(-1)).toMatchObject({
      id: 4,
      method: "thread/goal/get",
      params: { threadId: "thread_1" },
    });
    h.feed({ jsonrpc: "2.0", id: 4, result: { goal: null } });
    await Promise.resolve();
    await Promise.resolve();
    expect(h.state().items.at(-1)).toMatchObject({
      text: "No goal is currently set. Use /goal <objective> to create one.",
    });

    h.adapter.command?.("/goal pause", h.ctx);
    expect(h.sent.at(-1)).toMatchObject({
      id: 5,
      method: "thread/goal/set",
      params: { threadId: "thread_1", status: "paused" },
    });
    h.feed({
      jsonrpc: "2.0",
      id: 5,
      result: { goal: { objective: "Old goal", status: "paused" } },
    });
    await Promise.resolve();
    await Promise.resolve();

    h.adapter.command?.("/goal resume", h.ctx);
    expect(h.sent.at(-1)).toMatchObject({
      id: 6,
      method: "thread/goal/set",
      params: { threadId: "thread_1", status: "active" },
    });
    h.feed({
      jsonrpc: "2.0",
      id: 6,
      result: { goal: { objective: "Old goal", status: "active" } },
    });
    await Promise.resolve();
    await Promise.resolve();

    h.adapter.command?.("/goal edit Revised goal", h.ctx);
    expect(h.sent.at(-1)).toMatchObject({ id: 7, method: "thread/goal/get" });
    h.feed({
      jsonrpc: "2.0",
      id: 7,
      result: { goal: { objective: "Old goal", status: "paused" } },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(h.sent.at(-1)).toMatchObject({
      id: 8,
      method: "thread/goal/set",
      params: { threadId: "thread_1", objective: "Revised goal", status: "paused" },
    });
    h.feed({
      jsonrpc: "2.0",
      id: 8,
      result: { goal: { objective: "Revised goal", status: "paused" } },
    });
    await Promise.resolve();
    await Promise.resolve();

    h.adapter.command?.("/goal clear", h.ctx);
    expect(h.sent.at(-1)).toMatchObject({
      id: 9,
      method: "thread/goal/clear",
      params: { threadId: "thread_1" },
    });
  });

  test("rejects oversized goal objectives before sending an RPC", async () => {
    const h = harness();
    await h.handshake();
    const before = h.sent.length;
    h.adapter.command?.(`/goal ${"x".repeat(4_001)}`, h.ctx);
    expect(h.sent).toHaveLength(before);
    expect(h.state().items.at(-1)).toMatchObject({
      kind: "notice",
      tone: "error",
      text: expect.stringContaining("4,000 characters"),
    });
  });

  test("refuses an unknown command locally instead of paying for a turn", async () => {
    const h = harness();
    await h.handshake();
    h.adapter.command?.("/frobnicate", h.ctx);
    // Nothing went on the wire except the handshake's model/list.
    expect(h.sent.at(-1)).toMatchObject({ method: "model/list" });
    expect(h.state().items.find((item) => item.kind === "notice")).toMatchObject({
      tone: "error",
      text: "Unknown command /frobnicate. Codex knows /model, /effort, /fast, /compact, /goal, /side, and /btw.",
    });
  });

  test("follows a settings change the server announces", async () => {
    const h = harness();
    await h.handshake();
    h.notify("thread/settings/updated", {
      threadId: "thread_1",
      threadSettings: { model: "gpt-5.5", effort: "low", serviceTier: "priority" },
    });
    expect(h.state()).toMatchObject({
      model: "gpt-5.5",
      effort: "low",
      serviceTier: "priority",
    });

    h.notify("thread/settings/updated", {
      threadId: "thread_1",
      threadSettings: { model: "gpt-5.5", effort: "low", serviceTier: null },
    });
    expect(h.state().serviceTier).toBeNull();
  });

  test("streams reasoning and message deltas without repeating the settled text", async () => {
    const h = harness();
    await h.handshake();
    h.notify("item/reasoning/textDelta", { itemId: "r1", delta: "Checking the tests" });
    h.notify("item/completed", { item: { id: "r1", type: "reasoning", content: ["Checking the tests"] } });
    h.notify("item/agentMessage/delta", { itemId: "m1", delta: "All green." });
    h.notify("item/completed", { item: { id: "m1", type: "agentMessage", text: "All green." } });

    const items = h.state().items;
    expect(items.map((item) => item.kind)).toEqual(["thinking", "assistant"]);
    expect(items[0]).toMatchObject({ text: "Checking the tests", streaming: false });
    expect(items[1]).toMatchObject({ text: "All green.", streaming: false });
  });

  test("shows a completed item that never streamed", async () => {
    const h = harness();
    await h.handshake();
    h.notify("item/completed", { item: { id: "m2", type: "agentMessage", text: "Resumed reply." } });
    expect(h.state().items[0]).toMatchObject({ kind: "assistant", text: "Resumed reply." });
  });

  test("tracks a command execution from start to output to exit", async () => {
    const h = harness();
    await h.handshake();
    h.notify("item/started", {
      item: { id: "c1", type: "commandExecution", command: "bun test", cwd: "H:/project", status: "inProgress" },
    });
    h.notify("item/commandExecution/outputDelta", { itemId: "c1", delta: "30 pass\n" });
    h.notify("item/completed", {
      item: { id: "c1", type: "commandExecution", command: "bun test", cwd: "H:/project", status: "completed" },
    });

    expect(h.state().items[0]).toMatchObject({
      kind: "tool",
      tool: "execute",
      title: "bun test",
      command: "bun test",
      status: "done",
      output: "30 pass\n",
    });
  });

  test("normalizes collaboration items into live subagent activity", async () => {
    const h = harness();
    await h.handshake();
    h.notify("item/started", {
      item: {
        id: "sub1",
        type: "collabAgentToolCall",
        tool: "spawnAgent",
        status: "inProgress",
        senderThreadId: "thread_1",
        receiverThreadIds: ["thread_child"],
        prompt: "Inspect the parser tests",
        model: "gpt-5.6-sol",
        reasoningEffort: "high",
        agentsStates: {
          thread_child: { status: "running", message: "Reading tests" },
        },
      },
    });

    expect(h.state().items[0]).toMatchObject({
      kind: "tool",
      tool: "task",
      status: "running",
      title: "Spawned subagent: Inspect the parser tests",
      output: expect.stringContaining("thread_child · running · Reading tests"),
      subagent: {
        label: "Inspect the parser tests",
        threadId: "thread_child",
        model: "gpt-5.6-sol",
        prompt: "Inspect the parser tests",
        activity: "Reading tests",
      },
    });

    h.notify("item/completed", {
      item: {
        id: "sub1",
        type: "collabAgentToolCall",
        tool: "spawnAgent",
        status: "completed",
        senderThreadId: "thread_1",
        receiverThreadIds: ["thread_child"],
        prompt: "Inspect the parser tests",
        model: "gpt-5.6-sol",
        reasoningEffort: "high",
        agentsStates: {
          thread_child: { status: "completed", message: "Found the failing case" },
        },
      },
    });

    expect(h.state().items).toHaveLength(1);
    expect(h.state().items[0]).toMatchObject({
      kind: "tool",
      tool: "task",
      status: "done",
      output: expect.stringContaining("thread_child · completed · Found the failing case"),
      subagent: expect.objectContaining({
        activity: "Found the failing case",
        result: "Found the failing case",
      }),
    });
    const { items } = h.state();
    expect(subagentInteractions(items, subagentsForTurn(items))).toMatchObject([
      { from: "root", to: "sub1", kind: "assignment", text: "Inspect the parser tests" },
      { from: "sub1", to: "root", kind: "result", text: "Found the failing case" },
    ]);
  });

  test("keeps the body of a Codex send when the final frame supplies only routing", async () => {
    const h = harness({}, { completionQuietMs: 0, childPollIntervalMs: 0 });
    await h.handshake();
    h.notify("item/completed", { threadId: "thread_1", item: {
      id: "spawn", type: "subAgentActivity", kind: "started", agentPath: "/root/a",
      agentThreadId: "child", cwd: "H:/worktree",
    } });
    const send = {
      id: "send", type: "collabAgentToolCall", tool: "sendInput",
      senderThreadId: "thread_1", receiverThreadIds: ["child"],
    };
    h.notify("item/started", { item: { ...send, status: "inProgress", prompt: "Add details" } });
    h.notify("item/completed", { item: { ...send, status: "completed" } });
    const { items } = h.state();
    const fleet = subagentsForTurn(items);
    expect(fleet[0].item.subagent).toMatchObject({ cwd: "H:/worktree", agentPath: "/root/a" });
    expect(subagentInteractions(items, fleet)).toMatchObject([
      { from: "root", to: "spawn", kind: "message", text: "Add details" },
    ]);
    await h.adapter.dispose?.(h.ctx);
  });

  test("routes child thread progress into the subagent without polluting the root", async () => {
    const h = harness();
    await h.handshake();
    h.notify("item/started", {
      threadId: "thread_1",
      item: {
        id: "sub-live",
        type: "collabAgentToolCall",
        tool: "spawnAgent",
        status: "inProgress",
        receiverThreadIds: ["thread_child_live"],
        prompt: "Inspect the live event stream",
        agentsStates: {
          thread_child_live: { status: "pendingInit" },
        },
      },
    });

    expect(h.state().items[0]).toMatchObject({
      kind: "tool",
      status: "pending",
      subagent: { activity: "Pending initialization" },
    });

    h.notify("thread/started", {
      thread: {
        id: "thread_child_live",
        parentThreadId: "thread_1",
        agentNickname: "Researcher",
        agentRole: "explorer",
      },
    });
    h.notify("turn/started", {
      threadId: "thread_child_live",
      turn: { id: "child_turn" },
    });
    h.notify("item/reasoning/textDelta", {
      threadId: "thread_child_live",
      turnId: "child_turn",
      itemId: "child_reasoning",
      delta: "Reading the event handlers",
    });

    let root = h.state();
    expect(root.items).toHaveLength(1);
    expect(root.items[0]).toMatchObject({
      kind: "tool",
      status: "running",
      subagent: {
        role: "explorer",
        activity: "Reading the event handlers",
        items: [
          {
            kind: "thinking",
            text: "Reading the event handlers",
            streaming: true,
          },
        ],
      },
    });

    h.notify("item/completed", {
      threadId: "thread_child_live",
      turnId: "child_turn",
      item: {
        id: "child_answer",
        type: "agentMessage",
        text: "The child events are now isolated.",
      },
    });
    h.notify("turn/completed", {
      threadId: "thread_child_live",
      turn: { id: "child_turn" },
    });

    root = h.state();
    expect(root.items).toHaveLength(1);
    expect(root.items[0]).toMatchObject({
      kind: "tool",
      status: "done",
      subagent: {
        activity: "The child events are now isolated.",
        items: expect.arrayContaining([
          expect.objectContaining({
            kind: "assistant",
            text: "The child events are now isolated.",
          }),
        ]),
      },
    });
  });

  test("reduces concurrent child token streams once per shared cadence", async () => {
    let childReductions = 0;
    const h = harness(
      {},
      {
        completionQuietMs: 0,
        childStreamPublishMs: 15,
        childEventReducer: (state, event) => {
          childReductions += 1;
          return applyEvent(state, event);
        },
      },
    );
    await h.handshake();

    const childIds = Array.from({ length: 60 }, (_, index) => "thread_child_" + index);
    childIds.forEach((childThreadId, index) => {
      h.notify("item/started", {
        threadId: "thread_1",
        item: {
          id: `sub-burst-${index}`,
          type: "collabAgentToolCall",
          tool: "spawnAgent",
          status: "inProgress",
          receiverThreadIds: [childThreadId],
          prompt: `Inspect area ${index}`,
          agentsStates: { [childThreadId]: { status: "running" } },
        },
      });
      h.notify("turn/started", {
        threadId: childThreadId,
        turn: { id: `child-turn-${index}` },
      });
    });

    childReductions = 0;
    childIds.forEach((childThreadId, index) => {
      for (let token = 0; token < 120; token += 1) {
        h.notify("item/agentMessage/delta", {
          threadId: childThreadId,
          turnId: `child-turn-${index}`,
          itemId: `child-answer-${index}`,
          delta: String.fromCharCode(97 + index),
        });
      }
    });

    // The old path copied growing strings for all 7,200 token events.
    expect(childReductions).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(childReductions).toBe(childIds.length);

    const { items } = h.state();
    for (const [index, childThreadId] of childIds.entries()) {
      const child = items.find((item) => item.kind === "tool" && item.subagent?.threadId === childThreadId);
      expect(child?.subagent?.items).toContainEqual(
        expect.objectContaining({
          kind: "assistant",
          text: String.fromCharCode(97 + index).repeat(120),
        }),
      );
    }
    await h.adapter.dispose?.(h.ctx, { preserveWork: true });
  });

  test("links a spawn when the child thread id arrives in thread/started", async () => {
    const h = harness();
    await h.handshake();
    h.notify("item/started", {
      threadId: "thread_1",
      item: {
        id: "sub-late-id",
        type: "collabAgentToolCall",
        tool: "spawnAgent",
        status: "inProgress",
        receiverThreadIds: [],
        prompt: "Audit the repository structure",
        agentsStates: {},
      },
    });

    expect(h.state().items[0]).toMatchObject({
      kind: "tool",
      subagent: {
        prompt: "Audit the repository structure",
      },
    });
    expect(h.state().items[0]?.subagent?.threadId).toBeUndefined();

    const discovery = h.sent.findLast((message) => message.method === "thread/list") as {
      id: number;
      params: unknown;
    };
    expect(discovery.params).toMatchObject({ parentThreadId: "thread_1" });

    h.notify("thread/started", {
      thread: {
        id: "thread_child_late",
        parentThreadId: "thread_1",
        preview: "Audit the repository structure",
        agentNickname: "Pauli",
        agentRole: "explorer",
        status: { type: "active" },
      },
    });
    const read = h.sent.findLast((message) => message.method === "thread/read") as {
      id: number;
    };
    h.feed({
      jsonrpc: "2.0",
      id: read.id,
      result: {
        thread: {
          id: "thread_child_late",
          status: { type: "active" },
          turns: [
            {
              id: "child-turn",
              items: [
                {
                  id: "child-commentary",
                  type: "agentMessage",
                  text: "I found the main entrypoints and am checking their dependencies.",
                  phase: "commentary",
                },
                {
                  id: "child-command",
                  type: "commandExecution",
                  command: "rg --files",
                  cwd: "H:/project",
                  status: "completed",
                  aggregatedOutput: "src/index.ts\n",
                },
              ],
            },
          ],
        },
      },
    });
    h.feed({ jsonrpc: "2.0", id: discovery.id, result: { data: [] } });
    await Promise.resolve();
    await Promise.resolve();

    expect(h.state().items[0]).toMatchObject({
      kind: "tool",
      status: "running",
      subagent: {
        threadId: "thread_child_late",
        label: "Pauli",
        role: "explorer",
        items: expect.arrayContaining([
          expect.objectContaining({
            kind: "assistant",
            text: "I found the main entrypoints and am checking their dependencies.",
          }),
          expect.objectContaining({
            kind: "tool",
            title: "rg --files",
            status: "done",
          }),
        ]),
      },
    });
  });

  test("recovers a missed child start from the parent thread listing", async () => {
    const h = harness();
    await h.handshake();
    h.notify("item/started", {
      threadId: "thread_1",
      item: {
        id: "sub-discovered",
        type: "collabAgentToolCall",
        tool: "spawnAgent",
        status: "inProgress",
        receiverThreadIds: [],
        prompt: "Review the data flow",
        agentsStates: {},
      },
    });

    const discovery = h.sent.findLast((message) => message.method === "thread/list") as {
      id: number;
    };
    h.feed({
      jsonrpc: "2.0",
      id: discovery.id,
      result: {
        data: [
          {
            id: "thread_child_discovered",
            parentThreadId: "thread_1",
            preview: "Review the data flow",
            agentNickname: "Dirac",
            agentRole: "explorer",
            status: { type: "active" },
          },
        ],
      },
    });
    await Promise.resolve();
    await Promise.resolve();

    const read = h.sent.findLast((message) => message.method === "thread/read") as {
      id: number;
    };
    h.feed({
      jsonrpc: "2.0",
      id: read.id,
      result: {
        thread: {
          id: "thread_child_discovered",
          status: { type: "active" },
          turns: [
            {
              id: "child-turn",
              items: [
                {
                  id: "child-answer",
                  type: "agentMessage",
                  text: "The request crosses the API boundary twice.",
                },
              ],
            },
          ],
        },
      },
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(h.state().items[0]).toMatchObject({
      subagent: {
        threadId: "thread_child_discovered",
        label: "Dirac",
        items: [
          expect.objectContaining({
            kind: "assistant",
            text: "The request crosses the API boundary twice.",
          }),
        ],
      },
    });
  });

  test("hydrates only a bounded recent page for a child transcript", async () => {
    const h = harness();
    await h.handshake();
    h.notify("item/started", {
      threadId: "thread_1",
      item: {
        id: "sub-bounded-history",
        type: "collabAgentToolCall",
        tool: "spawnAgent",
        status: "inProgress",
        receiverThreadIds: ["thread_child_bounded"],
        prompt: "Inspect a large history",
        agentsStates: { thread_child_bounded: { status: "running" } },
      },
    });

    const read = h.sent.findLast((message) => message.method === "thread/read") as {
      id: number;
      params: unknown;
    };
    expect(read.params).toEqual({ threadId: "thread_child_bounded", includeTurns: false });
    h.feed({
      jsonrpc: "2.0",
      id: read.id,
      result: {
        thread: {
          id: "thread_child_bounded",
          status: { type: "active" },
          turns: [],
        },
      },
    });
    await Promise.resolve();
    await Promise.resolve();

    const page = h.sent.findLast((message) => message.method === "thread/turns/list") as {
      id: number;
      params: unknown;
    };
    expect(page.params).toEqual({
      threadId: "thread_child_bounded",
      limit: 8,
      sortDirection: "desc",
      itemsView: "full",
    });
    h.feed({
      jsonrpc: "2.0",
      id: page.id,
      result: {
        data: [
          {
            id: "newer-turn",
            items: [{ id: "newer-answer", type: "agentMessage", text: "Newer" }],
          },
          {
            id: "older-turn",
            items: [{ id: "older-answer", type: "agentMessage", text: "Older" }],
          },
        ],
        nextCursor: "more-history-exists",
      },
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(h.state().items[0]?.subagent?.items).toEqual([
      expect.objectContaining({ kind: "assistant", text: "Older" }),
      expect.objectContaining({ kind: "assistant", text: "Newer" }),
    ]);
    expect(h.sent.filter((message) => message.method === "thread/turns/list")).toHaveLength(1);
  });

  test("refreshes persisted child messages when the subagent is inspected", async () => {
    const h = harness();
    await h.handshake();
    h.notify("item/started", {
      threadId: "thread_1",
      item: {
        id: "sub-inspected",
        type: "collabAgentToolCall",
        tool: "spawnAgent",
        status: "inProgress",
        receiverThreadIds: ["thread_child_inspected"],
        prompt: "Inspect the parser",
        agentsStates: { thread_child_inspected: { status: "running" } },
      },
    });
    const initialRead = h.sent.findLast((message) => message.method === "thread/read") as {
      id: number;
    };
    h.feed({
      jsonrpc: "2.0",
      id: initialRead.id,
      result: {
        thread: {
          id: "thread_child_inspected",
          status: { type: "active" },
          turns: [],
        },
      },
    });
    await Promise.resolve();
    await Promise.resolve();

    const initialPage = h.sent.findLast(
      (message) => message.method === "thread/turns/list",
    ) as { id: number };
    h.feed({ jsonrpc: "2.0", id: initialPage.id, result: { data: [], nextCursor: null } });
    await Promise.resolve();
    await Promise.resolve();

    const inspection = h.adapter.inspectSubagent?.(
      "sub-inspected",
      "thread_child_inspected",
      h.ctx,
    );
    for (let attempt = 0; attempt < 5; attempt += 1) await Promise.resolve();
    const refreshedRead = h.sent.findLast((message) => message.method === "thread/read") as {
      id: number;
    };
    expect(refreshedRead.id).not.toBe(initialRead.id);
    h.feed({
      jsonrpc: "2.0",
      id: refreshedRead.id,
      result: {
        thread: {
          id: "thread_child_inspected",
          status: { type: "active" },
          turns: [
            {
              id: "child-turn",
              items: [
                {
                  id: "persisted-message",
                  type: "agentMessage",
                  text: "This message was loaded when the panel opened.",
                },
              ],
            },
          ],
        },
      },
    });
    expect(await inspection).toBe(true);

    expect(h.state().items[0]?.subagent?.items).toContainEqual(
      expect.objectContaining({
        kind: "assistant",
        text: "This message was loaded when the panel opened.",
      }),
    );
  });

  test("sends attached images to the ephemeral /side turn", async () => {
    const h = harness();
    await h.handshake();

    expect(h.adapter.commandSupportsImages?.("/side inspect this")).toBe(true);
    expect(h.adapter.command?.("/side inspect this", h.ctx, [image])).toBe("handled");
    expect(h.state().sideQuestion).toMatchObject({
      question: "inspect this",
      images: [image],
      status: "asking",
    });

    h.feed({ jsonrpc: "2.0", id: 4, result: { thread: { id: "side_image" } } });
    await Promise.resolve();
    await Promise.resolve();

    expect(h.sent.at(-1)).toMatchObject({
      method: "turn/start",
      params: {
        threadId: "side_image",
        input: [
          { type: "text", text: "inspect this" },
          { type: "image", url: image.dataUrl },
        ],
      },
    });
  });

  test("publishes a hydrated child transcript atomically", async () => {
    const h = harness();
    await h.handshake();
    h.notify("item/started", {
      threadId: "thread_1",
      item: {
        id: "sub-batched",
        type: "collabAgentToolCall",
        tool: "spawnAgent",
        status: "inProgress",
        receiverThreadIds: ["thread_child_batched"],
        prompt: "Inspect several files",
        agentsStates: { thread_child_batched: { status: "running" } },
      },
    });

    const read = h.sent.findLast((message) => message.method === "thread/read") as {
      id: number;
    };
    const before = h.events.length;
    h.feed({
      jsonrpc: "2.0",
      id: read.id,
      result: {
        thread: {
          id: "thread_child_batched",
          status: { type: "active" },
          turns: [
            {
              id: "child-turn",
              items: [
                { id: "thought", type: "reasoning", summary: ["Checking files"] },
                { id: "cmd", type: "commandExecution", command: "rg --files", status: "completed" },
                { id: "answer", type: "agentMessage", text: "Inspection complete." },
              ],
            },
          ],
        },
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(h.events.length - before).toBe(1);
    expect(h.state().items[0]?.subagent?.items.length).toBe(3);
  });

  test("replaces repeated child snapshots instead of appending them again", async () => {
    const h = harness();
    await h.handshake();
    h.notify("item/started", {
      threadId: "thread_1",
      item: {
        id: "sub-idempotent",
        type: "collabAgentToolCall",
        tool: "spawnAgent",
        status: "inProgress",
        receiverThreadIds: ["thread_child_idempotent"],
        prompt: "Inspect without duplication",
        agentsStates: { thread_child_idempotent: { status: "running" } },
      },
    });

    const snapshot = {
      thread: {
        id: "thread_child_idempotent",
        status: { type: "active" },
        turns: [
          {
            id: "child-turn",
            items: [
              {
                id: "child-user",
                type: "userMessage",
                content: [{ type: "text", text: "Check the parser" }],
              },
              { id: "child-answer", type: "agentMessage", text: "Parser checked." },
            ],
          },
        ],
      },
    };

    const firstRead = h.sent.findLast((message) => message.method === "thread/read") as {
      id: number;
    };
    h.feed({ jsonrpc: "2.0", id: firstRead.id, result: snapshot });
    await Promise.resolve();
    await Promise.resolve();

    const refresh = h.adapter.inspectSubagent?.(
      "sub-idempotent",
      "thread_child_idempotent",
      h.ctx,
    );
    for (let attempt = 0; attempt < 5; attempt += 1) await Promise.resolve();
    const secondRead = h.sent.findLast((message) => message.method === "thread/read") as {
      id: number;
    };
    h.feed({ jsonrpc: "2.0", id: secondRead.id, result: snapshot });
    expect(await refresh).toBe(true);

    const childItems = h.state().items[0]?.subagent?.items ?? [];
    expect(childItems).toHaveLength(2);
    expect(childItems.filter((item) => item.kind === "user")).toHaveLength(1);
    expect(childItems.filter((item) => item.kind === "assistant")).toHaveLength(1);
    expect(childItems.find((item) => item.kind === "assistant")).toMatchObject({
      text: "Parser checked.",
    });
  });

  test("does not regress a completed child to a stale active snapshot", async () => {
    const h = harness();
    await h.handshake();
    h.notify("item/completed", {
      threadId: "thread_1",
      item: {
        id: "sub-stale-status",
        type: "collabAgentToolCall",
        tool: "spawnAgent",
        status: "completed",
        receiverThreadIds: ["thread_child_stale"],
        prompt: "Inspect status ordering",
        agentsStates: { thread_child_stale: { status: "completed" } },
      },
    });

    const read = h.sent.findLast((message) => message.method === "thread/read") as {
      id: number;
    };
    h.feed({
      jsonrpc: "2.0",
      id: read.id,
      result: {
        thread: {
          id: "thread_child_stale",
          status: { type: "active" },
          turns: [],
        },
      },
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(h.state().items[0]).toMatchObject({
      status: "done",
      subagent: { activity: "Delegated work completed" },
    });
  });

  test("does not register the root participant as its own subagent", async () => {
    const h = harness();
    await h.handshake();

    h.notify("item/started", {
      threadId: "thread_1",
      item: {
        id: "root-collab-activity",
        type: "subAgentActivity",
        kind: "interacted",
        agentThreadId: "thread_1",
        agentPath: "/root",
      },
    });

    expect(h.state().items).toHaveLength(0);
    expect(h.sent.filter((message) => message.method === "thread/read")).toHaveLength(0);
  });

  test("replaces a subagent path with its nickname without requiring inspection", async () => {
    const h = harness();
    await h.handshake();

    h.notify("item/started", {
      threadId: "thread_1",
      item: {
        id: "sub-path-only",
        type: "subAgentActivity",
        kind: "started",
        agentThreadId: "thread_child_named",
        agentPath: "/root/algorithm_research",
      },
    });

    expect(h.state().items[0]).toMatchObject({
      kind: "tool",
      status: "running",
      subagent: {
        label: "/root/algorithm_research",
        threadId: "thread_child_named",
      },
    });

    const read = h.sent.findLast((message) => message.method === "thread/read") as {
      id: number;
    };
    h.feed({
      jsonrpc: "2.0",
      id: read.id,
      result: {
        thread: {
          id: "thread_child_named",
          agentNickname: "Pauli",
          agentRole: "explorer",
          status: { type: "active" },
          turns: [],
        },
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    const page = h.sent.findLast((message) => message.method === "thread/turns/list") as {
      id: number;
    };
    h.feed({ jsonrpc: "2.0", id: page.id, result: { data: [], nextCursor: null } });
    await Promise.resolve();
    await Promise.resolve();

    expect(h.state().items).toHaveLength(1);
    expect(h.state().items[0]).toMatchObject({
      kind: "tool",
      status: "running",
      subagent: {
        label: "Pauli",
        role: "explorer",
        threadId: "thread_child_named",
      },
    });
  });

  test("keeps streamed item ids isolated between parent and child threads", async () => {
    const h = harness();
    await h.handshake();
    h.notify("item/agentMessage/delta", {
      threadId: "thread_1",
      itemId: "shared-message-id",
      delta: "Parent message.",
    });
    h.notify("item/completed", {
      threadId: "thread_1",
      item: { id: "shared-message-id", type: "agentMessage", text: "Parent message." },
    });
    h.notify("item/started", {
      threadId: "thread_1",
      item: {
        id: "sub-shared-id",
        type: "collabAgentToolCall",
        tool: "spawnAgent",
        status: "inProgress",
        receiverThreadIds: ["thread_child_shared"],
        prompt: "Inspect shared ids",
        agentsStates: { thread_child_shared: { status: "running" } },
      },
    });

    const read = h.sent.findLast((message) => message.method === "thread/read") as {
      id: number;
    };
    h.feed({
      jsonrpc: "2.0",
      id: read.id,
      result: {
        thread: {
          id: "thread_child_shared",
          status: { type: "active" },
          turns: [
            {
              id: "child-turn",
              items: [
                {
                  id: "shared-message-id",
                  type: "agentMessage",
                  text: "Child message with the same provider item id.",
                },
              ],
            },
          ],
        },
      },
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(h.state().items[1]?.subagent?.items).toContainEqual(
      expect.objectContaining({
        kind: "assistant",
        text: "Child message with the same provider item id.",
      }),
    );
  });

  test("starts a direct follow-up turn in a completed child thread", async () => {
    const h = harness();
    await h.handshake();
    h.notify("item/completed", {
      threadId: "thread_1",
      item: {
        id: "sub-direct",
        type: "collabAgentToolCall",
        tool: "spawnAgent",
        status: "completed",
        receiverThreadIds: ["thread_child_direct"],
        prompt: "Inspect the parser",
        agentsStates: { thread_child_direct: { status: "completed" } },
      },
    });

    const pending = h.adapter.promptSubagent?.(
      "thread_child_direct",
      { text: "Now check the serializer", images: [] },
      h.ctx,
    );
    const call = h.sent.at(-1) as { id: number; method: string; params: unknown };
    expect(call).toMatchObject({
      method: "turn/start",
      params: {
        threadId: "thread_child_direct",
        input: [{ type: "text", text: "Now check the serializer" }],
      },
    });
    h.feed({ jsonrpc: "2.0", id: call.id, result: { turn: { id: "direct-turn" } } });
    expect(await pending).toBe(true);
    expect(h.state().items[0]).toMatchObject({
      subagent: {
        items: expect.arrayContaining([
          expect.objectContaining({ kind: "user", text: "Now check the serializer" }),
        ]),
      },
    });
  });

  test("steers a child turn that is already running", async () => {
    const h = harness();
    await h.handshake();
    h.notify("item/started", {
      threadId: "thread_1",
      item: {
        id: "sub-steer",
        type: "collabAgentToolCall",
        tool: "spawnAgent",
        status: "inProgress",
        receiverThreadIds: ["thread_child_steer"],
        prompt: "Inspect the parser",
        agentsStates: { thread_child_steer: { status: "running" } },
      },
    });
    h.notify("turn/started", {
      threadId: "thread_child_steer",
      turn: { id: "child-active-turn" },
    });

    const pending = h.adapter.promptSubagent?.(
      "thread_child_steer",
      { text: "Focus on Windows paths", images: [] },
      h.ctx,
    );
    const call = h.sent.at(-1) as { id: number; method: string; params: unknown };
    expect(call).toMatchObject({
      method: "turn/steer",
      params: {
        threadId: "thread_child_steer",
        expectedTurnId: "child-active-turn",
        input: [{ type: "text", text: "Focus on Windows paths" }],
      },
    });
    h.feed({ jsonrpc: "2.0", id: call.id, result: {} });
    expect(await pending).toBe(true);
  });

  test("steers an active child after hydration missed its turn-start event", async () => {
    const h = harness();
    await h.handshake();
    h.notify("item/completed", {
      threadId: "thread_1",
      item: {
        id: "sub-hydrated-steer",
        type: "collabAgentToolCall",
        tool: "spawnAgent",
        status: "completed",
        receiverThreadIds: ["thread_child_hydrated"],
        prompt: "Inspect the parser",
        agentsStates: { thread_child_hydrated: { status: "running" } },
      },
    });
    const readCall = h.sent.at(-1) as { id: number; method: string };
    expect(readCall.method).toBe("thread/read");
    h.feed({
      jsonrpc: "2.0",
      id: readCall.id,
      result: {
        thread: {
          id: "thread_child_hydrated",
          status: { type: "active" },
          turns: [{ id: "hydrated-active-turn", items: [] }],
        },
      },
    });
    await Promise.resolve();
    await Promise.resolve();

    const pending = h.adapter.promptSubagent?.(
      "thread_child_hydrated",
      { text: "Focus on Windows paths", images: [] },
      h.ctx,
    );
    const steerCall = h.sent.at(-1) as { id: number; method: string; params: unknown };
    expect(steerCall).toMatchObject({
      method: "turn/steer",
      params: {
        threadId: "thread_child_hydrated",
        expectedTurnId: "hydrated-active-turn",
      },
    });
    h.feed({ jsonrpc: "2.0", id: steerCall.id, result: {} });
    expect(await pending).toBe(true);
  });

  test("keeps collaboration control operations out of the subagent fleet", async () => {
    const h = harness();
    await h.handshake();
    h.notify("item/completed", {
      threadId: "thread_1",
      item: {
        id: "wait-1",
        type: "collabAgentToolCall",
        tool: "wait",
        status: "completed",
        receiverThreadIds: ["thread_child"],
      },
    });

    expect(h.state().items[0]).toMatchObject({
      kind: "tool",
      tool: "other",
      title: "Waiting for subagents",
    });
    expect(h.state().items[0]).not.toHaveProperty("subagent");
  });

  test("counts a unified patch into insertions and deletions", async () => {
    const h = harness();
    await h.handshake();
    h.notify("item/fileChange/patchUpdated", {
      itemId: "f1",
      changes: [
        {
          path: "src/app.ts",
          kind: { type: "update" },
          diff: "--- a/src/app.ts\n+++ b/src/app.ts\n@@\n-const a = 1;\n+const a = 2;\n+const b = 3;\n",
        },
      ],
    });

    const tool = h.state().items[0];
    expect(tool.kind === "tool" && tool.changes[0]).toMatchObject({
      path: "src/app.ts",
      insertions: 2,
      deletions: 1,
    });
  });

  test("treats an added file body as a new file, not a context-only patch", async () => {
    const h = harness();
    await h.handshake();
    h.notify("item/fileChange/patchUpdated", {
      itemId: "f-add",
      changes: [
        {
          path: "src/new.ts",
          kind: { type: "add" },
          diff: "export const n = 1;\nexport const m = 2;",
        },
      ],
    });

    const tool = h.state().items[0];
    expect(tool.kind === "tool" && tool.changes[0]).toMatchObject({
      path: "src/new.ts",
      before: null,
      after: "export const n = 1;\nexport const m = 2;",
      diff: null,
      insertions: 2,
      deletions: 0,
    });
  });

  test("treats a deleted file body as a full-file removal", async () => {
    const h = harness();
    await h.handshake();
    h.notify("item/fileChange/patchUpdated", {
      itemId: "f-del",
      changes: [
        {
          path: "src/gone.ts",
          kind: { type: "delete" },
          diff: "old\nfile",
        },
      ],
    });

    const tool = h.state().items[0];
    expect(tool.kind === "tool" && tool.changes[0]).toMatchObject({
      path: "src/gone.ts",
      before: "old\nfile",
      after: null,
      diff: null,
      insertions: 0,
      deletions: 2,
    });
  });

  test("turns the plan notification into a checklist", async () => {
    const h = harness();
    await h.handshake();
    h.notify("turn/plan/updated", {
      threadId: "thread_1",
      turnId: "turn_1",
      plan: [
        { step: "Read the failing test", status: "completed" },
        { step: "Fix the bug", status: "inProgress" },
      ],
    });

    const plan = h.state().items.find((item) => item.kind === "plan");
    expect(plan?.kind === "plan" && plan.planType).toBe("tasks");
    expect(plan?.kind === "plan" && plan.steps).toEqual([
      { text: "Read the failing test", status: "done" },
      { text: "Fix the bug", status: "running" },
    ]);
  });

  test("counts cached input once and uses the last request for context occupancy", async () => {
    const h = harness();
    await h.handshake();
    h.notify("thread/tokenUsage/updated", {
      threadId: "thread_1",
      turnId: "turn_1",
      tokenUsage: {
        modelContextWindow: 1000,
        last: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 5, reasoningOutputTokens: 0, totalTokens: 15 },
        total: { inputTokens: 250, cachedInputTokens: 150, outputTokens: 50, reasoningOutputTokens: 20, totalTokens: 300 },
      },
    });

    expect(h.state().usage).toMatchObject({
      inputTokens: 250,
      outputTokens: 50,
      contextUsed: 0.015,
    });
  });

  test("repeated usage snapshots replace totals and missing request usage leaves context unknown", async () => {
    const h = harness();
    await h.handshake();
    const tokenUsage = {
      modelContextWindow: 1000,
      last: { inputTokens: 250, cachedInputTokens: 150, outputTokens: 50, totalTokens: 300 },
      total: { inputTokens: 2500, cachedInputTokens: 1500, outputTokens: 500, totalTokens: 3000 },
    };
    for (let i = 0; i < 2; i++) {
      h.notify("thread/tokenUsage/updated", { threadId: "thread_1", tokenUsage });
    }
    expect(h.state().usage).toMatchObject({ inputTokens: 2500, outputTokens: 500, contextUsed: 0.3 });
    h.notify("thread/tokenUsage/updated", {
      threadId: "thread_1",
      tokenUsage: { total: tokenUsage.total, modelContextWindow: 1000 },
    });
    expect(h.state().usage).toMatchObject({ inputTokens: 2500, outputTokens: 500, contextUsed: null });
  });

  test("asks before running a command, and forwards the decision", async () => {
    const h = harness();
    await h.handshake();
    h.feed({
      jsonrpc: "2.0",
      id: 42,
      method: "item/commandExecution/requestApproval",
      params: { itemId: "c9", command: "rm -rf build", reason: "outside the sandbox", threadId: "thread_1", turnId: "turn_1", startedAtMs: 0 },
    });

    const permission = h.state().permission;
    expect(h.state().status).toBe("waiting");
    expect(permission).toMatchObject({ command: "rm -rf build", detail: "outside the sandbox" });

    h.adapter.respond(permission!.id, "acceptForSession", h.ctx);
    expect(h.sent.at(-1)).toMatchObject({ id: 42, result: { decision: "acceptForSession" } });
    expect(h.state().permission).toBeNull();
  });

  test("ends the turn, surfacing a turn error as a notice", async () => {
    const h = harness();
    await h.handshake();
    h.notify("turn/started", { threadId: "thread_1", turn: { id: "turn_1", status: "inProgress", items: [] } });
    expect(h.state().status).toBe("working");

    h.notify("turn/completed", {
      threadId: "thread_1",
      turn: { id: "turn_1", status: "failed", items: [], error: { message: "rate limited" } },
    });
    const state = h.state();
    expect(state.status).toBe("idle");
    expect(state.items.find((item) => item.kind === "notice")).toMatchObject({
      tone: "error",
      text: "rate limited",
    });
  });

  test("accepts completion when the turn/start response is the only source of the turn id", async () => {
    const h = harness();
    await h.handshake();
    h.adapter.prompt({ text: "finish the build", images: [] }, h.ctx);
    const start = h.sent.at(-1) as { id: number };

    // Some app-server schedules can answer the RPC without delivering the
    // matching turn/started notification to this client first.
    h.feed({
      jsonrpc: "2.0",
      id: start.id,
      result: { turn: { id: "turn_from_response", status: "inProgress", items: [] } },
    });
    await Promise.resolve();
    await Promise.resolve();
    h.notify("turn/completed", {
      threadId: "thread_1",
      turn: { id: "turn_from_response", status: "completed", items: [] },
    });

    expect(h.state().status).toBe("idle");
    expect(h.events.filter((event) => event.type === "turn-end")).toHaveLength(1);
  });

  test("accepts a fast root completion before the turn/start response arrives", async () => {
    const h = harness();
    await h.handshake();
    h.adapter.prompt({ text: "quick check", images: [] }, h.ctx);
    const start = h.sent.at(-1) as { id: number };

    h.notify("turn/completed", {
      threadId: "thread_1",
      turn: { id: "turn_fast", status: "completed", items: [] },
    });
    expect(h.state().status).toBe("idle");

    // A late response must not resurrect the already completed turn as an
    // interrupt target or leave the adapter working again.
    h.feed({
      jsonrpc: "2.0",
      id: start.id,
      result: { turn: { id: "turn_fast", status: "completed", items: [] } },
    });
    await Promise.resolve();
    await Promise.resolve();
    const sentBeforeInterrupt = h.sent.length;
    h.adapter.interrupt(h.ctx);
    expect(h.sent).toHaveLength(sentBeforeInterrupt);
    expect(h.state().status).toBe("idle");
  });

  test("waits through Codex auto-continuations and ends only after final quiet", async () => {
    const h = harness({}, { completionQuietMs: 20 });
    await h.handshake();
    h.adapter.prompt({ text: "finish the entire goal", images: [] }, h.ctx);
    h.notify("turn/started", {
      threadId: "thread_1",
      turn: { id: "goal_turn_1", status: "inProgress", items: [] },
    });
    h.notify("turn/completed", {
      threadId: "thread_1",
      turn: { id: "goal_turn_1", status: "completed", items: [] },
    });

    expect(h.state().status).toBe("working");
    h.notify("turn/started", {
      threadId: "thread_1",
      turn: { id: "goal_turn_2", status: "inProgress", items: [] },
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(h.events.filter((event) => event.type === "turn-end")).toHaveLength(0);
    expect(h.state().status).toBe("working");

    h.notify("turn/completed", {
      threadId: "thread_1",
      turn: { id: "goal_turn_2", status: "completed", items: [] },
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(h.events.filter((event) => event.type === "turn-end")).toHaveLength(1);
    expect(h.state().status).toBe("idle");
  });

  test("uses root thread idle as a completion fallback without double-ending", async () => {
    const h = harness();
    await h.handshake();
    h.adapter.prompt({ text: "run the audit", images: [] }, h.ctx);
    h.notify("turn/started", {
      threadId: "thread_1",
      turn: { id: "turn_audit", status: "inProgress", items: [] },
    });

    h.notify("thread/status/changed", {
      threadId: "thread_1",
      status: { type: "idle" },
    });
    expect(h.state().status).toBe("idle");

    h.notify("turn/completed", {
      threadId: "thread_1",
      turn: { id: "late_duplicate", status: "completed", items: [] },
    });
    expect(h.events.filter((event) => event.type === "turn-end")).toHaveLength(1);
  });

  test("keeps a queued follow-up working when terminal frames from the previous turn arrive late", async () => {
    const h = harness();
    await h.handshake();
    h.adapter.prompt({ text: "first task", images: [] }, h.ctx);
    h.notify("turn/started", {
      threadId: "thread_1",
      turn: { id: "turn_first", status: "inProgress", items: [] },
    });
    h.notify("turn/completed", {
      threadId: "thread_1",
      turn: { id: "turn_first", status: "completed", items: [] },
    });
    expect(h.state().status).toBe("idle");

    // This is the message the session releases from its local follow-up queue.
    h.adapter.prompt({ text: "queued follow-up", images: [] }, h.ctx);
    expect(h.state().status).toBe("working");

    // App-server can drain these old terminal frames after turn/start for the
    // follow-up was already written. None may end or pollute the new turn.
    h.notify("item/completed", {
      threadId: "thread_1",
      turnId: "turn_first",
      item: {
        id: "late_first_answer",
        type: "agentMessage",
        phase: "final_answer",
        text: "Late duplicate answer.",
      },
    });
    h.notify("turn/completed", {
      threadId: "thread_1",
      turn: { id: "turn_first", status: "completed", items: [] },
    });
    h.notify("thread/status/changed", {
      threadId: "thread_1",
      status: { type: "idle" },
    });

    expect(h.state().status).toBe("working");
    expect(h.events.filter((event) => event.type === "turn-end")).toHaveLength(1);
    expect(
      h.state().items.some(
        (item) => item.kind === "assistant" && item.text === "Late duplicate answer.",
      ),
    ).toBe(false);

    h.notify("turn/started", {
      threadId: "thread_1",
      turn: { id: "turn_followup", status: "inProgress", items: [] },
    });
    h.notify("turn/completed", {
      threadId: "thread_1",
      turn: { id: "turn_followup", status: "completed", items: [] },
    });

    expect(h.state().status).toBe("idle");
    expect(h.events.filter((event) => event.type === "turn-end")).toHaveLength(2);
  });

  test.each([true, false])("keeps question responses streaming when the final message arrives first: %s", async (finalFirst) => {
    const h = harness({}, { completionQuietMs: 10 });
    await h.handshake();
    h.adapter.prompt({ text: "Ask before continuing", images: [] }, h.ctx);
    h.notify("turn/started", {
      threadId: "thread_1",
      turn: { id: "turn_question", status: "inProgress", items: [] },
    });
    const final = () => h.notify("item/completed", {
      threadId: "thread_1", turnId: "turn_question",
      item: { id: "question_intro", type: "agentMessage", phase: "final_answer", text: "Which approach?" },
    });
    if (finalFirst) final();
    h.feed({
      jsonrpc: "2.0", id: "input_1", method: "item/tool/requestUserInput",
      params: { threadId: "thread_1", turnId: "turn_question", questions: [
        { id: "approach", header: "Approach", question: "Which approach?", options: [] },
      ] },
    });
    if (!finalFirst) final();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(h.state().permission?.id).toBe("question-input_1");
    expect(h.events.filter((event) => event.type === "turn-end")).toHaveLength(0);
    h.adapter.answer?.("question-input_1", [{ questionId: "approach", labels: [], custom: "Continue" }], h.ctx);
    expect(h.sent.at(-1)).toMatchObject({ id: "input_1", result: { answers: { approach: { answers: ["Continue"] } } } });
    h.notify("item/agentMessage/delta", {
      threadId: "thread_1", turnId: "turn_question", itemId: "continued", delta: "Applying your choice.",
    });
    h.notify("item/started", {
      threadId: "thread_1", turnId: "turn_question",
      item: { id: "cmd_after_question", type: "commandExecution", command: "bun test", status: "inProgress" },
    });
    expect(h.state().status).toBe("working");
    expect(h.state().permission).toBeNull();
    expect(h.state().items).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "assistant", text: "Applying your choice." }),
      expect.objectContaining({ kind: "tool", status: "running" }),
    ]));
    h.notify("turn/completed", { threadId: "thread_1", turn: { id: "turn_question", status: "completed" } });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(h.state().status).toBe("idle");
    expect(h.events.filter((event) => event.type === "turn-end")).toHaveLength(1);
  });

  test.each(["accept", "acceptForSession", "decline"])("answers permissions requests with the selected grant: %s", async (choice) => {
    const h = harness();
    await h.handshake();
    const permissions = { network: { enabled: true }, fileSystem: { read: ["H:/shared"], entries: [{ access: "deny", path: { type: "glob_pattern", pattern: "**/.aws/**" } }] } };
    h.feed({ id: "access-1", method: "item/permissions/requestApproval", params: { threadId: "thread_1", reason: "Run the preview", permissions } });
    expect(h.state().permission?.detail).toContain("**/.aws/**");
    h.adapter.respond(h.state().permission!.id, choice, h.ctx);
    expect(h.sent.at(-1)).toMatchObject({ id: "access-1", result: {
      permissions: choice === "decline" ? {} : permissions,
      scope: choice === "acceptForSession" ? "session" : "turn",
    } });
  });

  test("ignores authentication errors from another client's thread", async () => {
    const h = harness();
    await h.handshake();
    h.notify("error", { threadId: "foreign-thread", error: { message: "401 Unauthorized" } });
    expect(h.state().authenticationRequired).toBe(false);
    expect(h.state().status).toBe("idle");
  });

  test("keeps steering available while a native account reload is deferred", async () => {
    const h = harness({}, { completionQuietMs: 0, authPollIntervalMs: 10 });
    h.ctx.syncAccount = async () => "deferred";
    await h.handshake();
    h.adapter.prompt({ text: "Work on this", images: [] }, h.ctx);
    h.notify("turn/started", { threadId: "thread_1", turn: { id: "active_turn", status: "inProgress" } });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(h.state().authenticationRequired).toBe(false);
    expect(h.state().status).toBe("working");
    const steer = h.adapter.steer!({ text: "Change direction", images: [] }, h.ctx);
    const request = h.sent.findLast((frame) => frame.method === "turn/steer")!;
    expect(request).toMatchObject({ params: { expectedTurnId: "active_turn" } });
    h.feed({ id: request.id, result: { turnId: "active_turn" } });
    expect(await steer).toBe(true);
    expect(h.state().items.filter((item) => item.kind === "notice" && item.text.includes("shared service will reload"))).toHaveLength(1);
    expect(h.state().items.some((item) => item.kind === "notice" && item.text.includes("signed out"))).toBe(false);
    await h.adapter.dispose?.(h.ctx);
  });

  test("does not synchronize native OpenAI credentials for a proxy provider", async () => {
    const h = harness({}, { completionQuietMs: 0, authPollIntervalMs: 10 });
    let syncCalls = 0;
    h.ctx.syncAccount = async () => { syncCalls += 1; return "deferred"; };
    await h.handshake({}, { account: null, requiresOpenaiAuth: false });
    await new Promise((resolve) => setTimeout(resolve, 25));
    h.feed({ id: "duckweed-account-sync", result: { account: null, requiresOpenaiAuth: false } });
    await Promise.resolve(); await Promise.resolve();
    expect(syncCalls).toBe(0);
    expect(h.state().authenticationRequired).toBe(false);
    h.adapter.prompt({ text: "Use the proxy", images: [] }, h.ctx);
    expect(h.sent.at(-1)).toMatchObject({ method: "turn/start" });
    expect(h.state().items.some((item) => item.kind === "notice" && /signed out|account changed/.test(item.text))).toBe(false);
    await h.adapter.dispose?.(h.ctx);
  });

  test("does not treat a rejected credential as an external logout", async () => {
    const h = harness({}, { completionQuietMs: 0, authPollIntervalMs: 10 });
    const signedIn: boolean[] = [];
    h.ctx.syncAccount = async (value) => { signedIn.push(value); return "unchanged"; };
    await h.handshake();
    h.notify("error", { threadId: "thread_1", error: { message: "401 Unauthorized" } });
    await new Promise((resolve) => setTimeout(resolve, 25));
    h.feed({ id: "duckweed-account-sync", result: { account: { type: "chatgpt" }, requiresOpenaiAuth: true } });
    await Promise.resolve(); await Promise.resolve();
    expect(signedIn).toEqual([true]);
    expect(h.state().authenticationRequired).toBe(true);
    await h.adapter.dispose?.(h.ctx);
  });

  test("daemon jobs in a child block suspension and keep the right owner when ids overlap", async () => {
    const h = harness();
    await h.handshake();
    h.notify("item/started", { threadId: "thread_1", item: {
      id: "child-activity", type: "subAgentActivity", kind: "started",
      agentThreadId: "child", agentPath: "/root/reviewer",
    } });
    const probe = h.adapter.hasBackgroundTerminals!(h.ctx);
    const overlapping = h.adapter.hasBackgroundTerminals!(h.ctx);
    expect(h.sent.filter(msg => msg.method === "thread/backgroundTerminals/list")).toHaveLength(2);
    const requests = () => h.sent.filter(msg => msg.method === "thread/backgroundTerminals/list").slice(-2);
    const ids = requests().map(msg => msg.params.threadId);
    expect(ids).toEqual(["thread_1", "child"]);
    for (const msg of requests()) {
      h.feed({ id: msg.id, result: { data: msg.params.threadId === "child" ? [{ processId: "build" }] : [] } });
    }
    expect(await probe).toBeTrue();
    expect(await overlapping).toBeTrue();
    const reading = h.adapter.refreshTasks!(h.ctx);
    for (const msg of requests()) h.feed({ id: msg.id, result: { data: [{ processId: "build" }] } });
    const tasks = await reading;
    expect(tasks).toHaveLength(2);
    expect(tasks[0].id).not.toBe(tasks[1].id);
    const stopping = h.adapter.stopTask!(tasks[1].id, h.ctx);
    const stop = h.sent.at(-1)!;
    expect(stop).toMatchObject({ method: "thread/backgroundTerminals/terminate", params: { threadId: "child", processId: "build" } });
    h.feed({ id: stop.id, result: {} });
    expect(await stopping).toBeTrue();
    await h.adapter.dispose?.(h.ctx, { preserveWork: true });
  });

  test("reports daemon-owned terminal PIDs for local preview discovery", async () => {
    const h = harness({}, { completionQuietMs: 0, authPollIntervalMs: 10 });
    const roots: number[][] = [];
    h.ctx.runtimeProcesses = async (pids) => { roots.push(pids); };
    await h.handshake();
    await new Promise((resolve) => setTimeout(resolve, 25));
    const request = h.sent.findLast((frame) => frame.method === "thread/backgroundTerminals/list")!;
    h.feed({ id: request.id, result: { data: [{ osPid: 123 }, { osPid: 123 }, { osPid: null }, { osPid: -1 }], nextCursor: null } });
    await Promise.resolve(); await Promise.resolve();
    expect(roots).toEqual([[123]]);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(h.state().runtimeTasks).toMatchObject([{ kind: "terminal", status: "running" }]);
    await new Promise(resolve => setTimeout(resolve, 25));
    const second = h.sent.findLast(frame => frame.method === "thread/backgroundTerminals/list")!;
    expect(second.id).not.toBe(request.id);
    h.feed({ id: second.id, result: { data: [], nextCursor: null } });
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(h.state().runtimeTasks).toEqual([]);
    await h.adapter.dispose?.(h.ctx);
  });

  test("does not call a child complete when its metadata omits status", async () => {
    const h = harness();
    await h.handshake();
    h.notify("item/completed", {
      threadId: "thread_1",
      item: {
        id: "sub-no-status",
        type: "collabAgentToolCall",
        tool: "spawnAgent",
        status: "completed",
        receiverThreadIds: ["thread_child_no_status"],
        prompt: "Inspect the renderer",
      },
    });
    const read = h.sent.findLast((message) => message.method === "thread/read") as { id: number };
    h.feed({
      jsonrpc: "2.0",
      id: read.id,
      result: { thread: { id: "thread_child_no_status", turns: [{ id: "turn-child", items: [] }] } },
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(h.state().items[0]).toMatchObject({ kind: "tool", status: "pending" });
  });

  test("keeps an interacting child running until a terminal activity arrives", async () => {
    const h = harness();
    await h.handshake();
    h.notify("item/started", {
      threadId: "thread_1",
      item: {
        id: "child-activity",
        type: "subAgentActivity",
        kind: "started",
        agentThreadId: "thread_child_activity",
        agentPath: "/root/artist",
      },
    });
    h.notify("item/completed", {
      threadId: "thread_1",
      item: {
        id: "child-activity",
        type: "subAgentActivity",
        kind: "interacted",
        agentThreadId: "thread_child_activity",
        agentPath: "/root/artist",
      },
    });
    expect(h.state().items[0]).toMatchObject({ kind: "tool", status: "running" });

    h.notify("item/completed", {
      threadId: "thread_1",
      item: {
        id: "child-activity",
        type: "subAgentActivity",
        kind: "completed",
        agentThreadId: "thread_child_activity",
        agentPath: "/root/artist",
      },
    });
    expect(h.state().items[0]).toMatchObject({ kind: "tool", status: "done" });
  });

  test("waits for provider completion after a final-answer item", async () => {
    const h = harness({}, { completionQuietMs: 10 });
    await h.handshake();
    h.adapter.prompt({ text: "finish visibly", images: [] }, h.ctx);
    h.notify("turn/started", {
      threadId: "thread_1",
      turn: { id: "turn_visible", status: "inProgress", items: [] },
    });
    h.notify("item/completed", {
      threadId: "thread_1",
      turnId: "turn_visible",
      item: {
        id: "progress_visible",
        type: "agentMessage",
        phase: "commentary",
        text: "Still checking.",
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.state().status).toBe("working");

    h.notify("item/completed", {
      threadId: "thread_1",
      turnId: "turn_visible",
      item: {
        id: "answer_visible",
        type: "agentMessage",
        phase: "final_answer",
        text: "Everything is complete.",
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(h.state().status).toBe("working");
    expect(h.events.filter((event) => event.type === "turn-end")).toHaveLength(0);
    h.notify("thread/status/changed", {
      threadId: "thread_1",
      status: { type: "idle" },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.state().status).toBe("idle");
    expect(h.events.filter((event) => event.type === "turn-end")).toHaveLength(1);
  });

  test.each(["async", undefined])("keeps background work and replies streaming after a question with delivery %s", async (delivery) => {
    const h = harness({}, { completionQuietMs: 10 });
    await h.handshake();
    h.adapter.prompt({ text: "Update the website", images: [] }, h.ctx);
    h.notify("turn/started", {
      threadId: "thread_1", turn: { id: "background", status: "inProgress" },
    });
    // request_user_input_async is an agentMessage, not a blocking server
    // request. Its final_answer phase does not end the provider turn.
    h.notify("item/completed", {
      threadId: "thread_1", turnId: "background",
      item: {
        id: "asset_question", type: "agentMessage", phase: "final_answer", delivery,
        text: "Where are the reference images?",
        questions: [{ title: "Where are the reference images?" }],
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(h.state().status).toBe("working");
    expect(h.events.filter((event) => event.type === "turn-end")).toHaveLength(0);
    h.notify("item/started", {
      threadId: "thread_1", turnId: "background",
      item: { id: "research", type: "commandExecution", command: "rg --files", status: "inProgress" },
    });
    expect(h.state().items).toContainEqual(expect.objectContaining({ kind: "tool", status: "running" }));

    const steering = h.adapter.steer?.({ text: "The images are in Assets", images: [] }, h.ctx);
    const steer = h.sent.at(-1) as { id: number };
    expect(steer).toMatchObject({ method: "turn/steer", params: { expectedTurnId: "background" } });
    h.feed({ jsonrpc: "2.0", id: steer.id, result: { turnId: "background" } });
    await expect(steering).resolves.toBe(true);
    // A steer has no new turn/started notification. Every subsequent item
    // must remain visible under the same provider turn id.
    h.notify("item/reasoning/textDelta", {
      threadId: "thread_1", turnId: "background", itemId: "after_reply", delta: "Inspecting Assets.",
    });
    h.notify("item/completed", {
      threadId: "thread_1", turnId: "background",
      item: { id: "research", type: "commandExecution", command: "rg --files", status: "completed", aggregatedOutput: "Assets/image.png", exitCode: 0 },
    });
    h.notify("item/completed", {
      threadId: "thread_1", turnId: "background",
      item: { id: "reply", type: "agentMessage", phase: "commentary", text: "I found the images." },
    });
    expect(h.state().items).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "user", text: "The images are in Assets" }),
      expect.objectContaining({ kind: "thinking", text: "Inspecting Assets." }),
      expect.objectContaining({ kind: "tool", status: "done" }),
      expect.objectContaining({ kind: "assistant", text: "I found the images." }),
    ]));
    expect(h.sent.filter((message) => message.method === "turn/start")).toHaveLength(1);
    h.notify("turn/completed", { threadId: "thread_1", turn: { id: "background", status: "completed" } });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(h.state().status).toBe("idle");
    expect(h.events.filter((event) => event.type === "turn-end")).toHaveLength(1);
  });

  test("keeps the active turn steerable after a final-answer item", async () => {
    const h = harness({}, { completionQuietMs: 20 });
    await h.handshake();
    h.adapter.prompt({ text: "inspect the failure", images: [] }, h.ctx);
    h.notify("turn/started", {
      threadId: "thread_1",
      turn: { id: "turn_steered_final", status: "inProgress", items: [] },
    });
    h.notify("item/completed", {
      threadId: "thread_1",
      turnId: "turn_steered_final",
      item: {
        id: "answer_before_steer",
        type: "agentMessage",
        phase: "final_answer",
        text: "The first answer.",
      },
    });

    const steering = h.adapter.steer?.(
      { text: "Check the other failing case too", images: [] },
      h.ctx,
    );
    const steer = h.sent.at(-1) as { id: number };
    expect(steer).toMatchObject({
      method: "turn/steer",
      params: {
        threadId: "thread_1",
        expectedTurnId: "turn_steered_final",
      },
    });
    // The old response can finish on the notification channel before the
    // steer RPC response is delivered. It must not invalidate that steer.
    h.notify("turn/completed", {
      threadId: "thread_1",
      turn: { id: "turn_steered_final", status: "completed", items: [] },
    });
    expect(h.state().status).toBe("working");
    h.feed({ jsonrpc: "2.0", id: steer.id, result: { turnId: "turn_steered_final" } });
    await expect(steering).resolves.toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(h.state().status).toBe("working");
    expect(h.events.filter((event) => event.type === "turn-end")).toHaveLength(0);

    h.notify("item/reasoning/textDelta", {
      threadId: "thread_1",
      turnId: "turn_steered_final",
      itemId: "reasoning_after_steer",
      delta: "Checking the other case now.",
    });
    expect(
      h.state().items.some(
        (item) => item.kind === "thinking" && item.text === "Checking the other case now.",
      ),
    ).toBe(true);

    h.notify("turn/completed", {
      threadId: "thread_1",
      turn: { id: "turn_steered_final", status: "completed", items: [] },
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(h.state().status).toBe("idle");
    expect(h.events.filter((event) => event.type === "turn-end")).toHaveLength(1);
  });

  test("interrupts the provider turn after a final-answer item", async () => {
    const h = harness({}, { completionQuietMs: 20 });
    await h.handshake();
    h.adapter.prompt({ text: "run the check", images: [] }, h.ctx);
    h.notify("turn/started", {
      threadId: "thread_1",
      turn: { id: "turn_interrupt_final", status: "inProgress", items: [] },
    });
    h.notify("item/completed", {
      threadId: "thread_1",
      turnId: "turn_interrupt_final",
      item: {
        id: "answer_before_interrupt",
        type: "agentMessage",
        phase: "final_answer",
        text: "Almost settled.",
      },
    });

    h.adapter.interrupt(h.ctx);
    const interrupt = h.sent.at(-1) as { id: number };
    expect(interrupt).toMatchObject({
      method: "turn/interrupt",
      params: { threadId: "thread_1", turnId: "turn_interrupt_final" },
    });
    for (const cleanup of h.sent.filter((frame) => frame.method === "thread/backgroundTerminals/clean")) {
      h.feed({ id: cleanup.id, result: {} });
    }
    h.feed({ jsonrpc: "2.0", id: interrupt.id, result: {} });
    for (let step = 0; step < 8; step += 1) await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(h.state().status).toBe("idle");
    expect(h.events.filter((event) => event.type === "turn-end")).toHaveLength(1);
  });

  test("starts a turn with the typed prompt", async () => {
    const h = harness();
    await h.handshake();
    h.adapter.prompt({ text: "fix the bug", images: [] }, h.ctx);
    expect(h.sent.at(-1)).toMatchObject({
      method: "turn/start",
      params: {
        threadId: "thread_1",
        input: [{ type: "text", text: "fix the bug" }],
      },
    });
    expect(h.state().items[0]).toMatchObject({ kind: "user", text: "fix the bug" });
  });

  test("maps the access picker onto Codex turn policies", async () => {
    const cases = [
      [
        "read-only",
        {
          approvalPolicy: "on-request",
          approvalsReviewer: "user",
          sandboxPolicy: { type: "readOnly" },
        },
      ],
      [
        "workspace",
        {
          approvalPolicy: "on-request",
          approvalsReviewer: "user",
          sandboxPolicy: { type: "workspaceWrite" },
        },
      ],
      [
        "full-access",
        {
          approvalPolicy: "never",
          sandboxPolicy: { type: "dangerFullAccess" },
        },
      ],
    ] as const;

    for (const [mode, expected] of cases) {
      const h = harness();
      await h.handshake();
      expect(h.adapter.configureAccess?.(mode, h.ctx)).toBe(true);
      h.adapter.prompt({ text: "continue", images: [] }, h.ctx);
      expect(h.sent.at(-1)).toMatchObject({
        method: "turn/start",
        params: expected,
      });
      expect(h.state().accessMode).toBe(mode);
    }
  });

  test("opens a new thread with the remembered access level", async () => {
    const h = harness({ accessMode: "workspace" });
    await h.handshake();

    expect(h.sent.find((message) => message.method === "thread/start")).toMatchObject({
      params: {
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
        sandbox: "workspace-write",
      },
    });
  });

  test("returns to inherited permissions without sending overrides", async () => {
    const h = harness();
    await h.handshake();
    h.adapter.configureAccess?.("full-access", h.ctx);
    h.adapter.configureAccess?.("default", h.ctx);
    h.adapter.prompt({ text: "continue", images: [] }, h.ctx);

    const params = h.sent.at(-1)?.params as Record<string, unknown>;
    expect(params.approvalPolicy).toBeUndefined();
    expect(params.sandboxPolicy).toBeUndefined();
    expect(h.state().accessMode).toBe("default");
  });

  test("steers the turn already in flight", async () => {
    const h = harness();
    await h.handshake();
    h.notify("turn/started", {
      threadId: "thread_1",
      turn: { id: "turn_9", status: "inProgress", items: [] },
    });

    const steering = h.adapter.steer?.(
      { text: "focus on the failing tests", images: [image] },
      h.ctx,
    );
    expect(h.sent.at(-1)).toMatchObject({
      id: 4,
      method: "turn/steer",
      params: {
        threadId: "thread_1",
        expectedTurnId: "turn_9",
        input: [
          { type: "text", text: "focus on the failing tests" },
          { type: "image", url: image.dataUrl },
        ],
      },
    });

    h.feed({ jsonrpc: "2.0", id: 4, result: { turnId: "turn_9" } });
    await expect(steering).resolves.toBe(true);
    expect(h.state().items.at(-1)).toMatchObject({
      kind: "user",
      text: "focus on the failing tests",
      images: [image],
    });
  });

  test("sends the original image instead of its thumbnail to Codex", async () => {
    const h = harness();
    await h.handshake();
    h.adapter.prompt({ text: "What is wrong here?", images: [image] }, h.ctx);
    expect(h.sent.at(-1)).toMatchObject({
      method: "turn/start",
      params: {
        input: [
          { type: "text", text: "What is wrong here?" },
          { type: "image", url: image.dataUrl },
        ],
      },
    });
    expect(h.state().items[0]).toMatchObject({ kind: "user", images: [image] });
  });


  test("an unanswered start exits Thinking and preserves the prompt", async () => {
    const h = harness({}, { completionQuietMs: 0, rpcTimeoutMs: 20 });
    await h.handshake();
    const cancelled: Array<string | number> = [];
    h.ctx.cancelPendingSend = (id) => { cancelled.push(id); return true; };
    const prompt = { text: "Inspect this image", images: [image] };
    h.adapter.prompt(prompt, h.ctx);
    const start = h.sent.findLast((message) => message.method === "turn/start")!;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(h.state().status).toBe("idle");
    expect(cancelled).toContain(start.id as number);
    expect(h.events).toContainEqual({ type: "prompt-failed", prompt });
    expect(h.state().items).toContainEqual(expect.objectContaining({ kind: "notice", text: "Codex did not answer turn/start." }));
    await h.adapter.dispose?.(h.ctx);
  });

  test("coarse active thread status cannot hide an unanswered start", async () => {
    const h = harness({}, { completionQuietMs: 0, rpcTimeoutMs: 20 });
    await h.handshake();
    h.adapter.prompt({ text: "A message without delivery confirmation", images: [] }, h.ctx);
    h.notify("thread/status/changed", { threadId: "thread_1", status: { type: "active" } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(h.state().status).toBe("idle");
    expect(h.events.filter((event) => event.type === "prompt-failed")).toHaveLength(1);
    await h.adapter.dispose?.(h.ctx);
  });

  test("active then idle thread status cannot silently accept an unconfirmed message", async () => {
    const h = harness({}, { completionQuietMs: 0, rpcTimeoutMs: 20 });
    await h.handshake();
    h.adapter.prompt({ text: "An unconfirmed message", images: [] }, h.ctx);
    h.notify("thread/status/changed", { threadId: "thread_1", status: { type: "active" } });
    h.notify("thread/status/changed", { threadId: "thread_1", status: { type: "idle" } });
    expect(h.state().status).toBe("working");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(h.state().status).toBe("idle");
    expect(h.events.filter((event) => event.type === "prompt-failed")).toHaveLength(1);
    await h.adapter.dispose?.(h.ctx);
  });

  test("existing turn output cannot hide a message cancelled before delivery", async () => {
    const h = harness({}, { completionQuietMs: 0, rpcTimeoutMs: 20 });
    await h.handshake();
    h.ctx.cancelPendingSend = () => true;
    h.adapter.prompt({ text: "This request is still queued", images: [] }, h.ctx);
    h.notify("item/agentMessage/delta", { threadId: "thread_1", turnId: "existing-turn", itemId: "answer", delta: "Old work continues." });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(h.state().status).toBe("idle");
    expect(h.events.filter((event) => event.type === "prompt-failed")).toHaveLength(1);
    await h.adapter.dispose?.(h.ctx);
  });

  test.each(["turn/started", "item/agentMessage/delta"])("live %s preserves work when the start reply is lost", async (method) => {
    const h = harness({}, { completionQuietMs: 0, rpcTimeoutMs: 20 });
    await h.handshake();
    const acknowledgements: Array<string | number> = [];
    h.ctx.acknowledgeSend = (id) => acknowledgements.push(id);
    h.adapter.prompt({ text: "Keep this healthy turn running", images: [] }, h.ctx);
    const start = h.sent.findLast((message) => message.method === "turn/start")!;
    // Status may arrive before turn identity, on the independent notification path.
    h.notify("thread/status/changed", { threadId: "thread_1", status: { type: "active" } });
    h.notify(method, { threadId: "thread_1", turnId: "live-turn", turn: { id: "live-turn" }, itemId: "answer", delta: "Working normally." });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(h.state().status).toBe("working");
    expect(acknowledgements).toContain(start.id as number);
    expect(h.events.filter((event) => event.type === "prompt-failed")).toHaveLength(0);
    h.notify("turn/completed", { threadId: "thread_1", turn: { id: "live-turn", status: "completed" } });
    expect(h.state().status).toBe("idle");
    await h.adapter.dispose?.(h.ctx);
  });

  test.each([{}, { turn: { id: "" } }])("invalid start responses do not leave the composer busy: %j", async (result) => {
    const h = harness();
    await h.handshake();
    h.adapter.prompt({ text: "Start a turn", images: [] }, h.ctx);
    const start = h.sent.findLast((message) => message.method === "turn/start")!;
    h.feed({ id: start.id, result });
    for (let step = 0; step < 8; step += 1) await Promise.resolve();
    expect(h.state().status).toBe("idle");
    expect(h.events.filter((event) => event.type === "prompt-failed")).toHaveLength(1);
    await h.adapter.dispose?.(h.ctx);
  });

  test.each(["completed", "interrupted", "failed"])("settles a start response that already reports %s", async (status) => {
    const h = harness();
    await h.handshake();
    h.adapter.prompt({ text: "A very fast turn", images: [] }, h.ctx);
    const start = h.sent.findLast((message) => message.method === "turn/start")!;
    h.feed({ id: start.id, result: { turn: { id: "fast-turn", status, ...(status === "failed" ? { error: { message: "Execution failed." } } : {}) } } });
    for (let step = 0; step < 8; step += 1) await Promise.resolve();
    expect(h.state().status).toBe("idle");
    expect(h.events.filter((event) => event.type === "turn-end")).toHaveLength(1);
    if (status === "failed") expect(h.state().items).toContainEqual(expect.objectContaining({ kind: "notice", text: "Execution failed." }));
    await h.adapter.dispose?.(h.ctx);
  });

  test.each([false, true])("preserves the prompt after a send failure, synchronous: %s", async (synchronous) => {
    const h = harness();
    await h.handshake();
    h.ctx.send = () => {
      if (synchronous) throw new Error("Disconnected");
      return Promise.reject(new Error("Disconnected"));
    };
    const prompt = { text: "Do not lose this message", images: [image] };
    h.adapter.prompt(prompt, h.ctx);
    for (let step = 0; step < 8; step += 1) await Promise.resolve();
    expect(h.state().status).toBe("idle");
    expect(h.events).toContainEqual({ type: "prompt-failed", prompt });
    await h.adapter.dispose?.(h.ctx);
  });

  test("interrupts only the turn that is actually running", async () => {
    const h = harness();
    await h.handshake();
    const idleWire = h.sent.length;
    h.adapter.interrupt(h.ctx);
    // No turn in flight: interrupting must not send anything.
    expect(h.sent.length).toBe(idleWire);

    h.notify("turn/started", { threadId: "thread_1", turn: { id: "turn_7", status: "inProgress", items: [] } });
    h.adapter.interrupt(h.ctx);
    expect(h.sent.at(-1)).toMatchObject({
      method: "turn/interrupt",
      params: { threadId: "thread_1", turnId: "turn_7" },
    });
    const interrupt = h.sent.at(-1) as { id: number };
    for (const cleanup of h.sent.filter((frame) => frame.method === "thread/backgroundTerminals/clean")) {
      h.feed({ id: cleanup.id, result: {} });
    }
    h.feed({ jsonrpc: "2.0", id: interrupt.id, result: {} });
    for (let step = 0; step < 8; step += 1) await Promise.resolve();
    expect(h.state().status).toBe("idle");
  });

  test("keeps Stop pending until both the turn and background terminals are stopped", async () => {
    const h = harness();
    await h.handshake();
    h.notify("turn/started", { threadId: "thread_1", turn: { id: "busy" } });
    h.adapter.interrupt(h.ctx);
    const interrupt = h.sent.findLast((frame) => frame.method === "turn/interrupt")!;
    const cleanup = h.sent.findLast((frame) => frame.method === "thread/backgroundTerminals/clean")!;
    h.feed({ id: interrupt.id, result: {} });
    h.notify("turn/completed", { threadId: "thread_1", turn: { id: "busy", status: "interrupted" } });
    h.notify("thread/status/changed", { threadId: "thread_1", status: { type: "idle" } });
    for (let step = 0; step < 8; step += 1) await Promise.resolve();
    expect(h.state().status).toBe("working");
    h.feed({ id: cleanup.id, result: {} });
    for (let step = 0; step < 8; step += 1) await Promise.resolve();
    expect(h.state().status).toBe("idle");
    expect(h.events.filter((event) => event.type === "turn-end")).toHaveLength(1);
  });

  test("recovers an unanswered Stop through native control and accepts another prompt", async () => {
    const h = harness({}, { completionQuietMs: 0, stopTimeoutMs: 20 });
    let nativeStops = 0;
    h.ctx.interruptFallback = async () => { nativeStops += 1; };
    await h.handshake();
    h.notify("turn/started", { threadId: "thread_1", turn: { id: "wedged" } });
    h.adapter.interrupt(h.ctx);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(nativeStops).toBe(1);
    expect(h.state().status).toBe("idle");
    expect(h.state().runtimeTasks).toEqual([]);
    h.notify("thread/status/changed", { threadId: "thread_1", status: { type: "active" } });
    h.notify("item/agentMessage/delta", { threadId: "thread_1", turnId: "wedged", itemId: "late", delta: "Old work" });
    expect(h.state().status).toBe("idle");
    expect(h.state().items.some((item) => item.kind === "assistant")).toBe(false);
    h.adapter.prompt({ text: "A new request", images: [] }, h.ctx);
    h.notify("turn/started", { threadId: "thread_1", turn: { id: "next" } });
    h.notify("item/agentMessage/delta", { threadId: "thread_1", turnId: "next", itemId: "answer", delta: "The new request works." });
    expect(h.state().items.at(-1)).toMatchObject({ kind: "assistant", text: "The new request works." });
    await h.adapter.dispose?.(h.ctx);
  });

  test("uses native control when Stop has no turn id to address", async () => {
    const h = harness();
    let nativeStops = 0;
    h.ctx.interruptFallback = async () => { nativeStops += 1; };
    await h.handshake();
    h.adapter.prompt({ text: "Start with a lost acknowledgement", images: [] }, h.ctx);
    h.adapter.interrupt(h.ctx);
    for (let step = 0; step < 12; step += 1) await Promise.resolve();
    expect(nativeStops).toBe(1);
    expect(h.state().status).toBe("idle");
    await h.adapter.dispose?.(h.ctx);
  });

  test("does not claim a successful Stop when native recovery fails", async () => {
    const h = harness({}, { completionQuietMs: 0, stopTimeoutMs: 20 });
    h.ctx.interruptFallback = async () => { throw new Error("The service is unavailable."); };
    await h.handshake();
    h.notify("turn/started", { threadId: "thread_1", turn: { id: "wedged" } });
    h.adapter.interrupt(h.ctx);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(h.state().status).toBe("error");
    expect(h.state().items).toContainEqual(expect.objectContaining({ kind: "notice", text: "The service is unavailable." }));
    await h.adapter.dispose?.(h.ctx);
  });

  test("handles failed protocol writes instead of leaving their RPC promises pending", async () => {
    const h = harness();
    await h.handshake();
    h.ctx.send = () => Promise.reject(new Error("The pipe is closed."));
    await expect(h.adapter.refreshTasks!(h.ctx)).rejects.toThrow("The pipe is closed.");
    await expect(h.adapter.stopTask!("process-1", h.ctx)).rejects.toThrow("The pipe is closed.");
    await h.adapter.dispose?.(h.ctx);
  });

  test("bounds unresponsive task listing and task termination", async () => {
    const h = harness({}, { completionQuietMs: 0, stopTimeoutMs: 20 });
    await h.handshake();
    await expect(h.adapter.refreshTasks!(h.ctx)).rejects.toMatchObject({ code: "duckweed_rpc_timeout" });
    await expect(h.adapter.stopTask!("process-1", h.ctx)).rejects.toMatchObject({ code: "duckweed_rpc_timeout" });
    await h.adapter.dispose?.(h.ctx);
  });

  test("pauses active goals and refuses automatic restarts after Stop", async () => {
    const h = harness();
    await h.handshake();
    h.notify("thread/goal/updated", { threadId: "thread_1", goal: { objective: "Finish the work", status: "active" } });
    h.notify("turn/started", { threadId: "thread_1", turn: { id: "goal-turn" } });
    h.adapter.interrupt(h.ctx);
    const pause = h.sent.findLast((frame) => frame.method === "thread/goal/set")!;
    expect(pause).toMatchObject({ params: { threadId: "thread_1", status: "paused" } });
    for (const frame of h.sent.filter((frame) => ["thread/goal/set", "turn/interrupt", "thread/backgroundTerminals/clean"].includes(String(frame.method)))) {
      h.feed({ id: frame.id, result: {} });
    }
    for (let step = 0; step < 8; step += 1) await Promise.resolve();
    expect(h.state().goal).toEqual({ objective: "Finish the work", status: "paused" });
    expect(h.state().status).toBe("idle");
    h.notify("turn/started", { threadId: "thread_1", turn: { id: "auto-restart" } });
    expect(h.sent.at(-1)).toMatchObject({ method: "turn/interrupt", params: { turnId: "auto-restart" } });
    expect(h.state().status).toBe("idle");
    const cancelled = h.sent.at(-1)!;
    h.feed({ id: cancelled.id, result: {} });
    h.adapter.command?.("/goal resume", h.ctx);
    h.notify("turn/started", { threadId: "thread_1", turn: { id: "explicit-resume" } });
    expect(h.state().status).toBe("working");
    await h.adapter.dispose?.(h.ctx);
  });

  test("teardown reaches its native backstop even if protocol writes never resolve", async () => {
    const h = harness({}, { completionQuietMs: 0, stopTimeoutMs: 20 });
    await h.handshake();
    h.ctx.send = () => new Promise<void>(() => {});
    const started = Date.now();
    await h.adapter.dispose?.(h.ctx);
    expect(Date.now() - started).toBeLessThan(200);
  });

  test("shows follow-up work when a new prompt races the previous turn's quiet window", async () => {
    const h = harness({}, { completionQuietMs: 20 });
    await h.handshake();
    h.adapter.prompt({ text: "first task", images: [] }, h.ctx);
    h.notify("turn/started", { threadId: "thread_1", turn: { id: "old" } });
    h.notify("item/reasoning/textDelta", {
      threadId: "thread_1", turnId: "old", itemId: "old-thought", delta: "Looking at the first case.",
    });
    h.notify("turn/completed", { threadId: "thread_1", turn: { id: "old", status: "completed" } });

    // The previous turn is still the adapter's current id during the quiet
    // window. A follow-up prompt must not keep that id, or every item from the
    // new turn is dropped and the pane stays on the first Thinking placeholder.
    h.adapter.prompt({ text: "now the second case", images: [] }, h.ctx);
    h.notify("item/reasoning/textDelta", {
      threadId: "thread_1", turnId: "next", itemId: "next-thought", delta: "Checking the other case.",
    });
    h.notify("item/started", {
      threadId: "thread_1", turnId: "next",
      item: { id: "next-cmd", type: "commandExecution", command: "bun test", status: "inProgress" },
    });
    h.notify("item/completed", {
      threadId: "thread_1",
      turnId: "next",
      item: {
        id: "next-answer",
        type: "agentMessage",
        phase: "final_answer",
        text: "Both cases are green.",
      },
    });

    expect(h.state().items).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "thinking", text: "Checking the other case." }),
      expect.objectContaining({ kind: "tool", command: "bun test" }),
      expect.objectContaining({ kind: "assistant", text: "Both cases are green." }),
    ]));
    h.notify("turn/completed", { threadId: "thread_1", turn: { id: "next", status: "completed" } });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(h.state().status).toBe("idle");
  });

  test("keeps follow-up activity visible when active status precedes its turn-start notification", async () => {
    const h = harness({}, { completionQuietMs: 20 });
    await h.handshake();
    h.notify("turn/started", { threadId: "thread_1", turn: { id: "old" } });
    h.notify("turn/completed", { threadId: "thread_1", turn: { id: "old", status: "completed" } });
    h.notify("thread/status/changed", { threadId: "thread_1", status: { type: "active" } });
    h.notify("turn/started", { threadId: "thread_1", turn: { id: "next" } });
    h.notify("item/reasoning/textDelta", {
      threadId: "thread_1", turnId: "next", itemId: "progress", delta: "Checking the fix.",
    });
    h.notify("item/started", {
      threadId: "thread_1", turnId: "next",
      item: { id: "check", type: "commandExecution", command: "bun test", status: "inProgress" },
    });
    h.notify("item/fileChange/patchUpdated", {
      threadId: "thread_1", turnId: "next", itemId: "patch",
      changes: [{ path: "example.ts", kind: { type: "update" },
        diff: "--- a/example.ts\n+++ b/example.ts\n@@ -1 +1 @@\n-old\n+new\n" }],
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(h.state().items).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "thinking", text: "Checking the fix." }),
      expect.objectContaining({ kind: "tool", command: "bun test" }),
      expect.objectContaining({ kind: "tool", changes: expect.arrayContaining([
        expect.objectContaining({ path: "example.ts" }),
      ]) }),
    ]));
    h.adapter.interrupt(h.ctx);
    expect(h.sent.at(-1)).toMatchObject({ method: "turn/interrupt", params: { turnId: "next" } });
  });

  test("shows continuation messages and tools before its turn-start frame", async () => {
    const h = harness({}, { completionQuietMs: 20 });
    await h.handshake();
    h.notify("turn/started", { threadId: "thread_1", turn: { id: "old" } });
    h.notify("turn/completed", { threadId: "thread_1", turn: { id: "old" } });
    h.notify("thread/status/changed", { threadId: "thread_1", status: { type: "active" } });
    h.notify("item/agentMessage/delta", {
      threadId: "thread_1", turnId: "new", itemId: "message", delta: "Checking deployment storage.",
    });
    h.notify("item/started", {
      threadId: "thread_1", turnId: "new",
      item: { id: "tool", type: "commandExecution", command: "git status", status: "inProgress" },
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(h.state().items).toEqual(expect.arrayContaining([
      expect.objectContaining({ text: "Checking deployment storage." }),
      expect.objectContaining({ kind: "tool", command: "git status" }),
    ]));
    expect(h.state().status).toBe("working");
    h.adapter.interrupt(h.ctx);
    expect(h.sent.at(-1)).toMatchObject({ method: "turn/interrupt", params: { turnId: "new" } });
  });

  test("accepts a new root start when the previous completion was lost", async () => {
    const h = harness();
    await h.handshake();
    h.notify("turn/started", { threadId: "thread_1", turn: { id: "old" } });
    h.notify("turn/started", { threadId: "thread_1", turn: { id: "new" } });
    h.notify("item/agentMessage/delta", {
      threadId: "thread_1", turnId: "new", itemId: "message", delta: "Running checks.",
    });
    h.notify("turn/started", { threadId: "thread_1", turn: { id: "old" } });
    h.notify("turn/completed", { threadId: "thread_1", turn: { id: "old" } });
    expect(h.state().items.at(-1)).toMatchObject({ text: "Running checks." });
    expect(h.state().status).toBe("working");
    h.adapter.interrupt(h.ctx);
    expect(h.sent.at(-1)).toMatchObject({ method: "turn/interrupt", params: { turnId: "new" } });
  });

  test("shows the next turn after completion races with an accepted steer", async () => {
    const h = harness();
    await h.handshake();
    h.notify("turn/started", { threadId: "thread_1", turn: { id: "steered" } });
    const steering = h.adapter.steer?.({ text: "check the diff too", images: [] }, h.ctx);
    const steer = h.sent.at(-1) as { id: number };
    h.notify("turn/completed", {
      threadId: "thread_1", turn: { id: "steered", status: "completed" },
    });
    h.feed({ jsonrpc: "2.0", id: steer.id, result: { turnId: "steered" } });
    await expect(steering).resolves.toBe(true);
    h.notify("turn/started", { threadId: "thread_1", turn: { id: "continued" } });
    h.notify("turn/plan/updated", {
      threadId: "thread_1", turnId: "continued",
      plan: [{ step: "Check the diff", status: "inProgress" }],
    });
    expect(h.state().items.at(-1)).toMatchObject({ kind: "plan" });
    h.notify("turn/completed", {
      threadId: "thread_1", turn: { id: "steered", status: "completed" },
    });
    expect(h.state().status).toBe("working");
    h.notify("turn/completed", {
      threadId: "thread_1", turn: { id: "continued", status: "completed" },
    });
    expect(h.state().status).toBe("idle");
  });

  test("shows a queued follow-up that Codex folds into a turn closed early by thread idle", async () => {
    const h = harness();
    await h.handshake();
    h.adapter.prompt({ text: "first task", images: [] }, h.ctx);
    h.notify("turn/started", { threadId: "thread_1", turn: { id: "running" } });
    // An idle frame that does not belong to this turn closes it locally while
    // Codex is still working, which releases the queued follow-up.
    h.notify("thread/status/changed", { threadId: "thread_1", status: { type: "idle" } });
    expect(h.state().status).toBe("idle");

    h.adapter.prompt({ text: "queued follow-up", images: [] }, h.ctx);
    const start = h.sent.at(-1) as { id: number };
    // `turn/start` on a busy thread steers the running turn: Codex answers
    // with that turn's id and never sends a new turn/started.
    h.feed({ jsonrpc: "2.0", id: start.id, result: { turn: { id: "running", status: "inProgress" } } });
    await Promise.resolve();
    await Promise.resolve();
    h.notify("item/reasoning/textDelta", {
      threadId: "thread_1", turnId: "running", itemId: "after-queue", delta: "Reading the follow-up.",
    });
    h.notify("item/started", {
      threadId: "thread_1", turnId: "running",
      item: { id: "after-queue-cmd", type: "commandExecution", command: "bun test", status: "inProgress" },
    });

    expect(h.state().status).toBe("working");
    expect(h.state().items).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "thinking", text: "Reading the follow-up." }),
      expect.objectContaining({ kind: "tool", command: "bun test" }),
    ]));
    h.adapter.interrupt(h.ctx);
    expect(h.sent.at(-1)).toMatchObject({ method: "turn/interrupt", params: { turnId: "running" } });
  });

  test("revives a turn closed early by thread idle when its live output continues", async () => {
    const h = harness();
    await h.handshake();
    h.adapter.prompt({ text: "long task", images: [] }, h.ctx);
    h.notify("turn/started", { threadId: "thread_1", turn: { id: "running" } });
    h.notify("thread/status/changed", { threadId: "thread_1", status: { type: "idle" } });
    expect(h.state().status).toBe("idle");

    h.notify("item/started", {
      threadId: "thread_1", turnId: "running",
      item: { id: "still-running", type: "commandExecution", command: "bun run build", status: "inProgress" },
    });
    expect(h.state().status).toBe("working");
    expect(h.state().items.at(-1)).toMatchObject({ kind: "tool", command: "bun run build" });

    h.notify("turn/completed", { threadId: "thread_1", turn: { id: "running", status: "completed" } });
    expect(h.state().status).toBe("idle");
    expect(h.events.filter((event) => event.type === "turn-end")).toHaveLength(2);
  });

  test("does not let the previous turn's idle and late completion end the next turn", async () => {
    const h = harness({}, { completionQuietMs: 20 });
    await h.handshake();
    h.notify("turn/started", { threadId: "thread_1", turn: { id: "previous" } });
    h.notify("turn/started", { threadId: "thread_1", turn: { id: "next" } });
    // Codex can publish the previous turn's idle status and turn/completed
    // after the next turn already started.
    h.notify("thread/status/changed", { threadId: "thread_1", status: { type: "idle" } });
    h.notify("turn/completed", { threadId: "thread_1", turn: { id: "previous", status: "completed" } });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(h.state().status).toBe("working");
    expect(h.events.filter((event) => event.type === "turn-end")).toHaveLength(0);

    h.notify("item/reasoning/textDelta", {
      threadId: "thread_1", turnId: "next", itemId: "next-thought", delta: "Still on it.",
    });
    expect(h.state().items.at(-1)).toMatchObject({ kind: "thinking", text: "Still on it." });
    h.notify("turn/completed", { threadId: "thread_1", turn: { id: "next", status: "completed" } });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(h.state().status).toBe("idle");
    expect(h.events.filter((event) => event.type === "turn-end")).toHaveLength(1);
  });

  test.each(["response", "notification"])(
    "interrupts a turn stopped before its id arrived by %s",
    async (firstSource) => {
      const h = harness();
      await h.handshake();
      h.adapter.prompt({ text: "never mind", images: [] }, h.ctx);
      const start = h.sent.at(-1) as { id: number };
      h.adapter.interrupt(h.ctx);
      expect(h.state().status).toBe("idle");

      const response = () => h.feed({ jsonrpc: "2.0", id: start.id, result: { turn: { id: "unwanted" } } });
      const started = () => h.notify("turn/started", { threadId: "thread_1", turn: { id: "unwanted" } });
      if (firstSource === "response") response(); else started();
      await Promise.resolve();
      await Promise.resolve();
      if (firstSource === "response") started(); else response();
      await Promise.resolve();
      await Promise.resolve();
      h.notify("item/started", {
        threadId: "thread_1", turnId: "unwanted",
        item: { id: "unwanted-cmd", type: "commandExecution", command: "rm -rf build", status: "inProgress" },
      });

      const interrupts = h.sent.filter((message) => message.method === "turn/interrupt");
      expect(interrupts).toHaveLength(1);
      expect(interrupts[0]).toMatchObject({ params: { threadId: "thread_1", turnId: "unwanted" } });
      expect(h.state().status).toBe("idle");
      expect(h.state().items.some((item) => item.kind === "tool")).toBe(false);
    },
  );

  test("keeps late frames from a turn Codex reported finished out of the transcript", async () => {
    const h = harness();
    await h.handshake();
    h.notify("turn/started", { threadId: "thread_1", turn: { id: "done" } });
    h.notify("turn/completed", { threadId: "thread_1", turn: { id: "done", status: "completed" } });
    h.notify("item/completed", {
      threadId: "thread_1", turnId: "done",
      item: { id: "late", type: "agentMessage", text: "Late duplicate." },
    });
    expect(h.state().status).toBe("idle");
    expect(h.state().items.some((item) => item.kind === "assistant")).toBe(false);
  });

  test("does not let late interrupted-turn frames consume queued follow-ups", async () => {
    const h = harness();
    await h.handshake();
    h.notify("turn/started", { threadId: "thread_1", turn: { id: "stopped" } });
    h.adapter.interrupt(h.ctx);
    const interrupt = h.sent.at(-1) as { id: number };
    for (const cleanup of h.sent.filter((frame) => frame.method === "thread/backgroundTerminals/clean")) {
      h.feed({ id: cleanup.id, result: {} });
    }
    h.feed({ jsonrpc: "2.0", id: interrupt.id, result: {} });
    for (let step = 0; step < 8; step += 1) await Promise.resolve();
    h.adapter.prompt({ text: "queued fix", images: [] }, h.ctx);
    h.notify("turn/completed", {
      threadId: "thread_1", turn: { id: "stopped", status: "interrupted" },
    });
    h.notify("turn/started", { threadId: "thread_1", turn: { id: "stopped" } });
    expect(h.events.filter((event) => event.type === "turn-end")).toHaveLength(1);
    h.notify("turn/started", { threadId: "thread_1", turn: { id: "followup" } });
    h.notify("item/agentMessage/delta", {
      threadId: "thread_1", turnId: "followup", itemId: "update", delta: "Running the checks.",
    });
    expect(h.state().items.at(-1)).toMatchObject({ kind: "assistant", text: "Running the checks." });
  });

  test("does not resurrect an interrupted turn from its delayed start response", async () => {
    const h = harness();
    await h.handshake();
    h.adapter.prompt({ text: "first", images: [] }, h.ctx);
    const start = h.sent.at(-1) as { id: number };
    h.notify("turn/started", { threadId: "thread_1", turn: { id: "stopped" } });
    h.adapter.interrupt(h.ctx);
    const interrupt = h.sent.at(-1) as { id: number };
    for (const cleanup of h.sent.filter((frame) => frame.method === "thread/backgroundTerminals/clean")) {
      h.feed({ id: cleanup.id, result: {} });
    }
    h.feed({ jsonrpc: "2.0", id: interrupt.id, result: {} });
    for (let step = 0; step < 8; step += 1) await Promise.resolve();
    h.feed({ jsonrpc: "2.0", id: start.id, result: { turn: { id: "stopped" } } });
    await Promise.resolve();
    h.adapter.prompt({ text: "continue", images: [] }, h.ctx);
    h.notify("turn/started", { threadId: "thread_1", turn: { id: "continued" } });
    h.notify("item/reasoning/textDelta", {
      threadId: "thread_1", turnId: "continued", itemId: "progress", delta: "Applying the fix.",
    });
    expect(h.state().items.at(-1)).toMatchObject({ kind: "thinking", text: "Applying the fix." });
  });

  test("reports a refused handshake instead of a blank pane", async () => {
    const h = harness();
    h.adapter.start(h.ctx);
    await Promise.resolve();
    h.feed({ jsonrpc: "2.0", id: 1, error: { message: "not logged in" } });
    await Promise.resolve();
    await Promise.resolve();
    expect(h.state()).toMatchObject({ status: "error", error: "not logged in" });
  });
  test("resumes a stored thread over the protocol, keeping the process", async () => {
    const h = harness();
    await h.handshake();
    const before = h.sent.length;

    const resumed = h.adapter.resume?.("thread_old", h.ctx);
    const call = h.sent.slice(before).find((message) => message.method === "thread/resume");
    expect(call?.params).toEqual({
      threadId: "thread_old",
      excludeTurns: true,
      initialTurnsPage: {
        limit: 50,
        sortDirection: "desc",
        itemsView: "summary",
      },
    });

    h.feed({
      jsonrpc: "2.0",
      id: (call as { id: number }).id,
      result: {
        thread: {
          id: "thread_old",
          sessionId: "sess_old",
          turns: [
            {
              id: "turn-old",
              items: [
                {
                  type: "userMessage",
                  id: "user-old",
                  content: [{ type: "text", text: "Inspect the parser" }],
                },
                {
                  type: "reasoning",
                  id: "reasoning-old",
                  summary: ["Checking compatibility"],
                  content: [],
                },
                {
                  type: "commandExecution",
                  id: "command-old",
                  command: "bun test",
                  status: "completed",
                  aggregatedOutput: "12 pass",
                },
                {
                  type: "agentMessage",
                  id: "answer-old",
                  text: "The parser is compatible.",
                },
              ],
            },
          ],
        },
        model: "gpt-5.6",
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(await resumed).toBe(true);
    expect(h.state()).toMatchObject({ sessionId: "sess_old", model: "gpt-5.6", status: "idle" });
    expect(h.state().items).toEqual([
      expect.objectContaining({ kind: "user", text: "Inspect the parser" }),
      expect.objectContaining({ kind: "thinking", text: "Checking compatibility" }),
      expect.objectContaining({
        kind: "tool",
        command: "bun test",
        output: "12 pass",
        status: "done",
      }),
      expect.objectContaining({ kind: "assistant", text: "The parser is compatible." }),
    ]);

    // Later turns must run against the thread that was resumed.
    h.adapter.prompt({ text: "carry on", images: [] }, h.ctx);
    expect(h.sent.at(-1)).toMatchObject({
      method: "turn/start",
      params: expect.objectContaining({ threadId: "thread_old" }),
    });
  });

  test("does not eagerly hydrate a resumed fleet or adopt unrelated threads", async () => {
    const h = harness();
    await h.handshake();
    const resumed = h.adapter.resume?.("thread_fleet", h.ctx);
    const resumeCall = h.sent.findLast((message) => message.method === "thread/resume") as {
      id: number;
    };
    const fleet = Array.from({ length: 40 }, (_, index) => ({
      id: `spawn-${index}`,
      type: "collabAgentToolCall",
      tool: "spawnAgent",
      status: "completed",
      receiverThreadIds: [`thread_child_${index}`],
      prompt: `Inspect area ${index}`,
      agentsStates: { [`thread_child_${index}`]: { status: "completed" } },
    }));
    h.feed({
      jsonrpc: "2.0",
      id: resumeCall.id,
      result: {
        thread: {
          id: "thread_fleet",
          sessionId: "sess_fleet",
          status: { type: "idle" },
          turns: [],
        },
        initialTurnsPage: {
          data: [{ id: "fleet-turn", status: "completed", items: fleet }],
          nextCursor: null,
        },
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(await resumed).toBe(true);
    expect(h.sent.filter((message) => message.method === "thread/read")).toHaveLength(0);

    const discovery = h.sent.findLast((message) => message.method === "thread/list") as {
      id: number;
    };
    h.feed({
      jsonrpc: "2.0",
      id: discovery.id,
      result: {
        data: [
          {
            id: "thread_child_0",
            parentThreadId: "thread_fleet",
            preview: "Inspect area 0",
            status: { type: "idle" },
          },
          {
            id: "unrelated_large_thread",
            parentThreadId: "some_other_root",
            preview: "Unrelated conversation",
            status: { type: "idle" },
          },
        ],
      },
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(h.sent.filter((message) => message.method === "thread/read")).toHaveLength(0);
    expect(
      h.state().items.some(
        (item) => item.kind === "tool" && item.subagent?.threadId === "unrelated_large_thread",
      ),
    ).toBe(false);
  });

  test("keeps discovered subagents clickable when full resume history replaces the summary", async () => {
    const h = harness();
    await h.handshake();
    const resumed = h.adapter.resume?.("fleet-history", h.ctx);
    const resume = h.sent.findLast((message) => message.method === "thread/resume")!;
    const user = { type: "userMessage", id: "user", content: [{ type: "text", text: "Review the project" }] };
    h.feed({ id: resume.id, result: {
      thread: { id: "fleet-history", status: { type: "idle" } },
      initialTurnsPage: {
        data: [{ id: "review", status: "completed", itemsView: "summary", items: [user] }],
        nextCursor: null,
      },
    } });
    expect(await resumed).toBe(true);

    const thread = {
      id: "reviewer-thread",
      parentThreadId: "fleet-history",
      agentNickname: "Reviewer",
      status: { type: "notLoaded" },
    };
    const olderThread = { ...thread, id: "older-thread", agentNickname: "Researcher" };
    const discovery = h.sent.findLast((message) => message.method === "thread/list")!;
    h.feed({ id: discovery.id, result: { data: [thread, olderThread] } });
    await Promise.resolve();
    await Promise.resolve();
    const callId = "codex-child:reviewer-thread";
    expect(subagentForCallId(h.state().items, callId)).toMatchObject({
      label: "Reviewer",
      threadId: thread.id,
    });

    const details = h.sent.findLast((message) => message.method === "thread/items/list")!;
    const activity = (kind: string) => ({
      turnId: "review",
      item: {
        id: kind,
        type: "subAgentActivity",
        kind,
        agentThreadId: thread.id,
        agentPath: "/root/reviewer",
      },
    });
    h.feed({ id: details.id, result: {
      data: [activity("completed"), activity("started"), { turnId: "review", item: user }],
      nextCursor: null,
    } });
    await Promise.resolve();
    await Promise.resolve();

    expect(subagentRosters(h.state().items).flatMap((roster) => roster.subagents)).toHaveLength(2);
    expect(subagentForCallId(h.state().items, "codex-child:older-thread")).toMatchObject({
      label: "Researcher",
      threadId: olderThread.id,
      status: "done",
    });
    expect(subagentForCallId(h.state().items, callId)).toMatchObject({
      label: "Reviewer",
      threadId: thread.id,
      status: "done",
    });
    expect(h.sent.some((message) => message.method === "thread/read")).toBe(false);

    const inspected = h.adapter.inspectSubagent?.(callId, thread.id, h.ctx);
    const read = h.sent.findLast((message) => message.method === "thread/read")!;
    expect(read.params).toMatchObject({ threadId: thread.id, includeTurns: false });
    h.feed({ id: read.id, result: { thread: { ...thread, turns: [
      { id: "child-turn", items: [{ id: "child-answer", type: "agentMessage", text: "Review complete" }] },
    ] } } });
    expect(await inspected).toBe(true);
    expect(subagentForCallId(h.state().items, callId)?.items).toMatchObject([
      { kind: "assistant", text: "Review complete" },
    ]);
  });

  test("hydrates paginated history in order, including image-only prompts", async () => {
    const h = harness();
    await h.handshake();

    const resumed = h.adapter.resume?.("thread_paged", h.ctx);
    const resumeCall = h.sent.find((message) => message.method === "thread/resume") as {
      id: number;
    };
    expect(h.state()).toMatchObject({ status: "working", loadingHistory: true });

    h.feed({
      jsonrpc: "2.0",
      id: resumeCall.id,
      result: {
        thread: {
          id: "thread_paged",
          sessionId: "sess_paged",
          status: { type: "idle" },
          turns: [],
        },
        initialTurnsPage: {
          data: [
            {
              id: "turn-new",
              status: "completed",
              itemsView: "full",
              items: [
                {
                  type: "userMessage",
                  id: "user-image",
                  content: [{ type: "image", url: image.dataUrl }],
                },
                {
                  type: "agentMessage",
                  id: "answer-new",
                  text: "The screenshot is clear.",
                },
              ],
            },
          ],
          nextCursor: "older-turns",
          backwardsCursor: null,
        },
      },
    });
    await Promise.resolve();
    await Promise.resolve();

    const pageCall = h.sent.find((message) => message.method === "thread/turns/list") as {
      id: number;
      params: Record<string, unknown>;
    };
    expect(pageCall.params).toEqual({
      threadId: "thread_paged",
      cursor: "older-turns",
      limit: 50,
      sortDirection: "desc",
      itemsView: "summary",
    });
    h.feed({
      jsonrpc: "2.0",
      id: pageCall.id,
      result: {
        data: [
          {
            id: "turn-old",
            status: "completed",
            itemsView: "full",
            items: [
              {
                type: "userMessage",
                id: "user-old",
                content: [{ type: "text", text: "Inspect the old layout" }],
              },
              { type: "agentMessage", id: "answer-old", text: "I found the layout." },
            ],
          },
        ],
        nextCursor: null,
        backwardsCursor: null,
      },
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(await resumed).toBe(true);
    expect(h.state()).toMatchObject({
      status: "idle",
      loadingHistory: false,
      sessionId: "sess_paged",
    });
    expect(h.state().items).toEqual([
      expect.objectContaining({ kind: "user", text: "Inspect the old layout" }),
      expect.objectContaining({ kind: "assistant", text: "I found the layout." }),
      expect.objectContaining({
        kind: "user",
        text: "",
        images: [
          expect.objectContaining({
            mimeType: "image/png",
            dataUrl: image.dataUrl,
          }),
        ],
      }),
      expect.objectContaining({ kind: "assistant", text: "The screenshot is clear." }),
    ]);
  });

  test("keeps a resumed thread completion on the root while hydration is in flight", async () => {
    const h = harness();
    await h.handshake();

    const resumed = h.adapter.resume?.("thread_finishing", h.ctx);
    const call = h.sent.find((message) => message.method === "thread/resume") as { id: number };

    // The target can finish before thread/resume returns. It is the selected
    // root conversation, not a newly discovered child thread.
    h.notify("turn/started", {
      threadId: "thread_finishing",
      turn: { id: "turn_finishing", status: "inProgress", items: [] },
    });
    h.notify("item/completed", {
      threadId: "thread_finishing",
      turnId: "turn_finishing",
      item: { id: "answer-finishing", type: "agentMessage", text: "Finished in time." },
    });
    h.notify("turn/completed", {
      threadId: "thread_finishing",
      turn: { id: "turn_finishing", status: "completed", items: [] },
    });
    expect(h.events.filter((event) => event.type === "turn-end")).toHaveLength(1);

    h.feed({
      jsonrpc: "2.0",
      id: call.id,
      result: {
        thread: {
          id: "thread_finishing",
          sessionId: "sess_finishing",
          status: { type: "idle" },
          turns: [],
        },
        initialTurnsPage: {
          data: [
            {
              id: "turn_finishing",
              status: "completed",
              items: [
                {
                  type: "userMessage",
                  id: "user-finishing",
                  content: [{ type: "text", text: "Finish the task" }],
                },
                {
                  type: "agentMessage",
                  id: "answer-finishing",
                  text: "Finished in time.",
                },
              ],
            },
          ],
          nextCursor: null,
        },
      },
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(await resumed).toBe(true);
    expect(h.state()).toMatchObject({ status: "idle", loadingHistory: false });
    expect(h.state().items).toEqual([
      expect.objectContaining({ kind: "user", text: "Finish the task" }),
      expect.objectContaining({ kind: "assistant", text: "Finished in time." }),
    ]);
    expect(h.state().items.some((item) => item.kind === "tool")).toBe(false);
  });

  test("does not invent a completion when an idle resumed thread reports its status", async () => {
    const h = harness();
    await h.handshake();

    const resumed = h.adapter.resume?.("thread_idle", h.ctx);
    const call = h.sent.find((message) => message.method === "thread/resume") as { id: number };
    h.notify("thread/status/changed", {
      threadId: "thread_idle",
      status: { type: "idle" },
    });
    expect(h.events.filter((event) => event.type === "turn-end")).toHaveLength(0);

    h.feed({
      jsonrpc: "2.0",
      id: call.id,
      result: {
        thread: {
          id: "thread_idle",
          sessionId: "sess_idle",
          status: { type: "idle" },
          turns: [],
        },
        initialTurnsPage: { data: [], nextCursor: null },
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(await resumed).toBe(true);
    expect(h.state().status).toBe("idle");
    expect(h.events.filter((event) => event.type === "turn-end")).toHaveLength(0);
  });

  test("reconciles a resumed completion from final output and thread idle alone", async () => {
    const h = harness();
    await h.handshake();

    const resumed = h.adapter.resume?.("thread_boundary_gap", h.ctx);
    const call = h.sent.find((message) => message.method === "thread/resume") as { id: number };
    h.notify("item/completed", {
      threadId: "thread_boundary_gap",
      turnId: "turn_boundary_gap",
      item: {
        id: "answer-boundary-gap",
        type: "agentMessage",
        text: "The work is complete.",
      },
    });
    h.notify("thread/status/changed", {
      threadId: "thread_boundary_gap",
      status: { type: "idle" },
    });
    expect(h.events.filter((event) => event.type === "turn-end")).toHaveLength(1);

    h.feed({
      jsonrpc: "2.0",
      id: call.id,
      result: {
        thread: {
          id: "thread_boundary_gap",
          sessionId: "sess_boundary_gap",
          status: { type: "idle" },
          turns: [],
        },
        initialTurnsPage: { data: [], nextCursor: null },
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(await resumed).toBe(true);
    expect(h.state().status).toBe("idle");
  });

  test("does not let resume hydration preempt a quiet-window completion", async () => {
    const h = harness({}, { completionQuietMs: 20 });
    await h.handshake();

    const resumed = h.adapter.resume?.("thread_quiet_resume", h.ctx);
    const call = h.sent.find((message) => message.method === "thread/resume") as { id: number };
    h.notify("turn/started", {
      threadId: "thread_quiet_resume",
      turn: { id: "turn_quiet_resume", status: "inProgress", items: [] },
    });
    h.notify("turn/completed", {
      threadId: "thread_quiet_resume",
      turn: { id: "turn_quiet_resume", status: "completed", items: [] },
    });

    h.feed({
      jsonrpc: "2.0",
      id: call.id,
      result: {
        thread: {
          id: "thread_quiet_resume",
          sessionId: "sess_quiet_resume",
          status: { type: "idle" },
          turns: [],
        },
        initialTurnsPage: { data: [], nextCursor: null },
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(await resumed).toBe(true);

    // Hydration is an older snapshot. The authoritative turn end owns the
    // working -> idle transition after its auto-continuation guard expires.
    expect(h.state().status).toBe("working");
    expect(h.events.filter((event) => event.type === "turn-end")).toHaveLength(0);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(h.state().status).toBe("idle");
    expect(h.events.filter((event) => event.type === "turn-end")).toHaveLength(1);
  });

  test("does not resurrect a fallback completion from a late resume snapshot", async () => {
    const h = harness({}, { completionQuietMs: 10 });
    await h.handshake();

    const resumed = h.adapter.resume?.("thread_late_snapshot", h.ctx);
    const call = h.sent.find((message) => message.method === "thread/resume") as { id: number };
    h.notify("item/completed", {
      threadId: "thread_late_snapshot",
      turnId: "turn_late_snapshot",
      item: { id: "answer-late", type: "agentMessage", text: "Done." },
    });
    h.notify("thread/status/changed", {
      threadId: "thread_late_snapshot",
      status: { type: "idle" },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.state().status).toBe("idle");

    // This older response still says active and contains an unfinished turn.
    // The live item + idle notifications must remain authoritative.
    h.feed({
      jsonrpc: "2.0",
      id: call.id,
      result: {
        thread: {
          id: "thread_late_snapshot",
          status: { type: "active" },
          turns: [
            {
              id: "turn_late_snapshot",
              status: "inProgress",
              items: [],
            },
          ],
        },
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(await resumed).toBe(true);
    expect(h.state().status).toBe("idle");
    expect(h.events.filter((event) => event.type === "turn-end")).toHaveLength(1);
  });

  test("reattaches to an active turn when a background thread is resumed", async () => {
    const h = harness();
    await h.handshake();

    const resumed = h.adapter.resume?.("thread_background", h.ctx);
    const call = h.sent.find((message) => message.method === "thread/resume") as { id: number };
    h.feed({
      jsonrpc: "2.0",
      id: call.id,
      result: {
        thread: {
          id: "thread_background",
          sessionId: "sess_background",
          status: { type: "active" },
          turns: [
            {
              id: "turn_background",
              status: "inProgress",
              items: [
                {
                  type: "userMessage",
                  id: "user-background",
                  content: [{ type: "text", text: "Finish the long-running goal" }],
                },
                {
                  type: "agentMessage",
                  id: "update-background",
                  text: "Still working on it.",
                },
              ],
            },
          ],
        },
      },
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(await resumed).toBe(true);
    expect(h.state()).toMatchObject({
      sessionId: "sess_background",
      status: "working",
    });
    expect(h.state().items).toEqual([
      expect.objectContaining({ kind: "user", text: "Finish the long-running goal" }),
      expect.objectContaining({ kind: "assistant", text: "Still working on it." }),
    ]);

    const steered = h.adapter.steer?.({ text: "continue", images: [] }, h.ctx);
    const steer = h.sent.at(-1) as { id: number };
    expect(steer).toMatchObject({
      method: "turn/steer",
      params: {
        threadId: "thread_background",
        expectedTurnId: "turn_background",
      },
    });
    h.feed({ jsonrpc: "2.0", id: steer.id, result: {} });
    await Promise.resolve();
    expect(await steered).toBe(true);
  });

  test.each(["idle", "notLoaded", "systemError"])("a %s server thread wins over an unfinished rollout", async (type) => {
    const h = harness();
    await h.handshake();
    const resumed = h.adapter.resume?.("stale-rollout", h.ctx);
    const call = h.sent.find(message => message.method === "thread/resume") as { id: number };
    h.feed({ id: call.id, result: { thread: {
      id: "stale-rollout", status: { type }, activeTurnId: "old",
      turns: [{ id: "old", status: "inProgress", items: [] }],
    } } });
    expect(await resumed).toBe(true);
    expect(h.state().status).toBe("idle");
    h.adapter.interrupt(h.ctx);
    expect(h.sent.some(message => message.method === "turn/interrupt")).toBe(false);
  });

  test("a finished latest turn supersedes an older in-progress row in paginated history", async () => {
    const h = harness();
    await h.handshake();
    const resumed = h.adapter.resume?.("paged", h.ctx);
    const call = h.sent.find(message => message.method === "thread/resume") as { id: number };
    h.feed({ id: call.id, result: {
      thread: { id: "paged", status: { type: "active" } },
      initialTurnsPage: { data: [
        { id: "new", status: "completed", items: [] },
        { id: "old", status: "inProgress", items: [] },
      ] },
    } });
    expect(await resumed).toBe(true);
    expect(h.state().status).toBe("idle");
  });

  test("ignores a stale active thread status when every stored turn is finished", async () => {
    const h = harness();
    await h.handshake();

    const resumed = h.adapter.resume?.("thread_stale", h.ctx);
    const call = h.sent.find((message) => message.method === "thread/resume") as { id: number };
    h.feed({
      jsonrpc: "2.0",
      id: call.id,
      result: {
        thread: {
          id: "thread_stale",
          status: { type: "active" },
          turns: [
            {
              id: "turn_finished",
              status: "completed",
              items: [
                {
                  type: "userMessage",
                  id: "user-finished",
                  content: [{ type: "text", text: "Already done" }],
                },
                { type: "agentMessage", id: "answer-finished", text: "Finished." },
              ],
            },
          ],
        },
      },
    });

    expect(await resumed).toBe(true);
    expect(h.state().status).toBe("idle");
    h.adapter.interrupt(h.ctx);
    expect(h.sent.some((message) => message.method === "turn/interrupt")).toBe(false);
  });

  test("lets Stop cancel a resume request that never answered", async () => {
    const h = harness();
    await h.handshake();

    const resumed = h.adapter.resume?.("thread_stuck", h.ctx);
    const call = h.sent.find((message) => message.method === "thread/resume") as { id: number };
    expect(h.state().status).toBe("working");

    h.adapter.interrupt(h.ctx);
    expect(h.sent.at(-1)).toMatchObject({
      method: "$/cancelRequest",
      params: { id: call.id },
    });
    expect(await resumed).toBe(false);
    expect(h.state().status).toBe("idle");
    expect(
      h.state().items.some((item) => item.kind === "notice" && item.tone === "error"),
    ).toBe(false);
  });

  test("startup resume keeps the saved identity without opening a provisional thread", async () => {
    const h = harness({ resumeId: "saved-startup-thread" });
    h.adapter.start(h.ctx);
    await Promise.resolve();
    h.feed({ id: 1, result: {} });
    await Promise.resolve();
    await Promise.resolve();
    h.feed({ id: "duckweed-account-read", result: { account: { type: "chatgpt" } } });
    for (let step = 0; step < 8; step++) await Promise.resolve();
    expect(h.sent.some((message) => message.method === "thread/start")).toBe(false);
    expect(h.state()).toMatchObject({ sessionId: "saved-startup-thread", status: "idle" });
    expect(h.state().capabilities?.inputs.text).toBe(true);
    await h.adapter.dispose?.(h.ctx, { preserveWork: true });
  });

  test("automatic recovery never forks a slow conversation or interrupts its live work", async () => {
    const h = harness({}, { completionQuietMs: 0, resumeTimeoutMs: 40 });
    await h.handshake();
    let reconnects = 0;
    h.ctx.reconnect = () => { reconnects += 1; return true; };
    const before = h.sent.length;
    const resumed = h.adapter.resume?.("original-running-thread", h.ctx, { allowFork: false });
    expect(await resumed).toBe(false);
    const methods = h.sent.slice(before).map((message) => message.method);
    expect(reconnects).toBe(1);
    expect(methods).toContain("thread/resume");
    for (const method of ["thread/start", "thread/fork", "turn/start", "turn/interrupt", "thread/goal/set", "thread/backgroundTerminals/clean"]) {
      expect(methods).not.toContain(method);
    }
    expect(h.state().loadingHistory).toBe(false);
    await h.adapter.dispose?.(h.ctx, { preserveWork: true });
  });

  test("times out a silent thread/resume, then hydrates a forked copy", async () => {
    const h = harness({}, { completionQuietMs: 0, resumeTimeoutMs: 40 });
    await h.handshake();

    const resumed = h.adapter.resume?.("thread_stuck_active", h.ctx);
    expect(h.state()).toMatchObject({ status: "working", loadingHistory: true });
    await new Promise((resolve) => setTimeout(resolve, 70));

    const fork = h.sent.find((message) => message.method === "thread/fork") as {
      id: number;
      params: Record<string, unknown>;
    };
    expect(fork.params).toMatchObject({
      threadId: "thread_stuck_active",
    });
    h.feed({ jsonrpc: "2.0", id: fork.id, result: { thread: { id: "thread_copy" } } });
    await Promise.resolve();
    await Promise.resolve();

    const resumes = h.sent.filter((message) => message.method === "thread/resume") as {
      id: number;
      params: Record<string, unknown>;
    }[];
    expect(resumes).toHaveLength(2);
    expect(resumes[1]?.params.threadId).toBe("thread_copy");
    h.feed({
      jsonrpc: "2.0",
      id: resumes[1]!.id,
      result: {
        thread: {
          id: "thread_copy",
          sessionId: "sess_copy",
          status: { type: "idle" },
          turns: [],
        },
        initialTurnsPage: {
          data: [
            {
              id: "turn-copy",
              status: "completed",
              items: [
                {
                  type: "userMessage",
                  id: "user-copy",
                  content: [{ type: "text", text: "Keep going from the copy" }],
                },
                { type: "agentMessage", id: "answer-copy", text: "Copied." },
              ],
            },
          ],
          nextCursor: null,
        },
      },
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(await resumed).toBe(true);
    expect(h.state()).toMatchObject({
      status: "idle",
      loadingHistory: false,
      sessionId: "sess_copy",
    });
    expect(h.state().items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "notice",
          tone: "info",
          text: "Codex did not resume that conversation, so Duckweed opened a copy of it.",
        }),
        expect.objectContaining({ kind: "user", text: "Keep going from the copy" }),
        expect.objectContaining({ kind: "assistant", text: "Copied." }),
      ]),
    );
  });

  test("keeps the first history page when later transcript pages never answer", async () => {
    const h = harness({}, { completionQuietMs: 0, resumeTimeoutMs: 40 });
    await h.handshake();

    const resumed = h.adapter.resume?.("thread_paged_hang", h.ctx);
    const resumeCall = h.sent.find((message) => message.method === "thread/resume") as {
      id: number;
    };
    h.feed({
      jsonrpc: "2.0",
      id: resumeCall.id,
      result: {
        thread: {
          id: "thread_paged_hang",
          sessionId: "sess_paged_hang",
          status: { type: "idle" },
          turns: [],
        },
        initialTurnsPage: {
          data: [
            {
              id: "turn-new",
              status: "completed",
              items: [
                {
                  type: "userMessage",
                  id: "user-new",
                  content: [{ type: "text", text: "Inspect the latest layout" }],
                },
                { type: "agentMessage", id: "answer-new", text: "The latest layout is fine." },
              ],
            },
          ],
          nextCursor: "older-turns",
        },
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(h.sent.some((message) => message.method === "thread/turns/list")).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 70));
    expect(await resumed).toBe(true);
    expect(h.state()).toMatchObject({
      status: "idle",
      loadingHistory: false,
      sessionId: "sess_paged_hang",
    });
    expect(h.state().items).toEqual([
      expect.objectContaining({ kind: "user", text: "Inspect the latest layout" }),
      expect.objectContaining({ kind: "assistant", text: "The latest layout is fine." }),
    ]);
    expect(h.sent.some((message) => message.method === "thread/fork")).toBe(false);
  });

  test("does not fork when thread/resume returns an application error", async () => {
    const h = harness({}, { completionQuietMs: 0, resumeTimeoutMs: 40 });
    await h.handshake();
    const resumed = h.adapter.resume?.("gone", h.ctx);
    const call = h.sent.find((message) => message.method === "thread/resume") as { id: number };
    h.feed({ jsonrpc: "2.0", id: call.id, error: { message: "thread not found" } });
    await Promise.resolve();
    await Promise.resolve();
    expect(await resumed).toBe(false);
    expect(h.sent.some((message) => message.method === "thread/fork")).toBe(false);
    expect(h.state().items.at(-1)).toMatchObject({
      kind: "notice",
      tone: "error",
      text: "thread not found",
    });
    expect(h.state()).toMatchObject({ status: "idle", loadingHistory: false });
  });

  test.each([false, true])("opens summary history before tool details arrive, with a new turn: %s", async (startNewTurn) => {
    const h = harness();
    await h.handshake();
    const resumed = h.adapter.resume?.("summary-thread", h.ctx);
    const request = h.sent.findLast((message) => message.method === "thread/resume")!;
    const user = { type: "userMessage", id: "stored-user", content: [{ type: "text", text: "Inspect the project" }] };
    const answer = { type: "agentMessage", id: "stored-answer", text: "Inspection complete." };
    h.feed({ id: request.id, result: {
      thread: { id: "summary-thread", turns: [] },
      initialTurnsPage: { data: [{ id: "stored-turn", status: "completed", itemsView: "summary", items: [user, answer] }], nextCursor: null },
    } });
    expect(await resumed).toBe(true);
    expect(h.state()).toMatchObject({ loadingHistory: false, status: "idle" });
    expect(h.state().items).toEqual([
      expect.objectContaining({ kind: "user", text: "Inspect the project" }),
      expect.objectContaining({ kind: "assistant", text: "Inspection complete." }),
    ]);
    const details = h.sent.findLast((message) => message.method === "thread/items/list")!;
    expect(details.params).toMatchObject({ limit: 25, sortDirection: "desc" });
    if (startNewTurn) h.adapter.prompt({ text: "Now fix it", images: [] }, h.ctx);
    h.feed({ id: details.id, result: { data: [
      { turnId: "stored-turn", item: answer },
      { turnId: "stored-turn", item: { type: "commandExecution", id: "stored-tool", command: "rg --files", status: "completed", aggregatedOutput: "src/main.ts" } },
      { turnId: "stored-turn", item: user },
    ], nextCursor: null } });
    await Promise.resolve();
    await Promise.resolve();
    if (startNewTurn) {
      expect(h.state().status).toBe("working");
      expect(h.state().items.at(-1)).toMatchObject({ kind: "user", text: "Now fix it" });
      expect(h.state().items.some((item) => item.kind === "tool")).toBe(false);
    } else {
      expect(h.state().items.map((item) => item.kind)).toEqual(["user", "tool", "assistant"]);
      expect(h.state().status).toBe("idle");
    }
  });

  test("says so when a thread cannot be resumed", async () => {
    const h = harness();
    await h.handshake();
    const resumed = h.adapter.resume?.("gone", h.ctx);
    const call = h.sent.find((message) => message.method === "thread/resume") as { id: number };
    h.feed({ jsonrpc: "2.0", id: call.id, error: { message: "thread not found" } });
    await Promise.resolve();
    await Promise.resolve();
    expect(await resumed).toBe(false);
    expect(h.state().items.at(-1)).toMatchObject({
      kind: "notice",
      tone: "error",
      text: "thread not found",
    });
    expect(h.state().status).toBe("idle");
  });

  test("reconciles child status from wait, closeAgent, sendInput, thread/closed, and hydration", async () => {
    const h = harness({}, { completionQuietMs: 0, childPollIntervalMs: 0 });
    await h.handshake();
    h.notify("item/completed", {
      threadId: "thread_1",
      item: {
        id: "spawn-1",
        type: "collabAgentToolCall",
        tool: "spawnAgent",
        status: "completed",
        receiverThreadIds: ["thread_child_a"],
        prompt: "Inspect parser",
        agentsStates: { thread_child_a: { status: "running" } },
      },
    });
    expect(h.state().items.find((item) => item.kind === "tool" && item.callId === "spawn-1"))
      .toMatchObject({ status: "running" });

    // `wait` reporting completed settles the spawned child row while keeping wait out of the fleet.
    h.notify("item/completed", {
      threadId: "thread_1",
      item: {
        id: "wait-1",
        type: "collabAgentToolCall",
        tool: "wait",
        status: "completed",
        receiverThreadIds: ["thread_child_a"],
        agentsStates: { thread_child_a: { status: "completed", message: "Parser looks clean" } },
      },
    });
    expect(h.state().items.find((item) => item.kind === "tool" && item.callId === "spawn-1"))
      .toMatchObject({ status: "done", subagent: { activity: "Parser looks clean" } });

    // `sendInput` reopens the child, and `errored` on a later wait marks it failed.
    h.notify("item/completed", {
      threadId: "thread_1",
      item: {
        id: "send-1",
        type: "collabAgentToolCall",
        tool: "sendInput",
        status: "completed",
        receiverThreadIds: ["thread_child_a"],
        agentsStates: { thread_child_a: { status: "running" } },
      },
    });
    expect(h.state().items.find((item) => item.kind === "tool" && item.callId === "spawn-1"))
      .toMatchObject({ status: "running" });

    h.notify("item/completed", {
      threadId: "thread_1",
      item: {
        id: "wait-2",
        type: "collabAgentToolCall",
        tool: "wait",
        status: "completed",
        receiverThreadIds: ["thread_child_a"],
        agentsStates: { thread_child_a: { status: "errored", message: "Tests failed" } },
      },
    });
    expect(h.state().items.find((item) => item.kind === "tool" && item.callId === "spawn-1"))
      .toMatchObject({ status: "error", subagent: { activity: "Tests failed" } });

    // `resumeAgent` reopens it again, and `thread/closed` settles it cleanly.
    h.notify("item/completed", {
      threadId: "thread_1",
      item: {
        id: "resume-1",
        type: "collabAgentToolCall",
        tool: "resumeAgent",
        status: "completed",
        receiverThreadIds: ["thread_child_a"],
      },
    });
    expect(h.state().items.find((item) => item.kind === "tool" && item.callId === "spawn-1"))
      .toMatchObject({ status: "running" });

    h.notify("thread/closed", { threadId: "thread_child_a" });
    expect(h.state().items.find((item) => item.kind === "tool" && item.callId === "spawn-1"))
      .toMatchObject({ status: "done" });
  });

  test("allows thread/read hydration to settle a running child when no newer live status arrived", async () => {
    const h = harness({}, { completionQuietMs: 0, childPollIntervalMs: 0 });
    await h.handshake();
    h.notify("item/completed", {
      threadId: "thread_1",
      item: {
        id: "spawn-hydrate-settle",
        type: "collabAgentToolCall",
        tool: "spawnAgent",
        status: "completed",
        receiverThreadIds: ["thread_child_silent"],
        prompt: "Check build",
        agentsStates: { thread_child_silent: { status: "running" } },
      },
    });
    const read = h.sent.findLast((message) => message.method === "thread/read") as { id: number };
    h.feed({
      jsonrpc: "2.0",
      id: read.id,
      result: {
        thread: {
          id: "thread_child_silent",
          status: { type: "notLoaded" },
          turns: [{ id: "t-1", status: "completed", items: [] }],
        },
      },
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(h.state().items.find((item) => item.kind === "tool" && item.callId === "spawn-hydrate-settle"))
      .toMatchObject({ status: "done" });
  });

  describe("multi-agent v2 fleets", () => {
    type Harness = ReturnType<typeof harness>;
    interface FakeThread {
      status: string;
      /** Items of the child's own turn, as `thread/turns/list` returns them. */
      items?: Record<string, unknown>[];
      turnStatus?: string;
    }

    const activity = (
      id: string,
      kind: string,
      agentThreadId: string,
      agentPath: string,
    ) => ({ id, type: "subAgentActivity", kind, agentThreadId, agentPath });

    const rootActivity = (h: Harness, ...args: Parameters<typeof activity>) =>
      h.notify("item/completed", { threadId: "thread_1", item: activity(...args) });

    const row = (h: Harness, callId: string) =>
      h.state().items.find((item) => item.kind === "tool" && item.callId === callId);

    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    /** Answer every child read the adapter sends, like a running app-server. */
    function serveThreads(h: Harness, threads: Record<string, FakeThread>) {
      const answered = new Set<unknown>();
      const reads: string[] = [];
      const pump = () => {
        for (const message of [...h.sent]) {
          if (answered.has(message.id) || typeof message.method !== "string") continue;
          const params = message.params as { threadId?: string } | undefined;
          const thread = params?.threadId ? threads[params.threadId] : undefined;
          if (!thread) continue;
          if (message.method === "thread/read") {
            answered.add(message.id);
            reads.push(params!.threadId!);
            h.feed({
              jsonrpc: "2.0",
              id: message.id,
              result: {
                thread: {
                  id: params!.threadId,
                  parentThreadId: "thread_1",
                  status: { type: thread.status },
                  turns: [],
                },
              },
            });
          } else if (message.method === "thread/turns/list") {
            answered.add(message.id);
            h.feed({
              jsonrpc: "2.0",
              id: message.id,
              result: {
                data: [
                  {
                    id: `turn-${params!.threadId}`,
                    status: thread.turnStatus ?? "completed",
                    items: thread.items ?? [],
                  },
                ],
                nextCursor: null,
              },
            });
          }
        }
      };
      const run = async (ms: number) => {
        const deadline = performance.now() + ms;
        while (performance.now() < deadline) {
          pump();
          await wait(1);
        }
        pump();
        await wait(1);
      };
      return { pump, run, reads };
    }

    test("shares four read slots across 60 children and terminal scans, loading detail on demand", async () => {
      const h = harness({}, { childPollIntervalMs: 0, childStreamPublishMs: 125 });
      await h.handshake();
      for (let i = 0; i < 60; i++) {
        rootActivity(h, "call-" + i, "started", "worker-" + i, "/root/w" + i);
      }
      const scan = h.adapter.refreshTasks!(h.ctx);
      const answered = new Set<unknown>();
      const pendingReads = () => h.sent.filter(message => !answered.has(message.id) &&
        ["thread/read", "thread/turns/list", "thread/backgroundTerminals/list"].includes(String(message.method)));
      expect(pendingReads()).toHaveLength(4);
      // An incoming request must not wait behind background work.
      h.feed({ id: "control", method: "unknown/request", params: {} });
      expect(h.sent.at(-1)).toMatchObject({ id: "control", error: { code: -32601 } });
      const terminals = new Set<string>();
      const children = new Set<string>();
      for (let step = 0; step < 100; step++) {
        const batch = pendingReads();
        if (!batch.length) break;
        expect(batch.length).toBeLessThanOrEqual(4);
        for (const message of batch) {
          answered.add(message.id);
          const { threadId } = message.params as { threadId: string };
          if (message.method === "thread/read") {
            children.add(threadId);
            h.feed({ id: message.id, result: { thread: {
              id: threadId, status: { type: "active" }, currentTurnId: "turn-" + threadId,
            } } });
          } else {
            expect(message.method).toBe("thread/backgroundTerminals/list");
            terminals.add(threadId);
            h.feed({ id: message.id, result: { data: threadId === "worker-59" ? [{ processId: "build" }] : [] } });
          }
        }
        for (let tick = 0; tick < 10; tick++) await Promise.resolve();
      }
      expect(children.size).toBe(60);
      expect(terminals.size).toBe(61);
      expect(await scan).toHaveLength(1);
      const inspected = h.adapter.inspectSubagent!("call-59", "worker-59", h.ctx);
      h.feed({ id: pendingReads()[0].id, result: { thread: { status: { type: "active" } } } });
      await Promise.resolve();
      const page = pendingReads().at(-1)!;
      expect(page).toMatchObject({
        method: "thread/turns/list", params: { threadId: "worker-59", limit: 8, itemsView: "full" },
      });
      h.feed({ id: page.id, result: { data: [{ id: "turn", items: [
        { type: "agentMessage", id: "answer", text: "Latest detail" },
      ] }] } });
      expect(await inspected).toBeTrue();
      expect(row(h, "call-59")).toMatchObject({ subagent: { items: [{ text: "Latest detail" }] } });
      await h.adapter.dispose?.(h.ctx, { preserveWork: true });
    });

    test("rotates status checks through 48 quiet children and ignores stale reads", async () => {
      jest.useFakeTimers();
      const h = harness({}, { childPollIntervalMs: 2500 });
      try {
        await h.handshake();
        const threads: Record<string, FakeThread> = {};
        const server = serveThreads(h, threads);
        for (let i = 0; i < 48; i++) {
          threads["w" + i] = { status: "active", turnStatus: "inProgress" };
          rootActivity(h, "call" + i, "started", "w" + i, "/root/w" + i);
        }
        async function drain() {
          for (let round = 0; round < 40; round++) {
            server.pump();
            for (let tick = 0; tick < 6; tick++) await Promise.resolve();
          }
        }
        await drain();
        expect(h.sent.filter(m => m.method === "thread/turns/list")).toHaveLength(48);
        expect(h.sent.find(m => m.method === "thread/turns/list")?.params)
          .toMatchObject({ limit: 1, itemsView: "summary" });
        for (const thread of Object.values(threads)) thread.status = "idle";
        for (let i = 0; i < 6; i++) {
          const before = server.reads.length;
          jest.advanceTimersByTime(2500);
          if (!i) h.notify("turn/started", { threadId: "w0", turn: { id: "new" } });
          await drain();
          expect(server.reads.length - before).toBe(8);
        }
        expect(row(h, "call0")).toMatchObject({ status: "running" });
        expect(h.state().items.filter(item => item.kind === "tool" && item.status === "done")).toHaveLength(47);
      } finally {
        await h.adapter.dispose?.(h.ctx, { preserveWork: true });
        jest.useRealTimers();
      }
    });

    test("a delayed child snapshot cannot erase newer streaming text", async () => {
      const h = harness({}, { childPollIntervalMs: 0 });
      await h.handshake();
      rootActivity(h, "task", "started", "worker", "/root/worker");
      const server = serveThreads(h, { worker: { status: "active", turnStatus: "inProgress" } });
      server.pump();
      await Promise.resolve();
      h.notify("item/agentMessage/delta", { threadId: "worker", itemId: "text", delta: "Still here" });
      server.pump();
      await Promise.resolve();
      expect(row(h, "task")).toMatchObject({ subagent: { items: [{ text: "Still here" }] } });
      await h.adapter.dispose?.(h.ctx, { preserveWork: true });
    });

    test("disconnect discards queued reads without sending them to the old proxy", async () => {
      const h = harness({}, { childPollIntervalMs: 0 });
      await h.handshake();
      for (let i = 0; i < 50; i++) rootActivity(h, "call" + i, "started", "w" + i, "/root/w" + i);
      const scan = h.adapter.refreshTasks!(h.ctx);
      h.adapter.connectionLost!(h.ctx);
      await expect(scan).rejects.toMatchObject({ code: "duckweed_closed" });
      await h.adapter.dispose?.(h.ctx, { preserveWork: true });
      expect(h.sent.filter(m => m.method === "thread/read")).toHaveLength(4);
      expect(h.sent.some(m => m.method === "thread/backgroundTerminals/list")).toBeFalse();
    });

    test("settles siblings that messaged each other and then stops asking", async () => {
      // Recorded from a real run: every child had finished, but each child's
      // transcript held `interacted` rows for the siblings it had messaged.
      const h = harness({}, { completionQuietMs: 0, childPollIntervalMs: 5 });
      await h.handshake();
      const threads: Record<string, FakeThread> = {
        hooke: {
          status: "active",
          items: [activity("h1", "interacted", "huygens", "/root/alinhamento")],
        },
        huygens: {
          status: "active",
          items: [
            activity("y1", "interacted", "ptolemy", "/root/som"),
            activity("y2", "interacted", "hooke", "/root/mecanismo"),
            activity("y3", "interacted", "thread_1", "/root"),
          ],
        },
        ptolemy: {
          status: "active",
          items: [activity("p1", "interacted", "huygens", "/root/alinhamento")],
        },
      };
      const server = serveThreads(h, threads);

      rootActivity(h, "call_hooke", "started", "hooke", "/root/mecanismo");
      rootActivity(h, "call_huygens", "started", "huygens", "/root/alinhamento");
      rootActivity(h, "call_ptolemy", "started", "ptolemy", "/root/som");
      await server.run(20);
      for (const callId of ["call_hooke", "call_huygens", "call_ptolemy"]) {
        expect(row(h, callId)).toMatchObject({ tool: "task", status: "running" });
      }

      for (const id of ["ptolemy", "hooke", "huygens"]) {
        threads[id].status = "idle";
        // Codex reuses this id for every completion.
        rootActivity(h, "subagent-completed", "completed", id, threads[id].items![0].agentPath as string);
      }
      await server.run(60);

      for (const callId of ["call_hooke", "call_huygens", "call_ptolemy"]) {
        expect(row(h, callId)).toMatchObject({ tool: "task", status: "done" });
      }
      expect(h.state().items.filter((item) => item.kind === "tool" && item.tool === "task"))
        .toHaveLength(3);

      // Replaying one transcript used to reopen its siblings, whose polls
      // replayed theirs in turn, forever.
      const readsOnceSettled = server.reads.length;
      await server.run(60);
      expect(server.reads.length).toBe(readsOnceSettled);
      for (const callId of ["call_hooke", "call_huygens", "call_ptolemy"]) {
        expect(row(h, callId)).toMatchObject({ status: "done" });
      }
      await h.adapter.dispose?.(h.ctx);
    });

    test("records a message to a sibling as a note in the sender's transcript", async () => {
      const h = harness({}, { completionQuietMs: 0, childPollIntervalMs: 0 });
      await h.handshake();
      rootActivity(h, "call_a", "started", "agent_a", "/root/a");
      rootActivity(h, "call_b", "started", "agent_b", "/root/b");
      rootActivity(h, "subagent-completed", "completed", "agent_b", "/root/b");
      expect(row(h, "call_b")).toMatchObject({ status: "done" });

      h.notify("item/completed", {
        threadId: "agent_a",
        item: activity("a-to-b", "interacted", "agent_b", "/root/b"),
      });

      expect(row(h, "call_b")).toMatchObject({ status: "done" });
      expect(row(h, "call_a")).toMatchObject({ status: "running" });
      const nested = subagentForCallId(h.state().items, "call_a")?.items ?? [];
      expect(nested).toMatchObject([
        { kind: "tool", tool: "other", title: "Messaged /root/b", status: "done" },
      ]);
      h.notify("item/completed", {
        threadId: "agent_a",
        item: activity("a-to-root", "interacted", "thread_1", "/root"),
      });
      const { items } = h.state();
      expect(subagentInteractions(items, subagentsForTurn(items))).toMatchObject([
        { from: "call_a", to: "call_b", kind: "message", text: "" },
        { from: "call_a", to: "root", kind: "message", text: "" },
      ]);
      // The sibling keeps exactly one row, in the root transcript.
      expect(h.state().items.filter((item) => item.kind === "tool" && item.tool === "task"))
        .toHaveLength(2);
    });

    test("asks the thread whether a message restarted a finished child", async () => {
      const h = harness({}, { completionQuietMs: 0, childPollIntervalMs: 5 });
      await h.handshake();
      const threads: Record<string, FakeThread> = { reviewer: { status: "active" } };
      const server = serveThreads(h, threads);
      rootActivity(h, "call_reviewer", "started", "reviewer", "/root/reviewer");
      await server.run(10);
      threads.reviewer.status = "idle";
      rootActivity(h, "subagent-completed", "completed", "reviewer", "/root/reviewer");
      await server.run(20);
      expect(row(h, "call_reviewer")).toMatchObject({ status: "done" });

      // `send_message` only queues mail: the child stays finished.
      const readsBefore = server.reads.length;
      rootActivity(h, "call_message", "interacted", "reviewer", "/root/reviewer");
      expect(row(h, "call_reviewer")).toMatchObject({ status: "done" });
      await server.run(30);
      expect(server.reads.length).toBeGreaterThan(readsBefore);
      expect(row(h, "call_reviewer")).toMatchObject({ status: "done" });

      // `followup_task` starts a turn, which the thread itself confirms even
      // when its turn/started notification never arrives.
      threads.reviewer.status = "active";
      threads.reviewer.turnStatus = "inProgress";
      rootActivity(h, "call_followup", "interacted", "reviewer", "/root/reviewer");
      await server.run(30);
      expect(row(h, "call_reviewer")).toMatchObject({ status: "running" });

      threads.reviewer.status = "idle";
      threads.reviewer.turnStatus = "completed";
      await server.run(30);
      expect(row(h, "call_reviewer")).toMatchObject({ status: "done" });
      await h.adapter.dispose?.(h.ctx);
    });

    test("does not reopen a completed child from a snapshot that lags its completion", async () => {
      const h = harness({}, { completionQuietMs: 0, childPollIntervalMs: 0 });
      await h.handshake();
      const server = serveThreads(h, { racer: { status: "active", turnStatus: "inProgress" } });
      rootActivity(h, "call_racer", "started", "racer", "/root/racer");
      await server.run(10);
      // The read this completion triggers still finds the turn open: the
      // server has not finished closing it.
      const readsBefore = server.reads.length;
      rootActivity(h, "subagent-completed", "completed", "racer", "/root/racer");
      await server.run(10);

      expect(server.reads.length).toBeGreaterThan(readsBefore);
      expect(row(h, "call_racer")).toMatchObject({ status: "done" });
    });

    test("trusts an idle thread over a turn its rollout never closed", async () => {
      const h = harness({}, { completionQuietMs: 0, childPollIntervalMs: 0 });
      await h.handshake();
      rootActivity(h, "call_stale", "started", "stale", "/root/stale");
      expect(row(h, "call_stale")).toMatchObject({ status: "running" });
      // The server crashed mid-turn earlier: the rollout never closed the
      // turn, but the thread that would run it is idle.
      const server = serveThreads(h, { stale: { status: "idle", turnStatus: "inProgress" } });
      await server.run(10);

      expect(row(h, "call_stale")).toMatchObject({ status: "done" });
    });

    test("does not settle a child from a read that beat its first turn", async () => {
      const h = harness({}, { completionQuietMs: 0, childPollIntervalMs: 5, childSettleGraceMs: 60 });
      await h.handshake();
      // Codex records the spawn before the child's first turn starts, so the
      // thread still reads idle for a moment.
      const threads: Record<string, FakeThread> = { fresh: { status: "idle" } };
      const server = serveThreads(h, threads);
      // A busy test runner can delay a 25 ms timer beyond the 60 ms
      // grace period. Keep the clock that gates settlement independent.
      const start = Date.now();
      const clock = jest.spyOn(Date, "now").mockReturnValue(start);
      try {
        rootActivity(h, "call_fresh", "started", "fresh", "/root/fresh");
        clock.mockReturnValue(start + 25);
        await server.run(25);
        expect(server.reads.length).toBeGreaterThan(0);
        expect(row(h, "call_fresh")).toMatchObject({ status: "running" });

        clock.mockReturnValue(start + 105);
        await server.run(80);
        expect(row(h, "call_fresh")).toMatchObject({ status: "done" });
      } finally {
        clock.mockRestore();
        await h.adapter.dispose?.(h.ctx);
      }
    });

    test("does not read a newly created thread as finished work", async () => {
      const h = harness({}, { completionQuietMs: 0, childPollIntervalMs: 0 });
      await h.handshake();
      rootActivity(h, "call_new", "started", "newborn", "/root/newborn");
      h.notify("thread/started", {
        thread: { id: "newborn", parentThreadId: "thread_1", status: { type: "idle" } },
      });
      expect(row(h, "call_new")).toMatchObject({ status: "running" });
    });

    test("settles a child whose every notification was missed", async () => {
      const h = harness({}, { completionQuietMs: 0, childPollIntervalMs: 5 });
      await h.handshake();
      const threads: Record<string, FakeThread> = { silent: { status: "active" } };
      const server = serveThreads(h, threads);
      rootActivity(h, "call_silent", "started", "silent", "/root/silent");
      await server.run(20);
      expect(row(h, "call_silent")).toMatchObject({ status: "running" });

      threads.silent.status = "idle";
      await server.run(30);
      expect(row(h, "call_silent")).toMatchObject({ status: "done" });

      const readsOnceSettled = server.reads.length;
      await server.run(30);
      expect(server.reads.length).toBe(readsOnceSettled);
      await h.adapter.dispose?.(h.ctx);
    });

    test("checks the fleet as soon as the parent turn ends", async () => {
      // A long interval: only the turn boundary can trigger this read.
      const h = harness({}, { completionQuietMs: 0, childPollIntervalMs: 60_000 });
      await h.handshake();
      const threads: Record<string, FakeThread> = { worker: { status: "active" } };
      const server = serveThreads(h, threads);
      h.adapter.prompt({ text: "delegate this", images: [] }, h.ctx);
      h.notify("turn/started", { threadId: "thread_1", turn: { id: "turn_parent" } });
      rootActivity(h, "call_worker", "started", "worker", "/root/worker");
      await server.run(10);
      expect(row(h, "call_worker")).toMatchObject({ status: "running" });

      threads.worker.status = "idle";
      h.notify("turn/completed", { threadId: "thread_1", turn: { id: "turn_parent" } });
      await server.run(10);

      expect(row(h, "call_worker")).toMatchObject({ status: "done" });
      expect(h.state().status).toBe("idle");
      await h.adapter.dispose?.(h.ctx);
    });

    test("keeps one row per child when history starts at their completions", async () => {
      const h = harness({}, { completionQuietMs: 0, childPollIntervalMs: 0 });
      await h.handshake();
      const resumed = h.adapter.resume?.("fleet-tail", h.ctx);
      const resume = h.sent.findLast((message) => message.method === "thread/resume")!;
      h.feed({ id: resume.id, result: {
        thread: { id: "fleet-tail", status: { type: "idle" } },
        initialTurnsPage: {
          data: [{
            id: "tail",
            status: "completed",
            itemsView: "full",
            items: [
              // The spawns fell outside the bounded history page.
              activity("subagent-completed", "completed", "first", "/root/first"),
              activity("subagent-completed", "completed", "second", "/root/second"),
              activity("call_mail", "interacted", "second", "/root/second"),
            ],
          }],
          nextCursor: null,
        },
      } });
      expect(await resumed).toBe(true);

      const tasks = h.state().items.filter((item) => item.kind === "tool" && item.tool === "task");
      expect(tasks).toHaveLength(2);
      expect(subagentForCallId(h.state().items, "codex-child:first"))
        .toMatchObject({ threadId: "first", status: "done" });
      // Mail delivered after a completion does not make the child run again.
      expect(subagentForCallId(h.state().items, "codex-child:second"))
        .toMatchObject({ threadId: "second", status: "done" });
    });

    test("lets the thread listing correct what a replayed transcript implied", async () => {
      const h = harness({}, { completionQuietMs: 0, childPollIntervalMs: 0 });
      await h.handshake();
      const resumed = h.adapter.resume?.("fleet-old", h.ctx);
      const resume = h.sent.findLast((message) => message.method === "thread/resume")!;
      h.feed({ id: resume.id, result: {
        thread: { id: "fleet-old", status: { type: "idle" } },
        initialTurnsPage: {
          data: [{
            id: "old",
            status: "completed",
            itemsView: "full",
            // The session ended before this child reported back.
            items: [activity("call_lost", "started", "lost", "/root/lost")],
          }],
          nextCursor: null,
        },
      } });
      expect(await resumed).toBe(true);
      expect(row(h, "call_lost")).toMatchObject({ status: "running" });

      const discovery = h.sent.findLast((message) => message.method === "thread/list")!;
      h.feed({ id: discovery.id, result: { data: [
        { id: "lost", parentThreadId: "fleet-old", agentNickname: "Curie", status: { type: "notLoaded" } },
      ] } });
      await Promise.resolve();
      await Promise.resolve();

      expect(row(h, "call_lost")).toMatchObject({ status: "done", subagent: { label: "Curie" } });
    });
  });
});

describe("Codex combined audio recovery", () => {
  const error = { codexErrorInfo: "badRequest", message: "The combined audio input is too large. Please shorten the recordings or send fewer recordings together." };
  const root = { threadId: "thread_1", turnId: "failed-audio" };
  const failure = { ...root, error, willRetry: false };
  const copy = { threadId: "copy", path: "copy.jsonl", removed: 20 };

  async function active(recoverAudio = async () => copy) {
    const h = harness({}, { recoverAudio, completionQuietMs: 0 });
    await h.handshake();
    h.adapter.prompt({ text: "Analyze this recording", images: [] }, h.ctx);
    h.feed({ id: h.sent.at(-1)?.id, result: { turn: { id: root.turnId, status: "inProgress" } } });
    h.notify("turn/started", { threadId: root.threadId, turn: { id: root.turnId } });
    return h;
  }

  async function answerRead(h: Awaited<ReturnType<typeof active>>) {
    expect(h.sent.at(-1)?.method).toBe("thread/read");
    h.feed({ id: h.sent.at(-1)?.id, result: { thread: { id: root.threadId, path: "original.jsonl" } } });
    await Bun.sleep(0);
  }

  test("systemError then terminal error and completion recover once and keep the same pane working", async () => {
    const recover = jest.fn(async () => copy);
    const h = await active(recover);
    h.notify("thread/status/changed", { threadId: root.threadId, status: { type: "systemError" } });
    h.notify("error", failure);
    h.notify("error", failure);
    h.notify("thread/status/changed", { threadId: root.threadId, status: { type: "idle" } });
    h.notify("turn/completed", { threadId: root.threadId, turn: { id: root.turnId, status: "failed", error } });
    await answerRead(h);
    expect(recover).toHaveBeenCalledTimes(1);
    expect(recover).toHaveBeenCalledWith({ ...root, path: "original.jsonl", codexHome: null });
    expect(h.sent.at(-1)).toMatchObject({ method: "thread/resume", params: {
      threadId: "copy", path: "copy.jsonl", excludeTurns: true,
    } });
    h.feed({ id: h.sent.at(-1)?.id, result: { thread: { id: "copy" } } });
    await Bun.sleep(0);
    expect(h.state()).toMatchObject({ status: "working", sessionId: "copy" });
    expect(h.events.filter(e => e.type === "user")).toHaveLength(1);
    expect(h.events.filter(e => e.type === "turn-end")).toHaveLength(0);
    expect(h.sent.at(-1)).toMatchObject({ method: "turn/start", params: {
      threadId: "copy", model: "gpt-5.6-sol", effort: "high",
      input: [{ type: "text", text: expect.stringContaining("Continue the latest user request") }],
    } });
    h.feed({ id: h.sent.at(-1)?.id, result: { turn: { id: "second", status: "inProgress" } } });
    h.notify("turn/started", { threadId: "copy", turn: { id: "second" } });
    h.notify("error", { ...failure, threadId: "copy", turnId: "second" });
    expect(h.sent.filter(r => r.method === "thread/read")).toHaveLength(1);
    expect(h.events.filter(e => e.type === "turn-end")).toHaveLength(1);
    expect(h.state().status).toBe("idle");
  });

  test("normal activity, unrelated, stale, child and retryable errors never start recovery", async () => {
    const h = await active();
    h.notify("item/agentMessage/delta", { ...root, itemId: "text", delta: error.message });
    h.notify("error", { ...failure, threadId: "other" });
    h.notify("error", { ...failure, turnId: "previous" });
    h.notify("error", { ...failure, willRetry: true });
    expect(h.state().status).toBe("working");
    h.notify("error", { ...failure, error: { ...error, message: "Invalid parameter." } });
    expect(h.state().status).toBe("idle");
    expect(h.sent.some(r => r.method === "thread/read")).toBe(false);
    const normal = await active();
    normal.notify("turn/completed", { threadId: root.threadId, turn: { id: root.turnId, status: "completed" } });
    normal.notify("error", failure);
    expect(normal.sent.some(r => r.method === "thread/read")).toBe(false);
  });

  test("a failed completion alone can recover, but Stop cancels the continuation", async () => {
    const h = await active();
    h.notify("turn/completed", { threadId: root.threadId, turn: { id: root.turnId, status: "failed", error } });
    h.adapter.interrupt(h.ctx);
    await answerRead(h);
    expect(h.sent.some(r => r.method === "thread/resume")).toBe(false);
    expect(h.state()).toMatchObject({ sessionId: "sess_1", status: "idle" });
  });

  test("another live turn on the original cancels a pending recovery", async () => {
    const h = await active();
    h.notify("error", failure);
    h.notify("turn/started", { threadId: root.threadId, turn: { id: "already-running" } });
    await answerRead(h);
    expect(h.sent.some(r => r.method === "thread/resume")).toBe(false);
    expect(h.state()).toMatchObject({ sessionId: "sess_1", status: "working" });
  });

  test("a mismatched resume never receives the continuation", async () => {
    const h = await active();
    h.notify("error", failure);
    await answerRead(h);
    h.feed({ id: h.sent.at(-1)?.id, result: { thread: { id: "another" } } });
    await Bun.sleep(0);
    expect(h.sent.filter(r => r.method === "turn/start")).toHaveLength(1);
    expect(h.state()).toMatchObject({ sessionId: "sess_1", status: "idle" });
  });

  test("a copy failure leaves the original selected and ends the turn", async () => {
    const h = await active(async () => { throw new Error("No saved audio"); });
    h.notify("error", failure);
    await answerRead(h);
    expect(h.state()).toMatchObject({ sessionId: "sess_1", status: "idle" });
    expect(h.events).toContainEqual(expect.objectContaining({ type: "notice", tone: "error", text: expect.stringContaining("No saved audio") }));
    expect(h.sent.filter(r => r.method === "turn/start")).toHaveLength(1);
  });
});
