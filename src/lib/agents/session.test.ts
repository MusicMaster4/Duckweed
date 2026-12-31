import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { deliverDueMessageQueues, matchesScheduleDestination, scheduleDestination } from "../scheduledSend";
import { workStatusLabel } from "../agentWorkDuration";
import type { AgentFrame, AgentSpawnOptions } from "../ipc";
import { agentHasCloseBlockingWork, waitingForBackgroundWork } from "./activity";
import { AGENT_PROGRAMS, parseAgentLaunch, projectAgentLaunch, type AgentLaunch } from "./launch";
import type { AgentImageAttachment } from "./types";
import { startAutomaticApprovals } from "./automaticApproval";

const store = new Map<string, string>();
const stubWindow = {
  __TAURI_INTERNALS__: {},
  requestAnimationFrame: (callback: FrameRequestCallback) => {
    callback(0);
    return 0;
  },
  cancelAnimationFrame: () => {},
  setTimeout: globalThis.setTimeout.bind(globalThis),
  clearTimeout: globalThis.clearTimeout.bind(globalThis),
  localStorage: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => store.clear(),
    key: (index: number) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  },
};
Object.defineProperty(globalThis, "window", { value: stubWindow, configurable: true });

const sent: string[] = [];
const incidents: Record<string, unknown>[] = [];
let spawn: AgentSpawnOptions | null = null;
let frameSink: ((frame: AgentFrame) => void) | null = null;
let spawnFailure: string | null = null;
let spawnFailureOnce = false;
let sendOverride: ((line: string) => Promise<void>) | null = null;
let readAntigravityActivity: ((id: string) => boolean) | null = null;
let nativeStops = 0;
let nativeStarts = 0;
let attachOverride: ((id: string, sequence: number, channel: { onmessage?: (frame: AgentFrame) => void }) => Promise<boolean>) | null = null;
const attachedChannels: Array<{ onmessage?: ((frame: AgentFrame) => void) | null }> = [];
let startedChannel: { onmessage?: ((frame: AgentFrame) => void) | null } | null = null;
let nativeSequence: number | null = null;
let nativeHealth: { exited: boolean; code: number | null; reconnect: boolean; written?: number } | null = { exited: false, code: null, reconnect: false };
const desktopOpens: { threadId: string | null; cwd: string; prompt?: string }[] = [];
let desktopFailure = false;
const nativeStopModes: boolean[] = [];

mock.module("../durableStorage", () => ({
  localStorageKey: (key: string) => key,
  saveDurably: () => {},
  saveRecoveryDurably: () => {},
  readStoredValue: (key: string) => store.get(key) ?? null,
  releaseStoredValue: () => {},
}));

mock.module("@tauri-apps/api/core", () => ({
  Channel: class Channel {
    onmessage: ((frame: AgentFrame) => void) | null = null;
  },
  invoke: async (command: string, args?: { sessionId: string; incident?: Record<string, unknown> }) => {
    if (command === "agent_proc_incident" && args?.incident) {
      incidents.push(args.incident);
      return;
    }
    if (command === "agent_codex_interrupt") return;
    if (command === "agent_antigravity_activity") {
      return args ? readAntigravityActivity?.(args.sessionId) ?? null : null;
    }
    throw new Error("unexpected invoke");
  },
}));

mock.module("../ipc", () => ({
  agentProcStart: async (
    _id: string,
    options: AgentSpawnOptions,
    onFrame: { onmessage?: (frame: AgentFrame) => void },
  ) => {
    if (spawnFailure) {
      const reason = spawnFailure;
      if (spawnFailureOnce) { spawnFailure = null; spawnFailureOnce = false; }
      throw new Error(reason);
    }
    nativeStarts += 1;
    spawn = options;
    startedChannel = onFrame;
    frameSink = (frame) => onFrame.onmessage?.(frame);
    return { program: options.program, pid: 1 };
  },
  agentProcAttach: async (id: string, _instanceId: string, sequence: number, channel: { onmessage?: (frame: AgentFrame) => void }) => {
    attachedChannels.push(channel);
    return attachOverride ? attachOverride(id, sequence, channel) : false;
  },
  agentProcSequence: async () => nativeSequence,
  agentProcHealth: async () => nativeHealth,
  agentProcSend: async (_id: string, line: string) => {
    sent.push(line);
    await sendOverride?.(line);
  },
  agentProcStop: async (_id: string, preserveCodexWork = false) => { nativeStops += 1; nativeStopModes.push(preserveCodexWork); },
  agentCodexAuthSync: async () => "unchanged",
  codexDesktopBridge: async () => null,
  agentProcCloseStdin: async () => {},
  agentProcProbe: async () => [],
  openCodeModelsRefresh: async () => {},
  openUrl: async () => {},
  openCodexDesktop: async (threadId: string | null, cwd: string, prompt?: string) => {
    if (desktopFailure) throw new Error("No desktop URL handler");
    desktopOpens.push({ threadId, cwd, prompt });
  },
  agentSessionTranscript: async () => [],
  agentSessionsList: async (_agent: string, cwd: string) => cwd.toLowerCase().includes("title-test")
    ? [{ id: "named-session", title: "Original prompt" }] : [],
  homeDir: async () => "H:/",
  listDir: async () => [],
  readFile: async () => "",
}));

const grokLaunch: AgentLaunch = {
  agent: "grok",
  program: "grok",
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

const cursorLaunch: AgentLaunch = {
  ...grokLaunch,
  agent: "cursor",
  program: "cursor-agent",
};

const openCodeLaunch: AgentLaunch = {
  ...grokLaunch,
  agent: "opencode",
  program: "opencode",
};

const codexLaunch: AgentLaunch = {
  ...grokLaunch,
  agent: "codex",
  program: "codex",
};

const image: AgentImageAttachment = {
  id: "image-1",
  name: "screenshot.png",
  mimeType: "image/png",
  dataUrl: "data:image/png;base64,aGVsbG8=",
  size: 5,
};

function rpc(value: unknown): Record<string, unknown> {
  return JSON.parse(value as string) as Record<string, unknown>;
}

function feed(frame: unknown): void {
  frameSink?.({ kind: "stdout", line: JSON.stringify(frame) });
}

async function flush(): Promise<void> {
  // Native protocol writes are ordered, with each delivery crossing async IPC.
  for (let step = 0; step < 32; step += 1) await Promise.resolve();
}

async function handshake(agentCapabilities: { loadSession?: boolean } = {}): Promise<void> {
  await flush();
  const initialize = sent.map(rpc).find((message) => message.method === "initialize");
  feed({ jsonrpc: "2.0", id: initialize?.id, result: { protocolVersion: 1, agentCapabilities } });
  await flush();
  const created = sent.map(rpc).find((message) => message.method === "session/new");
  feed({ jsonrpc: "2.0", id: created?.id, result: { sessionId: "s1" } });
  await flush();
}

async function codexHandshake(sessionId = "01900000-0000-7000-8000-000000000001"): Promise<void> {
  await flush();
  const initialize = sent.map(rpc).findLast((message) => message.method === "initialize");
  feed({ jsonrpc: "2.0", id: initialize?.id, result: {} });
  await flush();
  const accountRead = sent.map(rpc).findLast((message) => message.method === "account/read");
  feed({ jsonrpc: "2.0", id: accountRead?.id, result: { account: { type: "chatgpt" } } });
  await flush();
  const connectionStart = sent.findLastIndex((line) => rpc(line).method === "initialize");
  const threadStart = sent.slice(connectionStart).map(rpc).findLast((message) => message.method === "thread/start");
  if (!threadStart) return;
  feed({
    jsonrpc: "2.0",
    id: threadStart?.id,
    result: { thread: { id: sessionId }, model: "gpt-5" },
  });
  await flush();
}

const session = await import("./session");
const { workspaceRecovery, RECOVERY_KEY, parseRecovery } = await import("../workspaceRecovery");

describe("Custom agent UI sessions", () => {
  test("repeated focus changes preserve clean snapshots and still save later edits", async () => {
    const term = "clean-checkpoint";
    try {
      await session.start(term, grokLaunch, "H:/project");
      await handshake();
      session.flushRecovery();
      const saved = workspaceRecovery.get(term)?.agent;
      expect(saved).toBeTruthy();
      session.flushRecovery();
      expect(workspaceRecovery.get(term)?.agent).toBe(saved);
      session.setDraft(term, "still here");
      session.flushRecovery();
      expect(workspaceRecovery.get(term)?.agent?.draft).toBe("still here");
    } finally {
      session.stop(term);
    }
  });

  test("a provider switch keeps text, attachments and editable context local until submission", async () => {
    const term = "switch-provider";
    const continuation = { label: "Claude Code", text: "Request\nPrevious task" };
    try {
      await session.start(term, grokLaunch, "H:/project", undefined, {
        initialDraft: "My next step", images: [image], continuation,
      });
      await handshake();
      expect(session.getDraft(term)).toBe("My next step");
      expect(session.getDraftImages(term)).toEqual([image]);
      expect(session.get(term)?.continuation).toEqual(continuation);
      expect(sent.some(line => line.includes("Previous task") || line.includes("My next step"))).toBeFalse();
      session.setContinuation(term, { ...continuation, text: "Edited excerpt" });
      session.flushRecovery();
      expect(workspaceRecovery.get(term)?.agent?.continuation?.text).toBe("Edited excerpt");
      session.setContinuation(term);
      session.flushRecovery();
      expect(workspaceRecovery.get(term)?.agent?.continuation).toBeUndefined();
      expect(session.getDraft(term)).toBe("My next step");
    } finally {
      session.stop(term);
    }
  });


  test("automatic approvals receive Claude permissions while animation frames are suspended", async () => {
    const termId = "background-claude-approval";
    const originalFrame = stubWindow.requestAnimationFrame;
    stubWindow.requestAnimationFrame = () => 123;
    const timers = new Map<number, () => void>();
    let nextTimer = 0;
    const stop = startAutomaticApprovals(session, () => "until-disabled", {
      now: () => Date.now(),
      schedule: (callback) => {
        const id = ++nextTimer;
        timers.set(id, callback);
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      cancel: (id) => { timers.delete(id as unknown as number); },
    });
    try {
      await session.start(termId, { ...grokLaunch, agent: "claude", program: "claudex" }, "H:/project");
      await flush();
      feed({ type: "system", subtype: "init", session_id: "background-session" });
      // Two successive decisions must work without a single paint, including
      // clearing the previous permission and scheduling the next one.
      for (const requestId of ["background-1", "background-2"]) {
        feed({ type: "control_request", request_id: requestId, request: {
          subtype: "can_use_tool", tool_name: "Bash", input: { command: "echo test" },
        } });
        expect(session.get(termId)?.status).toBe("waiting");
        expect(timers.size).toBe(1);
        const callbacks = [...timers.values()];
        timers.clear();
        for (const callback of callbacks) callback();
        await flush();
        expect(sent.map(rpc)).toContainEqual({ type: "control_response", response: {
          subtype: "success", request_id: requestId,
          response: { behavior: "allow", updatedInput: { command: "echo test" } },
        } });
        expect(session.get(termId)?.permission).toBeNull();
        expect(session.get(termId)?.status).toBe("working");
      }
    } finally {
      stop();
      session.stop(termId);
      stubWindow.requestAnimationFrame = originalFrame;
    }
  });

  test("native approvals reconcile suspended Claude UI without duplicate writes or clearing newer prompts", async () => {
    const termId = "native-background-claude";
    await session.start(termId, { ...grokLaunch, agent: "claude", program: "claudex" }, "H:/project");
    await flush();
    feed({ type: "system", subtype: "init", session_id: "native-session" });
    const originalFrame = stubWindow.requestAnimationFrame;
    stubWindow.requestAnimationFrame = () => 123;
    try {
      for (const requestId of ["native-1", "native-2"]) {
        feed({ type: "control_request", request_id: requestId, request: {
          subtype: "can_use_tool", tool_name: "Bash", input: { command: "echo test" },
        } });
      }
      const before = sent.length;
      frameSink?.({ kind: "automaticapproval", permission_id: "perm-native-1", option_id: "allow" });
      expect(session.get(termId)?.permission?.id).toBe("perm-native-2");
      expect(session.get(termId)?.status).toBe("waiting");
      frameSink?.({ kind: "automaticapproval", permission_id: "perm-native-2", option_id: "allow" });
      expect(session.get(termId)?.permission).toBeNull();
      expect(session.get(termId)?.status).toBe("working");
      // Replayed acknowledgements and UI clicks cannot answer the native decision again.
      session.respond(termId, "perm-native-2", "allow");
      frameSink?.({ kind: "automaticapproval", permission_id: "perm-native-2", option_id: "allow" });
      await flush();
      expect(sent.length).toBe(before);
    } finally {
      stubWindow.requestAnimationFrame = originalFrame;
    }
  });

  test("a rejected native send restores the message and images and stops the broken connection", async () => {
    const termId = "send-rejected";
    await session.start(termId, codexLaunch, "H:/project");
    await codexHandshake();
    sendOverride = async () => { throw new Error("The pipe is closed."); };
    session.submit(termId, "Keep my message", [image]);
    await flush();
    expect(session.get(termId)?.status).toBe("error");
    expect(session.getDraft(termId)).toBe("Keep my message");
    expect(session.get(termId)?.draftRevision).toBe(1);
    expect(session.getDraftImages(termId)).toEqual([image]);
    session.flushRecovery();
    expect(workspaceRecovery.get(termId)?.agent).toMatchObject({ draft: "Keep my message", images: [image], queuePaused: true });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(nativeStops).toBeGreaterThan(0);
    feed({ method: "thread/status/changed", params: { threadId: session.get(termId)?.sessionId, status: { type: "active" } } });
    expect(session.get(termId)?.status).toBe("error");
  });

  test("failed delivery preserves a newer draft and keeps the failed prompt suspended", async () => {
    const termId = "send-rejected-new-draft";
    await session.start(termId, codexLaunch, "H:/project");
    await codexHandshake();
    sendOverride = async () => { throw new Error("Disconnected"); };
    session.submit(termId, "Failed message", [image]);
    session.setDraft(termId, "A newer draft");
    await flush();
    expect(session.getDraft(termId)).toBe("A newer draft");
    expect(session.get(termId)?.pending).toEqual([expect.objectContaining({ text: "Failed message", images: [image] })]);
    expect(workspaceRecovery.get(termId)?.agent?.queuePaused).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

  test("a pending failure teardown cannot stop a replacement conversation", async () => {
    const termId = "send-failure-reopen";
    await session.start(termId, codexLaunch, "H:/project");
    await codexHandshake();
    sendOverride = async () => { throw new Error("Disconnected"); };
    session.submit(termId, "A failed send");
    await flush();
    session.stop(termId);
    sendOverride = null;
    await session.start(termId, codexLaunch, "H:/project");
    await codexHandshake();
    const stopsAtRestart = nativeStops;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(nativeStops).toBe(stopsAtRestart);
    expect(session.get(termId)?.status).toBe("idle");
  });


  test.each([
    "IO error: O pipe est? sendo fechado. (os error 232)",
    "duckweed_connection_closed: IO error: The pipe is being closed. (os error 232)",
  ])("reconnects a closed Codex pipe and keeps uncertain input without replay: %s", async (error) => {
    const termId = `closed-pipe-${error}`;
    const threadId = "saved-pipe-thread";
    await session.start(termId, codexLaunch, "H:/project");
    await codexHandshake(threadId);
    const oldSink = frameSink;
    sendOverride = async (line) => {
      if (rpc(line).method === "turn/start") throw new Error(error);
    };
    session.submit(termId, "Keep this prompt", [image]);
    await flush();
    expect(session.get(termId)?.status).toBe("starting");
    expect(session.getDraft(termId)).toBe("Keep this prompt");
    expect(session.getDraftImages(termId)).toEqual([image]);
    // The waiter races the failed write. Both must share one reconnect.
    oldSink?.({ kind: "exit", code: 1, reconnect: true });
    sendOverride = null;
    await new Promise((resolve) => setTimeout(resolve, 10));
    await flush();
    expect(sent.map(rpc).filter((message) => message.method === "initialize")).toHaveLength(2);
    expect(nativeStopModes.length).toBeGreaterThan(0);
    expect(nativeStopModes.every(Boolean)).toBe(true);
    await codexHandshake("provisional-thread");
    const resume = sent.map(rpc).findLast((message) => message.method === "thread/resume");
    expect(resume?.params).toMatchObject({ threadId });
    feed({ id: resume?.id, result: { thread: { id: threadId, turns: [] } } });
    await flush();
    expect(session.get(termId)?.status).toBe("idle");
    expect(session.get(termId)?.error).toBeNull();
    expect(session.get(termId)?.items.filter((item) => item.kind === "notice")).toEqual([]);
    expect(session.getDraft(termId)).toBe("Keep this prompt");
    expect(session.getDraftImages(termId)).toEqual([image]);
    expect(sent.map(rpc).filter((message) => message.method === "turn/start")).toHaveLength(1);
    oldSink?.({ kind: "exit", code: 1, reconnect: true });
    expect(session.get(termId)?.status).toBe("idle");
  });

  test("an overdue write reply keeps a Claude session whose write reached the agent", async () => {
    const termId = "overdue-reply";
    await session.start(termId, { ...codexLaunch, agent: "claude", program: "claude" }, "H:/project");
    await flush();
    // The native write succeeds, but its IPC reply never returns to the renderer.
    sendOverride = () => new Promise<void>(() => {});
    const originalTimeout = globalThis.setTimeout;
    let expire: (() => void) | undefined;
    globalThis.setTimeout = ((callback: () => void, delay?: number, ...args: unknown[]) => {
      if (delay === 10_000) expire = callback;
      return originalTimeout(callback, delay, ...args);
    }) as typeof setTimeout;
    try {
      session.submit(termId, "Keep working");
      await flush();
    } finally { globalThis.setTimeout = originalTimeout; }
    expect(expire).toBeDefined();
    nativeHealth = { exited: false, code: null, reconnect: false, written: Number.MAX_SAFE_INTEGER };
    try {
      expire?.();
      await flush();
    } finally {
      nativeHealth = { exited: false, code: null, reconnect: false };
      sendOverride = null;
    }
    expect(session.get(termId)?.status).toBe("working");
    expect(session.get(termId)?.error).toBeNull();
    expect(nativeStops).toBe(0);
    expect(incidents).toMatchObject([{ event: "write_probe", provider: "claude", probe: 1, ticket: expect.any(Number) }]);
    expect(JSON.stringify(incidents)).not.toContain("Keep working");
  });

  test.each(["turn/start", "thread/backgroundTerminals/list"])("a stalled %s reconnects without interrupting work or replaying input", async (method) => {
    const termId = `stalled-${method}`;
    const threadId = "stalled-thread";
    await session.start(termId, codexLaunch, "H:/project");
    await codexHandshake(threadId);
    if (method !== "turn/start") {
      session.submit(termId, "Accepted work");
      await flush();
      const turn = sent.map(rpc).findLast((message) => message.method === "turn/start");
      feed({ id: turn?.id, result: { turn: { id: "live-turn" } } });
      await flush();
    }
    const oldSink = frameSink;
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    sendOverride = async (line) => { if (rpc(line).method === method) await blocked; };
    // Fire the real writer watchdog deterministically, without a ten-second sleep.
    const originalTimeout = globalThis.setTimeout;
    let expire!: () => void;
    let recheck: (() => void) | undefined;
    globalThis.setTimeout = ((callback: () => void, delay?: number, ...args: unknown[]) => {
      if (delay === 10_000) expire = callback;
      // The second native delivery check, two seconds after the first.
      if (delay === 2_000) recheck = callback;
      return originalTimeout(callback, delay, ...args);
    }) as typeof setTimeout;
    try {
      if (method === "turn/start") session.submit(termId, "Unconfirmed prompt", [image]);
      else void session.refreshTasks(termId);
      await flush();
      expect(expire).toBeDefined();
      session.setDraft(termId, "Newer draft");
      expire();
      await flush();
      // The native side answers that the write never reached Codex. One
      // answer is not enough: a host resuming from a stall may still run it.
      expect(session.get(termId)?.status).not.toBe("starting");
      expect(recheck).toBeDefined();
      recheck?.();
      await flush();
    } finally { globalThis.setTimeout = originalTimeout; }
    expect(session.get(termId)?.status).toBe("starting");
    oldSink?.({ kind: "exit", code: 1, reconnect: true });
    sendOverride = null;
    await new Promise((resolve) => setTimeout(resolve, 10));
    await codexHandshake("provisional-thread");
    const resume = sent.map(rpc).findLast((message) => message.method === "thread/resume");
    expect(resume?.params).toMatchObject({ threadId });
    feed({ id: resume?.id, result: { thread: { id: threadId,
      activeTurnId: "live-turn", turns: [{ id: "live-turn", status: "inProgress", items: [] }],
    } } });
    await flush();
    release();
    await flush();
    oldSink?.({ kind: "exit", code: 1, reconnect: true });
    expect(session.get(termId)?.status).toBe("working");
    expect(session.get(termId)?.error).toBeNull();
    expect(session.getDraft(termId)).toBe("Newer draft");
    if (method === "turn/start") {
      expect(session.get(termId)?.pending).toEqual([expect.objectContaining({ text: "Unconfirmed prompt", images: [image] })]);
    }
    expect(sent.map(rpc).filter((message) => message.method === "turn/start")).toHaveLength(1);
    expect(sent.map(rpc).some((message) => ["turn/interrupt", "thread/goal/set", "thread/backgroundTerminals/clean"].includes(String(message.method)))).toBe(false);
    expect(nativeStopModes.length).toBeGreaterThan(0);
    expect(nativeStopModes.every(Boolean)).toBe(true);
  });

  test("a pipe closing during initialization cannot leave a stale fatal state", async () => {
    const termId = "initialization-pipe-loss";
    let failed = false;
    sendOverride = async (line) => {
      if (!failed && rpc(line).method === "initialize") {
        failed = true;
        throw new Error("duckweed_connection_closed: pipe closed");
      }
    };
    await session.start(termId, codexLaunch, "H:/project");
    await flush();
    expect(session.get(termId)?.status).toBe("starting");
    expect(session.get(termId)?.error).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await codexHandshake();
    expect(session.get(termId)?.status).toBe("idle");
    expect(session.get(termId)?.error).toBeNull();
    expect(sent.map(rpc).filter((message) => message.method === "initialize")).toHaveLength(2);
  });

  test("retries a replacement proxy that closes during its HTTP upgrade", async () => {
    const termId = "upgrade-pipe-loss";
    await session.start(termId, codexLaunch, "H:/project");
    await codexHandshake();
    session.setDraft(termId, "Retain this draft");
    spawnFailure = "Could not connect to the shared Codex service: pipe closed";
    spawnFailureOnce = true;
    const beforeRetry = sent.length;
    frameSink?.({ kind: "exit", code: 1, reconnect: true });
    // Respond to the replacement connection only after its initialize RPC.
    // A fixed delay can accidentally feed the old channel on a busy machine.
    const deadline = Date.now() + 1000;
    while (!sent.slice(beforeRetry).some(line => rpc(line).method === "initialize") && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    expect(sent.slice(beforeRetry).some(line => rpc(line).method === "initialize")).toBeTrue();
    await codexHandshake();
    expect(session.get(termId)?.status).toBe("idle");
    expect(session.get(termId)?.error).toBeNull();
    expect(session.getDraft(termId)).toBe("Retain this draft");
    expect(sent.map(rpc).filter((message) => message.method === "initialize")).toHaveLength(2);
    expect(nativeStopModes.every(Boolean)).toBe(true);
  });

  test("proxy loss reattaches to accepted live work and keeps queued messages and a newer draft", async () => {
    const termId = "live-proxy-loss";
    const threadId = "live-proxy-thread";
    await session.start(termId, codexLaunch, "H:/project");
    await codexHandshake(threadId);
    session.submit(termId, "Keep working");
    await flush();
    const turn = sent.map(rpc).findLast((message) => message.method === "turn/start");
    feed({ id: turn?.id, result: { turn: { id: "live-turn" } } });
    await flush();
    session.submit(termId, "Queued follow-up", [image]);
    session.setDraft(termId, "Newer draft");
    session.setDraftImages(termId, [image]);
    const before = sent.length;
    frameSink?.({ kind: "exit", code: 1, reconnect: true });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await flush();
    await codexHandshake("provisional-thread");
    const resume = sent.map(rpc).findLast((message) => message.method === "thread/resume");
    expect(resume?.params).toMatchObject({ threadId });
    feed({ id: resume?.id, result: { thread: { id: threadId, activeTurnId: "live-turn", turns: [{
      id: "live-turn", status: "inProgress", items: [{ id: "accepted-user", type: "userMessage", content: [{ type: "text", text: "Keep working" }] }],
    }] } } });
    await flush();
    expect(session.get(termId)?.status).toBe("working");
    expect(session.get(termId)?.items.filter((item) => item.kind === "notice")).toEqual([]);
    expect(session.getDraft(termId)).toBe("Newer draft");
    expect(session.getDraftImages(termId)).toEqual([image]);
    expect(session.get(termId)?.pending).toEqual([expect.objectContaining({ text: "Queued follow-up", images: [image] })]);
    const recoveryWrites = sent.slice(before).map(rpc);
    expect(recoveryWrites.some((message) => ["turn/interrupt", "thread/goal/set", "thread/backgroundTerminals/clean", "turn/start"].includes(String(message.method)))).toBe(false);
    expect(nativeStopModes.every(Boolean)).toBe(true);
  });

  test("an exit before a turn reply keeps its unconfirmed prompt alongside a newer draft", async () => {
    const termId = "unconfirmed-proxy-loss";
    await session.start(termId, codexLaunch, "H:/project");
    await codexHandshake();
    session.submit(termId, "Unconfirmed input", [image]);
    await flush();
    session.setDraft(termId, "Newer draft");
    frameSink?.({ kind: "exit", code: 1, reconnect: true });
    await flush();
    expect(session.getDraft(termId)).toBe("Newer draft");
    expect(session.get(termId)?.pending).toEqual([expect.objectContaining({ text: "Unconfirmed input", images: [image] })]);
    expect(workspaceRecovery.get(termId)?.agent?.queuePaused).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await flush();
    expect(session.getDraft(termId)).toBe("Newer draft");
    expect(session.get(termId)?.pending).toEqual([expect.objectContaining({ text: "Unconfirmed input", images: [image] })]);
  });

  test("Stop cancels a scheduled reconnect before it launches another process", async () => {
    const termId = "cancel-proxy-reconnect";
    await session.start(termId, codexLaunch, "H:/project");
    await codexHandshake();
    frameSink?.({ kind: "exit", code: 1, reconnect: true });
    session.stop(termId);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await flush();
    expect(session.get(termId)).toBeNull();
    expect(sent.map(rpc).filter((message) => message.method === "initialize")).toHaveLength(1);
    expect(nativeStopModes).toEqual([false]);
  });

  test("repeated proxy failures stop retrying while keeping the draft", async () => {
    const termId = "repeated-proxy-loss";
    await session.start(termId, codexLaunch, "H:/project");
    await codexHandshake();
    session.setDraft(termId, "Do not lose this draft");
    for (let count = 0; count < 4; count += 1) {
      if (count === 3) {
        await codexHandshake("last-attempt-thread");
        session.submit(termId, "Last unconfirmed message", [image]);
        session.setDraft(termId, "Do not lose this draft");
        await flush();
      }
      frameSink?.({ kind: "exit", code: 1, reconnect: true });
      await new Promise((resolve) => setTimeout(resolve, 10));
      await flush();
    }
    expect(sent.map(rpc).filter((message) => message.method === "initialize")).toHaveLength(4);
    expect(session.get(termId)?.status).toBe("error");
    expect(session.get(termId)?.error).toContain("disconnected repeatedly");
    expect(session.getDraft(termId)).toBe("Do not lose this draft");
    expect(session.get(termId)?.pending).toEqual([expect.objectContaining({ text: "Last unconfirmed message", images: [image] })]);
    expect(nativeStopModes.every(Boolean)).toBe(true);
  });

  test("slow failures before the handshake finishes cannot renew the retry budget", async () => {
    const termId = "slow-proxy-loss";
    const originalNow = Date.now;
    let now = originalNow();
    Date.now = () => now;
    try {
      await session.start(termId, codexLaunch, "H:/project");
      for (let count = 0; count < 4; count += 1) {
        now += 120_000;
        frameSink?.({ kind: "exit", code: 1, reconnect: true });
        await new Promise((resolve) => setTimeout(resolve, 10));
        await flush();
      }
      expect(sent.map(rpc).filter((message) => message.method === "initialize")).toHaveLength(4);
      expect(session.get(termId)?.status).toBe("error");
      expect(session.get(termId)?.error).toContain("disconnected repeatedly");
    } finally { Date.now = originalNow; }
  });

  test("Stop removes an unsent prompt from behind a pending native write", async () => {
    const termId = "stop-before-delivery";
    await session.start(termId, codexLaunch, "H:/project");
    await codexHandshake();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    sendOverride = async (line) => { if (rpc(line).method === "thread/backgroundTerminals/list") await blocked; };
    const listing = session.refreshTasks(termId);
    session.submit(termId, "This must never be sent after Stop");
    expect(sent.map(rpc).filter((message) => message.method === "turn/start")).toHaveLength(0);
    session.interrupt(termId);
    await flush();
    release();
    await flush();
    const list = sent.map(rpc).findLast((message) => message.method === "thread/backgroundTerminals/list")!;
    feed({ id: list.id, result: { data: [] } });
    await listing;
    expect(sent.map(rpc).filter((message) => message.method === "turn/start")).toHaveLength(0);
    expect(session.get(termId)?.status).toBe("idle");
  });

  test("shutdown flush saves a shell draft even when no agent is open", () => {
    expect(session.activeTermIds()).toHaveLength(0);
    workspaceRecovery.update("shell-only-recovery", { draft: "latest shell input" });
    session.flushRecovery();
    expect(parseRecovery(store.get(RECOVERY_KEY) ?? null).panes["shell-only-recovery"]?.draft)
      .toBe("latest shell input");
  });

  test("batched recovery keeps the latest agent draft and its attachments", async () => {
    const termId = "batched-agent-draft";
    await session.start(termId, grokLaunch, "H:/project");
    session.setDraftImages(termId, [image]);
    for (let index = 0; index < 100; index++) session.setDraft(termId, `draft-${index}`);
    expect(session.getDraft(termId)).toBe("draft-99");
    session.flushRecovery();
    expect(parseRecovery(store.get(RECOVERY_KEY) ?? null).panes[termId]?.agent)
      .toMatchObject({ draft: "draft-99", images: [image] });
  });

  test("mode buttons preserve drafts and send the confirmed tier and staged effort together", async () => {
    const term = "mode-buttons";
    await session.start(term, { ...codexLaunch, effort: "low" }, "H:/project", undefined, { exactSettings: true });
    await codexHandshake();
    const answer = (method: string, result: unknown) => {
      const frame = sent.map(rpc).findLast(message => message.method === method)!;
      feed({ jsonrpc: "2.0", id: frame.id, result });
    };
    answer("model/list", { data: [{ id: "gpt-5", additionalSpeedTiers: ["fast"],
      defaultReasoningEffort: "medium", supportedReasoningEfforts: ["low", "medium", "high", "persistent"] }] });
    await flush();
    session.setDraft(term, "Draft");
    session.setDraftImages(term, [image]);
    session.configure(term, "effort", "high");
    expect(session.configureMode(term, "persistent", true)).toBe(true);
    expect(session.get(term)?.nextEffort).toBe("persistent");
    expect(session.configureMode(term, "persistent", false)).toBe(true);
    expect(session.get(term)?.nextEffort).toBe("high");
    session.configureMode(term, "persistent", true);
    expect(session.configureMode(term, "fast", true)).toBe(true);
    await flush();
    expect(session.getDraft(term)).toBe("Draft");
    expect(session.getDraftImages(term)).toEqual([image]);
    expect(session.get(term)?.items.some(item => item.kind === "user")).toBe(false);
    session.submit(term, "Go");
    await flush();
    expect(sent.map(rpc).some(frame => frame.method === "turn/start")).toBe(false);
    answer("thread/settings/update", {});
    answer("config/batchWrite", {});
    await flush();
    expect(sent.map(rpc).findLast(frame => frame.method === "turn/start")).toMatchObject({
      params: { serviceTier: "priority", effort: "persistent" },
    });
    expect(session.configureMode(term, "persistent", false)).toBe(true);
    expect(session.get(term)?.nextEffort).toBe("high");
  });

  test("new Claude effort tokens survive staging, confirmation and a sibling launch", async () => {
    const term = "future-claude";
    await session.start(term, { ...grokLaunch, agent: "claude", program: "claude", model: "default", effort: "high" },
      "H:/project", undefined, { exactSettings: true });
    await flush();
    const reply = (response: unknown) => feed({ type: "control_response", response: {
      request_id: sent.map(rpc).at(-1)?.request_id, subtype: "success", response,
    } });
    reply({ models: [{ value: "default", supportedEffortLevels: ["high"] },
      { value: "sable", resolvedModel: "claude-sable-7-5", supportedEffortLevels: ["Deep-2"] }] });
    await flush();
    reply({ models: [] });
    session.configure(term, "model", "sable");
    expect(session.freshLaunch(term)).toMatchObject({ model: "sable", effort: null });
    session.configure(term, "effort", "Deep-2");
    expect(session.freshLaunch(term)).toMatchObject({ model: "sable", effort: "Deep-2" });
    session.submit(term, "Continue with my task");
    await flush();
    expect(sent.map(rpc).at(-1)).toMatchObject({ request: { subtype: "set_model", model: "sable" } });
    reply({});
    await flush();
    expect(sent.map(rpc).at(-1)).toMatchObject({ message: { content: [{ text: "/effort Deep-2" }] } });
    feed({ type: "assistant", message: { model: "<synthetic>", content: [
      { type: "text", text: "Set effort level to Deep-2 (this session only)" },
    ] } });
    feed({ type: "result", is_error: false });
    await flush();
    expect(sent.map(rpc).at(-1)).toMatchObject({ message: { content: [{ text: "Continue with my task" }] } });
    expect(session.get(term)).toMatchObject({ effort: "Deep-2", model: "sable", nextEffort: null, pending: [] });
  });

  test("a retired choice holds the message and never retries on a background catalog read", async () => {
    const term = "retired-claude";
    await session.start(term, { ...grokLaunch, agent: "claude", program: "claude", model: "default" },
      "H:/project", undefined, { exactSettings: true });
    await flush();
    const reply = (ids: string[]) => feed({ type: "control_response", response: {
      request_id: sent.map(rpc).at(-1)?.request_id, subtype: "success",
      response: { models: ids.map(value => ({ value })) },
    } });
    reply(["default", "retired"]);
    await flush();
    session.configure(term, "model", "retired");
    reply(["default"]);
    expect(session.submit(term, "Keep my request")).toBe(true);
    await flush();
    session.refreshModels(term);
    await flush();
    reply(["default", "new"]);
    await flush();
    session.refreshModels(term);
    await flush();
    expect(sent.map(rpc).filter(message => message.type === "user")).toHaveLength(0);
    expect(sent.map(rpc).filter(message => (message.request as { subtype?: string })?.subtype === "list_models")).toHaveLength(2);
    expect(session.get(term)).toMatchObject({ nextModel: "retired", pending: [{ text: "Keep my request" }] });
    expect(workspaceRecovery.get(term)?.agent).toMatchObject({
      queuePaused: true, configurationBlocked: true, launch: { model: "default" },
    });
    session.configure(term, "model", "default");
    expect(session.submit(term, "Follow up")).toBe(true);
    await flush();
    const [first, second] = session.get(term)!.pending;
    expect(first.text).toBe("Keep my request");
    expect(second.text).toBe("Follow up");
    session.sendQueuedNow(term, second.id);
    expect(sent.map(rpc).filter(message => message.type === "user")).toHaveLength(0);
    expect(session.canRetryQueued(term, first.id)).toBe(true);
    session.sendQueuedNow(term, first.id);
    await flush();
    expect(sent.map(rpc).at(-1)).toMatchObject({ message: { content: [{ text: "Keep my request" }] } });
    expect(session.get(term)!.pending.map(p => p.text)).toEqual(["Follow up"]);
    feed({ type: "result", is_error: false });
    await flush();
    expect(sent.map(rpc).at(-1)).toMatchObject({ message: { content: [{ text: "Follow up" }] } });
    expect(session.get(term)!.pending).toEqual([]);
  });

  test("keeps a submitted prompt while a model change is still being negotiated", async () => {
    const termId = "recover-configuring";
    await session.start(termId, { ...grokLaunch, agent: "claude", program: "claudex", model: "old-model" }, "H:/project");
    session.configure(termId, "model", "new-model");
    session.submit(termId, "Do this after changing the model");
    session.flushRecovery();
    const saved = workspaceRecovery.get(termId)?.agent;
    expect(saved?.launch.model).toBe("new-model");
    expect(saved?.queued.map((entry) => entry.prompt.text)).toEqual(["Do this after changing the model"]);
  });

  test("recovers a blank Codex composer without trying to resume its unsaved provisional thread", async () => {
    const termId = "recover-blank-codex";
    await session.start(termId, codexLaunch, "H:/project");
    await codexHandshake("not-persisted-yet");
    session.setDraft(termId, "My first prompt");
    const destination = scheduleDestination(session.get(termId));
    workspaceRecovery.update(termId, { timedMessages: [{ id: "draft", at: 100, destination }] });
    session.flushRecovery();
    const pane = parseRecovery(store.get(RECOVERY_KEY)!).panes[termId];
    const saved = pane.agent!;
    expect(saved.sessionId).toBeNull();
    session.stop(termId);
    sent.length = 0;
    await session.start(termId, { ...saved.launch, resumeId: saved.sessionId }, saved.cwd, saved);
    await codexHandshake("fresh-thread");
    expect(sent.map(rpc).some((message) => message.method === "thread/resume")).toBe(false);
    expect(session.getDraft(termId)).toBe("My first prompt");
    expect(session.readyForScheduledSend(termId)).toBe(true);

    const pending = deliverDueMessageQueues(new Map([[termId, pane.timedMessages!]]), 200, (id, send) => {
      if (!matchesScheduleDestination(send, session.get(id))) return "paused";
      return session.submit(id, session.getDraft(id));
    });
    await flush();
    expect(pending.size).toBe(0);
    const turns = sent.map(rpc).filter(message => message.method === "turn/start");
    expect(turns).toHaveLength(1);
    expect(turns[0].params).toMatchObject({ threadId: "fresh-thread", input: [{ type: "text", text: "My first prompt" }] });
    expect(scheduleDestination(session.get(termId))).toEqual({
      kind: "agent", agent: "codex", sessionId: "fresh-thread",
    });
  });

  test("resuming another Codex conversation disconnects schedules from the blank composer", async () => {
    const term = "resume-over-draft";
    await session.start(term, codexLaunch, "H:/project");
    const early = { at: 100, destination: scheduleDestination(session.get(term)) };
    await codexHandshake("provisional");
    const message = { at: 200, text: "First turn", destination: scheduleDestination(session.get(term)) };
    expect(matchesScheduleDestination(early, session.get(term))).toBeTrue();

    const resuming = session.resume(term, "other-chat");
    await flush();
    const request = sent.map(rpc).findLast(frame => frame.method === "thread/resume");
    feed({ id: request?.id, result: { thread: { id: "other-chat", turns: [] } } });
    await resuming;
    expect(session.readyForScheduledSend(term)).toBeTrue();
    expect(session.get(term)?.sessionId).toBe("other-chat");
    expect(matchesScheduleDestination(early, session.get(term))).toBeFalse();
    expect(matchesScheduleDestination(message, session.get(term))).toBeFalse();
    session.flushRecovery();
    expect(workspaceRecovery.get(term)?.agent?.draftThreadId).toBeUndefined();
  });

  test("a rejected Codex resume cannot release an overdue draft into a fresh thread", async () => {
    const termId = "recover-missing-thread";
    await session.start(termId, codexLaunch, "H:/project");
    await codexHandshake("missing-thread");
    session.submit(termId, "Earlier prompt");
    session.setDraft(termId, "Scheduled follow-up");
    const saved = JSON.parse(JSON.stringify(workspaceRecovery.get(termId)?.agent));
    session.stop(termId);
    sent.length = 0;
    await session.start(termId, { ...saved.launch, resumeId: saved.sessionId }, saved.cwd, saved);
    await codexHandshake("fresh-thread");
    const resume = sent.map(rpc).find((message) => message.method === "thread/resume");
    feed({ id: resume?.id, error: { code: -1, message: "Thread is missing" } });
    await flush();
    expect(session.get(termId)?.status).toBe("error");
    expect(session.readyForScheduledSend(termId)).toBe(false);
    expect(session.getDraft(termId)).toBe("Scheduled follow-up");
    expect(workspaceRecovery.get(termId)?.agent?.sessionId).toBe("missing-thread");
    expect(session.get(termId)?.items.some((item) => item.kind === "user" && item.text === "Earlier prompt")).toBe(true);
    expect(sent.map(rpc).filter((message) => message.method === "turn/start")).toHaveLength(0);
  });

  test("keeps a resumed Claude session usable after a proxy rate limit", async () => {
    const termId = "claude-proxy-rate-limit";
    const sessionId = "resumed-conversation";
    const requests: session.AgentAuthRequest[] = [];
    const unsubscribe = session.subscribeAuthRequest((request) => requests.push(request));
    try {
      await session.start(termId, {
        ...grokLaunch, agent: "claude", program: "claude", resumeId: sessionId,
      }, "H:/project");
      expect(spawn?.args).toContain(sessionId);
      feed({ type: "system", subtype: "init", session_id: sessionId });
      session.submit(termId, "continue");
      await flush();
      const error = "API Error: 503 auth_unavailable: no auth available (providers=claude, "
        + "model=claude-fable-5-2; last upstream error: rate_limit_error: This request would "
        + "exceed your account's rate limit. Please try again later.); check Claude auth/key "
        + "session and cooldown state via /v0/management/auth-files.";
      feed({ type: "result", is_error: true, result: error });
      expect(requests).toEqual([]);
      expect(session.get(termId)?.items).toContainEqual(expect.objectContaining({ text: error }));
      expect(session.submit(termId, "try again")).toBe(true);
      await flush();
      expect(sent.map(rpc).filter((message) => message.type === "user")).toHaveLength(2);
      feed({ type: "result", is_error: false });
      expect(session.get(termId)).toMatchObject({ sessionId, status: "idle" });
    } finally {
      unsubscribe();
    }
  });

  test("opening another project uses the submitted Claude model and effort in a fresh process", async () => {
    const source = "project-source";
    const target = "project-target";
    await session.start(source, {
      ...grokLaunch, agent: "claude", program: "claude", model: "claude-fable-5-2", effort: "medium",
      accessMode: "full-access", env: { ONLY_IN_SOURCE: "private" },
    }, "H:/old", undefined, { exactSettings: true });
    feed({ type: "system", subtype: "init", session_id: "old-session", model: "claude-fable-5-2" });
    expect(session.submit(source, "First project only")).toBeTrue();
    const launch = projectAgentLaunch(session.freshLaunch(source)!)!;
    await flush();
    session.stop(source);
    sent.length = 0;
    await session.start(target, launch, "H:/new", undefined, { exactSettings: true });
    await flush();
    expect(spawn).toMatchObject({ program: "claude", cwd: "H:/new" });
    expect(spawn?.args).toContain("claude-fable-5-2");
    expect(spawn?.args).toContain("medium");
    expect(spawn?.args).not.toContain("--resume");
    expect(spawn?.env?.ONLY_IN_SOURCE).toBeUndefined();
    expect(session.get(target)).toMatchObject({ model: "claude-fable-5-2", effort: "medium", accessMode: "default" });
    expect(sent.some(line => line.includes("First project only"))).toBeFalse();
  });

  test("new threads keep the provider profile and isolate unsent drafts and conversation IDs", async () => {
    const source = "source-claude";
    const target = "new-claude";
    await session.start(source, {
      ...grokLaunch, agent: "claude", program: "claudex", wrapperArgs: ["--g"],
      env: { EXAMPLE_PROVIDER: "local" }, model: "custom-model", effort: "high",
      accessMode: "workspace", resumeId: "old-conversation",
    }, "H:/specific-project");
    session.setDraft(source, "Unsent request");
    session.setDraftImages(source, [image]);
    const launch = session.freshLaunch(source)!;
    expect(launch).toMatchObject({ resumeId: null, resume: false, prompt: null, effort: "high",
      model: "custom-model", program: "claudex", wrapperArgs: ["--g"], accessMode: "workspace" });
    await session.start(target, launch, "H:/specific-project", undefined, { exactSettings: true });
    expect(spawn?.args).not.toContain("--resume");
    expect(spawn?.args).toContain("--g");
    expect(session.getDraft(target)).toBe("");
    expect(session.getDraftImages(target)).toEqual([]);
    expect(session.getDraft(source)).toBe("Unsent request");
    expect(session.getDraftImages(source)).toEqual([image]);
    session.stop(target);
    session.stop(source);
  });

  test("recovers Claude's exact conversation, draft, images, wrapper and settings", async () => {
    const termId = "recover-claude";
    const launch: AgentLaunch = {
      ...grokLaunch, agent: "claude", program: "claudex", wrapperArgs: ["--g"],
      env: { EXAMPLE_PROVIDER: "local" }, model: "custom-model", effort: "high", accessMode: "full-access",
    };
    await session.start(termId, launch, "H:/specific-project");
    feed({ type: "system", subtype: "init", session_id: "exact-claude-session", model: "custom-model" });
    session.setDraft(termId, "Unsent prompt\nwith details");
    session.setDraftImages(termId, [image]);
    workspaceRecovery.update(termId, { timed: { at: 1234 } });
    const saved = JSON.parse(JSON.stringify(workspaceRecovery.get(termId)?.agent));
    session.stop(termId);
    sent.length = 0;
    await session.start(termId, { ...saved.launch, resumeId: saved.sessionId }, saved.cwd, saved);
    expect(spawn?.program).toBe("claudex");
    expect(spawn?.cwd).toBe("H:/specific-project");
    expect(spawn?.args).toContain("--g");
    expect(spawn?.args).toContain("--resume");
    expect(spawn?.args).toContain("exact-claude-session");
    expect(session.getDraft(termId)).toBe("Unsent prompt\nwith details");
    expect(session.getDraftImages(termId)).toEqual([image]);
    expect(session.get(termId)).toMatchObject({ model: "custom-model", effort: "high", accessMode: "full-access" });
    expect(workspaceRecovery.get(termId)?.timed).toEqual({ at: 1234 });
    expect(session.readyForScheduledSend(termId)).toBe(true);
    expect(sent.map(rpc).filter((message) => message.type === "user")).toHaveLength(0);
  });

  test("independent timed delivery preserves the composer draft and images through recovery", async () => {
    const termId = "recover-independent-timed-message";
    await session.start(termId, { ...grokLaunch, agent: "claude", program: "claude" }, "H:/project");
    feed({ type: "system", subtype: "init", session_id: "timed-session" });
    session.setDraft(termId, "Unfinished desktop draft");
    session.setDraftImages(termId, [image]);
    const timedMessages = [{ id: "phone-message", at: 1234, text: "Scheduled from phone", images: [] }];
    workspaceRecovery.update(termId, { timedMessages });
    expect(session.submit(termId, timedMessages[0].text, [], "default", { preserveDraft: true })).toBe(true);
    session.flushRecovery();
    expect(session.getDraft(termId)).toBe("Unfinished desktop draft");
    expect(session.getDraftImages(termId)).toEqual([image]);
    const saved = JSON.parse(JSON.stringify(workspaceRecovery.get(termId)?.agent));
    session.stop(termId);
    await session.start(termId, { ...saved.launch, resumeId: saved.sessionId }, saved.cwd, saved);
    expect(session.getDraft(termId)).toBe("Unfinished desktop draft");
    expect(session.getDraftImages(termId)).toEqual([image]);
    expect(workspaceRecovery.get(termId)?.timedMessages).toEqual(timedMessages);
  });

  test("history keeps the committed name after closing, even when the session ID arrives late", async () => {
    const history = await import("./history");
    const term = "title-test";
    const cwd = "H:/title-test";
    await session.start(term, { ...grokLaunch, agent: "claude", program: "claude" }, cwd);
    expect((await history.list("claude", cwd))[0].title).toBe("Original prompt");
    session.rememberThreadTitle(term, "Fix login");
    feed({ type: "system", subtype: "init", session_id: "named-session" });
    expect(history.cached("claude", cwd)?.[0].title).toBe("Fix login");
    session.stop(term);
    expect((await history.list("claude", "h:/TITLE-test/"))[0].title).toBe("Fix login");
    expect((await history.list("codex", cwd))[0].title).toBe("Original prompt");
    expect((await history.list("claude", cwd + "/other"))[0].title).toBe("Original prompt");
  });

  test("a manual rename replaces the generated history title", async () => {
    const history = await import("./history");
    const term = "rename-title-test";
    const cwd = "H:/rename-title-test";
    await session.start(term, { ...grokLaunch, agent: "claude", program: "claude" }, cwd);
    feed({ type: "system", subtype: "init", session_id: "named-session" });
    session.rememberThreadTitle(term, "Generated");
    session.rememberThreadTitle(term, "My title");
    session.stop(term);
    expect((await history.list("claude", cwd))[0].title).toBe("My title");
  });

  test("announces only the first submitted prompt, never restored history", async () => {
    const termId = "first-prompt-announcement";
    const seen: [string, string][] = [];
    const off = session.subscribeFirstPrompt((term, text) => { if (term === termId) seen.push([term, text]); });
    try {
      await session.start(termId, { ...grokLaunch, agent: "claude", program: "claude" }, "H:/project");
      feed({ type: "system", subtype: "init", session_id: "first-prompt-session" });
      expect(session.submit(termId, "/usage")).toBe(true);
      expect(session.submit(termId, "  Name this thread  ")).toBe(true);
      expect(session.submit(termId, "A follow-up")).toBe(true);
      expect(seen).toEqual([[termId, "Name this thread"]]);
      session.flushRecovery();
      const saved = JSON.parse(JSON.stringify(workspaceRecovery.get(termId)?.agent));
      session.stop(termId);
      await session.start(termId, { ...saved.launch, resumeId: saved.sessionId }, saved.cwd, saved);
      session.submit(termId, "After restart");
      expect(seen).toHaveLength(1);
    } finally {
      off();
    }
  });

  test("a failed recovery retains its draft and blocks scheduled delivery", async () => {
    const termId = "recover-failure";
    await session.start(termId, { ...grokLaunch, agent: "claude", program: "claude" }, "H:/project");
    session.setDraft(termId, "Keep this prompt");
    const saved = JSON.parse(JSON.stringify(workspaceRecovery.get(termId)?.agent));
    session.stop(termId);
    spawnFailure = "executable unavailable";
    await session.start(termId, saved.launch, saved.cwd, saved);
    expect(session.get(termId)?.status).toBe("error");
    expect(session.getDraft(termId)).toBe("Keep this prompt");
    expect(session.readyForScheduledSend(termId)).toBe(false);
    session.submit(termId, "Keep this prompt");
    expect(session.getDraft(termId)).toBe("Keep this prompt");
  });

  test("renderer recovery reattaches live Claude with partial output and a pending permission", async () => {
    const termId = "renderer-recovery-live-claude";
    const launch: AgentLaunch = { ...grokLaunch, agent: "claude", program: "claudex" };
    await session.start(termId, launch, "H:/project");
    const native = (sequence: number, frame: unknown) => frameSink?.({ kind: "sequenced", sequence,
      frame: { kind: "stdout", line: JSON.stringify(frame) } });
    native(1, { type: "system", subtype: "init", session_id: "same-live-claude" });
    session.submit(termId, "Continue my task");
    await flush();
    native(2, { type: "stream_event", event: { type: "message_start" } });
    native(3, { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text" } } });
    native(4, { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Before crash" } } });
    native(5, { type: "control_request", request_id: "pending-native-permission", request: {
      subtype: "can_use_tool", tool_name: "Bash", input: { command: "echo recovery" },
    } });
    const streamedId = session.get(termId)?.items.find((item) => item.kind === "assistant")?.id;
    session.setDraft(termId, "Keep my draft");
    session.setDraftImages(termId, [image]);
    session.flushRecovery();
    const saved = JSON.parse(JSON.stringify(workspaceRecovery.get(termId)?.agent));
    expect(saved.runtime.sequence).toBe(5);
    session.stop(termId);
    await flush();
    const startsBefore = nativeStarts;
    const stopsBefore = nativeStops;
    sent.length = 0;
    attachOverride = async (id, sequence, channel) => {
      expect(id).toBe(termId);
      expect(sequence).toBe(5);
      frameSink = (frame) => channel.onmessage?.(frame);
      native(6, { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: " after crash" } } });
      return true;
    };
    try {
      await session.start(termId, { ...saved.launch, resumeId: saved.sessionId }, saved.cwd, saved);
      session.flushRecovery();
      expect(nativeStarts).toBe(startsBefore);
      expect(nativeStops).toBe(stopsBefore);
      expect(sent).toEqual([]);
      expect(session.get(termId)).toMatchObject({ sessionId: "same-live-claude", status: "waiting", error: null });
      expect(session.get(termId)?.items.filter((item) => item.kind === "assistant")).toEqual([
        expect.objectContaining({ text: "Before crash after crash", id: streamedId }),
      ]);
      expect(session.getDraft(termId)).toBe("Keep my draft");
      expect(session.getDraftImages(termId)).toEqual([image]);
      // A duplicate native frame cannot append text twice.
      native(6, { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: " duplicate" } } });
      session.respond(termId, "perm-pending-native-permission", "allow");
      await flush();
      expect(sent.map(rpc)).toContainEqual({ type: "control_response", response: {
        subtype: "success", request_id: "pending-native-permission",
        response: { behavior: "allow", updatedInput: { command: "echo recovery" } },
      } });
      expect(session.get(termId)?.status).toBe("working");
      expect(workspaceRecovery.get(termId)?.agent?.runtime?.sequence).toBe(6);
    } finally { attachOverride = null; }
  });

  test("a background reply received during renderer reattachment is announced once", async () => {
    const term = "reattach-background-reply";
    await session.start(term, parseAgentLaunch("claude")!, "H:/project");
    const native = (sequence: number, frame: unknown) => frameSink?.({ kind: "sequenced", sequence,
      frame: { kind: "stdout", line: JSON.stringify(frame) } });
    native(1, { type: "system", subtype: "init", session_id: "live-shell" });
    session.submit(term, "Render");
    await flush();
    native(2, { type: "system", subtype: "task_started", task_type: "local_bash", task_id: "job" });
    native(3, { type: "result", is_error: false });
    session.flushRecovery();
    const saved = JSON.parse(JSON.stringify(workspaceRecovery.get(term)?.agent));
    session.stop(term);
    await flush();

    const completions: string[] = [];
    const off = session.subscribeTurnEnd(id => completions.push(id));
    attachOverride = async (_id, sequence, channel) => {
      expect(sequence).toBe(3);
      frameSink = frame => channel.onmessage?.(frame);
      native(4, { type: "system", subtype: "task_notification", task_id: "job", status: "completed" });
      native(5, { type: "assistant", message: { id: "reply", stop_reason: "end_turn",
        content: [{ type: "text", text: "Rendered." }] } });
      native(6, { type: "result", is_error: false });
      return true;
    };
    try {
      await session.start(term, { ...saved.launch, resumeId: saved.sessionId }, saved.cwd, saved);
      expect(session.get(term)?.status).toBe("idle");
      expect(waitingForBackgroundWork(session.get(term))).toBeFalse();
      expect(completions).toEqual([term]);
    } finally {
      attachOverride = null;
      off();
      session.stop(term);
    }
  });

  test("Claude control replies unblock the next prompt when the IPC acknowledgments vanish", async () => {
    const term = "claude-lost-ack";
    sendOverride = async line => {
      if (rpc(line).type === "control_request") await new Promise<void>(() => {});
    };
    await session.start(term, { ...grokLaunch, agent: "claude", program: "claude" }, "H:/project");
    for (const subtype of ["initialize", "list_models"]) {
      await flush();
      const request = rpc(sent.at(-1));
      expect(request).toMatchObject({ request: { subtype } });
      feed({ type: "control_response", response: { subtype: "success", request_id: request.request_id } });
    }
    session.submit(term, "Keep working");
    await flush();
    expect(sent.map(rpc).filter(frame => frame.type === "user")).toHaveLength(1);
    expect(session.get(term)?.status).toBe("working");
    session.stop(term);
  });

  test("opening sleeping Claude after restart waits for native attach before refreshing models or sending", async () => {
    const termId = "sleeping-claude-after-restart";
    const launch: AgentLaunch = { ...grokLaunch, agent: "claude", program: "claude" };
    await session.start(termId, launch, "H:/project");
    for (const subtype of ["initialize", "list_models"]) {
      await flush();
      const request = rpc(sent.at(-1));
      expect(request).toMatchObject({ request: { subtype } });
      feed({ type: "control_response", response: { subtype: "success", request_id: request.request_id } });
    }
    feed({ type: "system", subtype: "init", session_id: "saved-claude" });
    session.submit(termId, "First message");
    feed({ type: "result", subtype: "success", session_id: "saved-claude" });
    await flush();
    session.flushRecovery();
    const saved = structuredClone(workspaceRecovery.get(termId)!.agent!);
    // An idle thread left asleep at boot can still have the previous app's checkpoint.
    expect(saved.runtime?.state.status).toBe("idle");
    session.stop(termId);
    await flush();
    sent.length = 0;
    const startsBefore = nativeStarts;
    sendOverride = async () => {
      if (nativeStarts === startsBefore) throw new Error("no agent process `" + termId + "`");
    };
    let finishAttach!: (attached: boolean) => void;
    attachOverride = () => new Promise((resolve) => { finishAttach = resolve; });
    const opening = session.start(termId, { ...saved.launch, resumeId: saved.sessionId }, saved.cwd, saved);
    try {
      // The foreground composer requests the catalog on mount and window focus.
      session.refreshModels(termId);
      await flush();
      expect(session.get(termId)?.error).toBeNull();
      expect(session.get(termId)?.status).toBe("starting");
      expect(session.readyForScheduledSend(termId)).toBe(false);
      expect(session.submitSide(termId, "Too soon")).toBe(false);
      expect(session.submit(termId, "During wake")).toBe(true);
      await flush();
      expect(sent).toEqual([]);
      expect(workspaceRecovery.get(termId)?.agent?.runtime?.state.status).toBe("idle");
      finishAttach(false);
      await opening;
      await flush();
      expect(nativeStarts).toBe(startsBefore + 1);
      expect(spawn?.args).toContain("saved-claude");
      expect(sent.map(rpc)[0]).toMatchObject({ request: { subtype: "initialize" } });
      expect(sent.map(rpc).filter((frame) => frame.type === "user")).toMatchObject([
        { message: { content: [{ type: "text", text: "During wake" }] } },
      ]);
      expect(session.get(termId)?.items.filter((item) => item.kind === "user").map((item) => item.text))
        .toEqual(["First message", "During wake"]);
      expect(session.get(termId)).toMatchObject({ status: "working", error: null });
    } finally {
      finishAttach(false);
      await opening;
      attachOverride = null;
      sendOverride = null;
      session.stop(termId);
    }
  });

  test("a late attach miss from a cancelled wake cannot stop the replacement process", async () => {
    const termId = "cancelled-wake";
    const launch: AgentLaunch = { ...grokLaunch, agent: "claude", program: "claude" };
    await session.start(termId, launch, "H:/project");
    session.flushRecovery();
    const saved = structuredClone(workspaceRecovery.get(termId)!.agent!);
    session.stop(termId);
    await flush();
    let finishAttach!: (attached: boolean) => void;
    attachOverride = () => new Promise((resolve) => { finishAttach = resolve; });
    const opening = session.start(termId, launch, saved.cwd, saved);
    try {
      session.stop(termId);
      await session.start(termId, launch, saved.cwd);
      const stopsBefore = nativeStops;
      finishAttach(false);
      await opening;
      expect(nativeStops).toBe(stopsBefore);
      expect(session.get(termId)?.status).toBe("idle");
    } finally {
      finishAttach(false);
      await opening;
      attachOverride = null;
      session.stop(termId);
    }
  });

  test("app restart resumes Claude on a fresh channel without overwriting old responses", async () => {
    const termId = "app-restart-fresh-claude-channel";
    const launch: AgentLaunch = { ...grokLaunch, agent: "claude", program: "claude" };
    await session.start(termId, launch, "H:/project");
    const native = (sequence: number, frame: unknown) => frameSink?.({
      kind: "sequenced", sequence, frame: { kind: "stdout", line: JSON.stringify(frame) },
    });
    const reply = (text: string, messageId: string) => {
      native(2, { type: "stream_event", event: { type: "message_start" } });
      native(3, { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text" } } });
      native(4, { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } });
      native(5, { type: "assistant", message: { id: messageId, content: [{ type: "text", text }] } });
      native(6, { type: "result", subtype: "success", is_error: false, result: text });
    };
    native(1, { type: "system", subtype: "init", session_id: "resumed-claude" });
    session.submit(termId, "First question");
    await flush();
    reply("First answer", "message-before-restart");
    session.flushRecovery();
    const saved = JSON.parse(JSON.stringify(workspaceRecovery.get(termId)?.agent));
    expect(saved.runtime.sequence).toBe(6);
    session.stop(termId);
    await flush();
    attachedChannels.length = 0;
    // Tauri ends a channel the native side dropped. Later writes to its id are discarded.
    attachOverride = async (_id, _sequence, channel) => {
      (channel as { onmessage?: unknown }).onmessage = null;
      return false;
    };
    try {
      await session.start(termId, { ...saved.launch, resumeId: saved.sessionId }, saved.cwd, saved);
      expect(attachedChannels).toHaveLength(1);
      expect(startedChannel).not.toBe(attachedChannels[0]);
      native(1, { type: "system", subtype: "init", session_id: saved.sessionId });
      session.submit(termId, "Second question");
      await flush();
      reply("Second answer", "message-after-restart");
      expect(session.get(termId)).toMatchObject({ sessionId: "resumed-claude", status: "idle" });
      expect(session.get(termId)?.items.filter((item) => item.kind === "user" || item.kind === "assistant")
        .map((item) => [item.kind, item.text])).toEqual([
        ["user", "First question"],
        ["assistant", "First answer"],
        ["user", "Second question"],
        ["assistant", "Second answer"],
      ]);
    } finally {
      attachOverride = null;
      session.stop(termId);
    }
  });

  test("background agents from a Claude process that is gone are settled, not left working", async () => {
    const termId = "app-restart-orphaned-claude-agents";
    const launch: AgentLaunch = { ...grokLaunch, agent: "claude", program: "claude" };
    await session.start(termId, launch, "H:/project");
    const native = (sequence: number, frame: unknown) => frameSink?.({
      kind: "sequenced", sequence, frame: { kind: "stdout", line: JSON.stringify(frame) },
    });
    native(1, { type: "system", subtype: "init", session_id: "crashed-claude" });
    session.submit(termId, "Make the video");
    await flush();
    native(2, { type: "assistant", message: { id: "m1", content: [{
      type: "tool_use", id: "call-docs", name: "Agent", input: { description: "Document animations owner" },
    }] } });
    native(3, { type: "user", toolUseResult: { status: "async_launched", agentId: "agent-docs" },
      message: { content: [{ type: "tool_result", tool_use_id: "call-docs",
        content: "Async agent launched successfully. agentId: agent-docs" }] } });
    const docs = () => session.get(termId)?.items.find((item) => item.kind === "tool" && item.callId === "call-docs");
    expect(docs()).toMatchObject({ status: "running" });
    session.flushRecovery();
    const saved = JSON.parse(JSON.stringify(workspaceRecovery.get(termId)?.agent));
    session.stop(termId);
    await flush();
    // The machine crashed: nothing survives to reattach to.
    attachOverride = async () => false;
    try {
      await session.start(termId, { ...saved.launch, resumeId: saved.sessionId }, saved.cwd, saved);
      expect(docs()).toMatchObject({
        status: "error",
        subagent: { activity: "Stopped before reporting back" },
      });
      expect(session.get(termId)?.items.some((item) =>
        item.kind === "tool" && (item.status === "running" || item.status === "pending"))).toBe(false);
    } finally {
      attachOverride = null;
      session.stop(termId);
    }
  });

  test("a Claude process that exits settles the background agents it was running", async () => {
    const termId = "exited-claude-agents";
    const launch: AgentLaunch = { ...grokLaunch, agent: "claude", program: "claude" };
    await session.start(termId, launch, "H:/project");
    const native = (sequence: number, frame: unknown) => frameSink?.({
      kind: "sequenced", sequence, frame: { kind: "stdout", line: JSON.stringify(frame) },
    });
    native(1, { type: "system", subtype: "init", session_id: "exiting-claude" });
    session.submit(termId, "Make the video");
    await flush();
    native(2, { type: "assistant", message: { id: "m1", content: [{
      type: "tool_use", id: "call-docs", name: "Agent", input: { description: "Document animations owner" },
    }] } });
    native(3, { type: "user", toolUseResult: { status: "async_launched", agentId: "agent-docs" },
      message: { content: [{ type: "tool_result", tool_use_id: "call-docs",
        content: "Async agent launched successfully. agentId: agent-docs" }] } });
    native(4, { type: "result", subtype: "success", is_error: false, result: "Launched" });
    try {
      frameSink?.({ kind: "exit", code: 1, reconnect: false });
      await flush();
      // Background agents were still running: this is a crash, not an ending.
      expect(session.get(termId)?.status).toBe("error");
      expect(session.get(termId)?.error).toContain("stopped unexpectedly with code 1 while it was still working");
      expect(session.get(termId)?.items.find((item) => item.kind === "tool" && item.callId === "call-docs"))
        .toMatchObject({ status: "error", subagent: { activity: "Stopped before reporting back" } });
    } finally {
      session.stop(termId);
    }
  });

  test("an idle agent that exits cleanly ends without an error", async () => {
    const termId = "clean-claude-exit";
    const launch: AgentLaunch = { ...grokLaunch, agent: "claude", program: "claude" };
    await session.start(termId, launch, "H:/project");
    frameSink?.({ kind: "sequenced", sequence: 1,
      frame: { kind: "stdout", line: JSON.stringify({ type: "system", subtype: "init", session_id: "clean-exit" }) } });
    try {
      frameSink?.({ kind: "exit", code: 0, reconnect: false });
      await flush();
      expect(session.get(termId)?.status).toBe("exited");
      expect(session.get(termId)?.error).toBeNull();
    } finally {
      session.stop(termId);
    }
  });

  test("a process that died without its exit frame arriving is reported", async () => {
    const termId = "silently-dead-claude";
    const launch: AgentLaunch = { ...grokLaunch, agent: "claude", program: "claude" };
    await session.start(termId, launch, "H:/project");
    frameSink?.({ kind: "sequenced", sequence: 1,
      frame: { kind: "stdout", line: JSON.stringify({ type: "system", subtype: "init", session_id: "silent-death" }) } });
    session.submit(termId, "Keep working");
    await flush();
    try {
      // A running process is never second-guessed, however often it is polled.
      for (let poll = 0; poll < 5; poll += 1) await session.verifyHealth(termId);
      expect(session.get(termId)?.status).toBe("working");

      nativeHealth = { exited: true, code: 3, reconnect: false };
      // The exit frame and a channel replay get their chance to arrive first.
      await session.verifyHealth(termId);
      await session.verifyHealth(termId);
      expect(session.get(termId)?.status).toBe("working");
      await session.verifyHealth(termId);
      expect(session.get(termId)?.status).toBe("error");
      expect(session.get(termId)?.error).toContain("stopped unexpectedly with code 3 while it was still working");
    } finally {
      nativeHealth = { exited: false, code: null, reconnect: false };
      session.stop(termId);
    }
  });

  test("an agent whose native process is no longer registered is reported", async () => {
    const termId = "unregistered-claude";
    const launch: AgentLaunch = { ...grokLaunch, agent: "claude", program: "claude" };
    await session.start(termId, launch, "H:/project");
    frameSink?.({ kind: "sequenced", sequence: 1,
      frame: { kind: "stdout", line: JSON.stringify({ type: "system", subtype: "init", session_id: "unregistered" }) } });
    await flush();
    nativeHealth = null;
    try {
      for (let poll = 0; poll < 3; poll += 1) await session.verifyHealth(termId);
      expect(session.get(termId)?.status).toBe("exited");
    } finally {
      nativeHealth = { exited: false, code: null, reconnect: false };
      session.stop(termId);
    }
  });

  test("a renderer that stops receiving native frames reattaches and replays the missed output", async () => {
    const termId = "stalled-claude-channel";
    const launch: AgentLaunch = { ...grokLaunch, agent: "claude", program: "claude" };
    await session.start(termId, launch, "H:/project");
    const line = (frame: unknown): AgentFrame => ({ kind: "stdout", line: JSON.stringify(frame) });
    const stalled = startedChannel;
    stalled?.onmessage?.({ kind: "sequenced", sequence: 1,
      frame: line({ type: "system", subtype: "init", session_id: "stalled-session" }) });
    session.submit(termId, "Keep working");
    await flush();
    attachedChannels.length = 0;
    const replay = [
      line({ type: "stream_event", event: { type: "message_start" } }),
      line({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text" } } }),
      line({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Still here" } } }),
    ];
    nativeSequence = 4;
    let attachedFrom: number | null = null;
    attachOverride = async (_id, sequence, channel) => {
      attachedFrom = sequence;
      replay.forEach((frame, index) => channel.onmessage?.({ kind: "sequenced", sequence: index + 2, frame }));
      return true;
    };
    try {
      // One poll behind may just be a busy renderer; two without progress is a lost channel.
      await session.verifyDelivery(termId);
      expect(attachedChannels).toHaveLength(0);
      await session.verifyDelivery(termId);
      expect(attachedFrom).toBe(1);
      expect(attachedChannels).toHaveLength(1);
      expect(attachedChannels[0]).not.toBe(stalled);
      session.flushRecovery();
      expect(session.get(termId)?.items.filter((item) => item.kind === "assistant")).toEqual([
        expect.objectContaining({ text: "Still here" }),
      ]);
      // The muted channel cannot interleave late frames with the replay.
      stalled?.onmessage?.({ kind: "sequenced", sequence: 5,
        frame: line({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: " twice" } } }) });
      session.flushRecovery();
      expect(session.get(termId)?.items.filter((item) => item.kind === "assistant")).toEqual([
        expect.objectContaining({ text: "Still here" }),
      ]);
      // Caught up: no further reattach.
      await session.verifyDelivery(termId);
      await session.verifyDelivery(termId);
      expect(attachedChannels).toHaveLength(1);
    } finally {
      attachOverride = null;
      nativeSequence = null;
      session.stop(termId);
    }
  });

  test("replayed output releases the delivery watch if the attach reply disappears", async () => {
    const term = "lost-attach-confirmation";
    await session.start(term, { ...grokLaunch, agent: "claude", program: "claude" }, "H:/project");
    const originalTimeout = globalThis.setTimeout;
    let expire!: () => void;
    globalThis.setTimeout = ((callback: () => void, delay?: number, ...args: unknown[]) => {
      if (delay === 12_000) expire = callback;
      return originalTimeout(callback, delay, ...args);
    }) as typeof setTimeout;
    nativeSequence = 1;
    attachOverride = async (_, sequence, channel) => {
      channel.onmessage?.({ kind: "sequenced", sequence: sequence + 1, frame: {
        kind: "stderr", line: "heartbeat",
      } });
      return new Promise<boolean>(() => {});
    };
    try {
      for (const sequence of [1, 2]) {
        nativeSequence = sequence;
        await session.verifyDelivery(term);
        const check = session.verifyDelivery(term);
        await flush();
        expire();
        await check;
      }
      expect(incidents.filter(row => row.event === "output_reattached").map(row => row.sequence)).toEqual([1, 2]);
      expect(nativeStops).toBe(0);
    } finally {
      globalThis.setTimeout = originalTimeout;
      attachOverride = null;
      nativeSequence = null;
      session.stop(term);
    }
  });

  test("a transient channel replacement failure retries without stopping the agent", async () => {
    const term = "retry-channel";
    await session.start(term, { ...grokLaunch, agent: "claude", program: "claude" }, "H:/project");
    const originalNow = Date.now;
    const now = Date.now();
    nativeSequence = 1;
    let attempts = 0;
    attachOverride = async (_, sequence, channel) => {
      expect(sequence).toBe(0);
      if (++attempts === 1) throw new Error("temporary IPC error");
      channel.onmessage?.({ kind: "sequenced", sequence: 1, frame: {
        kind: "stdout", line: JSON.stringify({ type: "system", subtype: "init", session_id: "still-here" }),
      } });
      return true;
    };
    try {
      await session.verifyDelivery(term);
      await session.verifyDelivery(term);
      await session.verifyDelivery(term);
      expect(attempts).toBe(1);
      Date.now = () => now + 5_000;
      await session.verifyDelivery(term);
      await session.verifyDelivery(term);
      expect(attempts).toBe(2);
      expect(session.get(term)?.sessionId).toBe("still-here");
      expect(nativeStops).toBe(0);
      expect(incidents.map(row => row.event)).toEqual(["output_stalled", "output_attach_failed", "output_reattached"]);
      expect(JSON.stringify(incidents)).not.toContain("temporary IPC error");
    } finally {
      Date.now = originalNow;
      attachOverride = null;
      nativeSequence = null;
      session.stop(term);
    }
  });

  test("a renderer error in one frame does not stop later frames", async () => {
    const termId = "frame-handler-error";
    const launch: AgentLaunch = { ...grokLaunch, agent: "claude", program: "claude" };
    await session.start(termId, launch, "H:/project");
    const channel = startedChannel!;
    const errors = console.error;
    console.error = () => {};
    try {
      // Tauri stops dispatching a channel whose handler throws, so it must never escape.
      expect(() => channel.onmessage?.({ kind: "sequenced", sequence: 1, frame: null } as unknown as AgentFrame)).not.toThrow();
    } finally {
      console.error = errors;
    }
    channel.onmessage?.({ kind: "sequenced", sequence: 2,
      frame: { kind: "stdout", line: JSON.stringify({ type: "system", subtype: "init", session_id: "after-error" }) } });
    expect(session.get(termId)?.sessionId).toBe("after-error");
    expect(session.get(termId)?.items).toContainEqual(expect.objectContaining({
      kind: "notice", tone: "error", text: expect.stringContaining("could not display an agent update"),
    }));
    session.stop(termId);
  });

  test("restoring idle Codex history is neither listed nor saved as a new job", async () => {
    const term = "old-idle-codex";
    await session.start(term, codexLaunch, "H:/project");
    await codexHandshake("old-thread");
    session.flushRecovery();
    const saved = structuredClone(workspaceRecovery.get(term)!.agent!);
    session.stop(term);
    await flush();
    sent.length = 0;
    await session.start(term, { ...saved.launch, resumeId: "old-thread" }, saved.cwd, { ...saved, sessionId: "old-thread" });
    expect(session.get(term)?.status).toBe("starting");
    expect(session.listedStatus(term)).toBe("idle");
    await codexHandshake();
    const resume = sent.map(rpc).findLast(message => message.method === "thread/resume");
    expect(session.get(term)?.loadingHistory).toBe(true);
    expect(session.listedStatus(term)).toBe("idle");
    expect(session.readyForScheduledSend(term)).toBe(false);
    session.flushRecovery();
    expect(workspaceRecovery.get(term)?.agent?.activeWork).toBeUndefined();
    feed({ id: resume?.id, result: { thread: {
      id: "old-thread", status: { type: "active" },
      turns: [{ id: "really-live", status: "inProgress", items: [] }],
    } } });
    await flush();
    expect(session.listedStatus(term)).toBe("working");
    session.stop(term);
  });

  test("renderer recovery preserves active Codex work and resumes without creating another thread", async () => {
    const termId = "renderer-recovery-live-codex";
    await session.start(termId, codexLaunch, "H:/project");
    await codexHandshake("original-renderer-thread");
    session.submit(termId, "Continue the existing task");
    await flush();
    const turn = sent.map(rpc).findLast((message) => message.method === "turn/start");
    feed({ id: turn?.id, result: { turn: { id: "running-turn" } } });
    session.submit(termId, "Queued follow-up", [image]);
    session.setDraft(termId, "Keep my new draft");
    session.setDraftImages(termId, [image]);
    session.flushRecovery();
    const saved = JSON.parse(JSON.stringify(workspaceRecovery.get(termId)?.agent));
    // Drop the old JS fixture, then observe only the renderer's restore path.
    session.stop(termId);
    await flush();
    const beforeStops = nativeStopModes.length;
    sent.length = 0;
    await session.start(termId, { ...saved.launch, resumeId: saved.sessionId }, saved.cwd, saved);
    await codexHandshake();
    expect(nativeStopModes.slice(beforeStops)).toEqual([true]);
    expect(sent.map(rpc).some((message) => message.method === "thread/start")).toBe(false);
    const resume = sent.map(rpc).findLast((message) => message.method === "thread/resume");
    expect(resume?.params).toMatchObject({ threadId: "original-renderer-thread" });
    feed({ id: resume?.id, result: { thread: {
      id: "original-renderer-thread", activeTurnId: "running-turn",
      turns: [{ id: "running-turn", status: "inProgress", items: [] }],
    } } });
    await flush();
    expect(session.get(termId)).toMatchObject({ sessionId: "original-renderer-thread", status: "working", error: null });
    expect(session.getDraft(termId)).toBe("Keep my new draft");
    expect(session.getDraftImages(termId)).toEqual([image]);
    expect(session.get(termId)?.pending).toEqual([expect.objectContaining({ text: "Queued follow-up", images: [image] })]);
    const forbidden = ["thread/start", "thread/fork", "turn/start", "turn/interrupt", "thread/goal/set", "thread/backgroundTerminals/clean"];
    expect(sent.map(rpc).some((message) => forbidden.includes(String(message.method)))).toBe(false);
    expect(workspaceRecovery.get(termId)?.agent?.sessionId).toBe("original-renderer-thread");
  });

  test("Codex recovery waits for the exact saved thread before releasing follow-ups", async () => {
    const termId = "recover-codex";
    await session.start(termId, codexLaunch, "H:/project");
    await codexHandshake("saved-thread");
    session.submit(termId, "Original turn");
    session.submit(termId, "Queued follow-up");
    session.setDraft(termId, "Scheduled draft");
    session.flushRecovery();
    const saved = JSON.parse(JSON.stringify(workspaceRecovery.get(termId)?.agent));
    expect(saved.queued).toHaveLength(1);
    session.stop(termId);
    sent.length = 0;
    await session.start(termId, { ...saved.launch, resumeId: saved.sessionId }, saved.cwd, saved);
    expect(session.readyForScheduledSend(termId)).toBe(false);
    await codexHandshake("temporary-thread");
    const resume = sent.map(rpc).find((message) => message.method === "thread/resume");
    expect(resume).toMatchObject({ params: { threadId: "saved-thread" } });
    expect(sent.map(rpc).filter((message) => message.method === "turn/start")).toHaveLength(0);
    session.flushRecovery();
    expect(workspaceRecovery.get(termId)?.agent?.sessionId).toBe("saved-thread");
    expect(session.getDraft(termId)).toBe("Scheduled draft");
    feed({ id: resume?.id, result: { thread: { id: "saved-thread", turns: [] } } });
    await flush();
    expect(sent.map(rpc).filter((message) => message.method === "turn/start")).toHaveLength(1);
    expect(session.getDraft(termId)).toBe("Scheduled draft");
  });

  test("Stop keeps queued work visible instead of immediately restarting the conversation", async () => {
    const termId = "stopped-codex-queue";
    const threadId = "stopped-thread";
    await session.start(termId, codexLaunch, "H:/project");
    await codexHandshake(threadId);
    session.submit(termId, "Original task");
    await flush();
    const start = sent.map(rpc).findLast((frame) => frame.method === "turn/start")!;
    feed({ id: start.id, result: { turn: { id: "original" } } });
    await flush();
    session.submit(termId, "Queued follow-up");
    expect(session.get(termId)?.pending).toHaveLength(1);
    session.interrupt(termId);
    await flush();
    for (const frame of sent.map(rpc).filter((frame) => ["turn/interrupt", "thread/backgroundTerminals/clean"].includes(String(frame.method)))) {
      feed({ id: frame.id, result: {} });
    }
    await flush();
    expect(session.get(termId)?.status).toBe("idle");
    expect(session.get(termId)?.pending).toHaveLength(1);
    expect(sent.map(rpc).filter((frame) => frame.method === "turn/start")).toHaveLength(1);
    feed({ method: "turn/completed", params: { threadId, turn: { id: "original", status: "interrupted" } } });
    await flush();
    expect(sent.map(rpc).filter((frame) => frame.method === "turn/start")).toHaveLength(1);
    session.flushRecovery();
    const saved = JSON.parse(JSON.stringify(workspaceRecovery.get(termId)?.agent));
    session.stop(termId);
    sent.length = 0;
    await session.start(termId, { ...saved.launch, resumeId: threadId }, saved.cwd, saved);
    await codexHandshake("provisional-thread");
    const resume = sent.map(rpc).findLast((frame) => frame.method === "thread/resume")!;
    feed({ id: resume.id, result: { thread: { id: threadId, turns: [
      { id: "original", status: "interrupted", items: [] },
    ] } } });
    await flush();
    expect(session.get(termId)?.status).toBe("idle");
    expect(session.get(termId)?.pending).toHaveLength(1);
    expect(sent.map(rpc).filter((frame) => frame.method === "turn/start")).toHaveLength(0);
  });

  test("restores prompt navigation from resumed Codex turns and replaces the previous conversation", async () => {
    const termId = "resumed-prompt-history";
    await session.start(termId, codexLaunch, "H:/project");
    await codexHandshake();
    for (const [threadId, prompts] of [
      ["old-one", ["First command", "Second command", "Second command"]],
      ["old-two", ["Different conversation"]],
    ] as const) {
      const resuming = session.resume(termId, threadId);
      await flush();
      const request = sent.map(rpc).findLast((message) => message.method === "thread/resume");
      feed({ id: request?.id, result: { thread: {
        id: threadId,
        turns: prompts.map((text, index) => ({
          id: `turn-${index}`, status: "completed",
          items: [{ type: "userMessage", id: `user-${index}`, content: [{ type: "text", text }] }],
        })),
      } } });
      await resuming;
      expect(session.get(termId)?.items.filter((item) => item.kind === "notice")).toEqual([
        expect.objectContaining({ text: "Resumed the previous session" }),
      ]);
      expect(session.localPromptHistory(termId)).toEqual([...new Set(prompts)]);
    }
    session.submit(termId, "New follow-up");
    expect(session.localPromptHistory(termId)).toEqual(["Different conversation", "New follow-up"]);
  });

  beforeEach(() => {
    incidents.length = 0;
    sent.length = 0;
    spawn = null;
    frameSink = null;
    spawnFailure = null;
    spawnFailureOnce = false;
    sendOverride = null;
    readAntigravityActivity = null;
    nativeStops = 0;
    nativeStopModes.length = 0;
    session.setFollowupMode("queue");
    session.setCodexCapacityReply({ enabled: false, message: "continue" });
  });

  afterEach(() => {
    session.stopAll();
    session.setFollowupMode("queue");
    session.setCodexCapacityReply({ enabled: false, message: "continue" });
  });

  describe("automatic Codex capacity replies", () => {
    const capacityError = "Selected model is at capacity. Please try a different model.";
    const originalSetTimeout = stubWindow.setTimeout;
    const originalClearTimeout = stubWindow.clearTimeout;
    let now = 0;
    let timerId = -1;
    const timers = new Map<number, { at: number; callback: () => void }>();

    beforeEach(() => {
      now = 0;
      timerId = -1;
      timers.clear();
      stubWindow.setTimeout = ((callback: () => void, delay: number) => {
        if (delay !== 2000) return originalSetTimeout(callback, delay);
        const id = timerId--;
        timers.set(id, { at: now + delay, callback });
        return id;
      }) as typeof originalSetTimeout;
      stubWindow.clearTimeout = ((id: number) => {
        if (timers.delete(id)) return;
        originalClearTimeout(id);
      }) as typeof originalClearTimeout;
    });

    afterEach(() => {
      session.stopAll();
      stubWindow.setTimeout = originalSetTimeout;
      stubWindow.clearTimeout = originalClearTimeout;
      timers.clear();
    });

    function advance(ms: number): void {
      now += ms;
      for (const [id, timer] of [...timers]) {
        if (timer.at > now) continue;
        timers.delete(id);
        timer.callback();
      }
    }

    function starts(): Record<string, unknown>[] {
      return sent.map(rpc).filter((message) => message.method === "turn/start");
    }

    async function failPrompt(termId: string, message = capacityError): Promise<void> {
      session.submit(termId, "Do the work");
      feed({ id: starts().at(-1)?.id, error: { code: -32000, message } });
      await flush();
      expect(session.get(termId)?.status).toBe("idle");
    }

    test("is disabled by default", async () => {
      await session.start("capacity-default", codexLaunch, "H:/project");
      await codexHandshake();
      await failPrompt("capacity-default");
      advance(2000);
      expect(starts()).toHaveLength(1);
      expect(timers.size).toBe(0);
    });

    test("sends the custom message at two seconds and preserves the composer", async () => {
      const termId = "capacity-custom";
      session.setCodexCapacityReply({ enabled: true, message: "Please continue the task." });
      await session.start(termId, codexLaunch, "H:/project");
      await codexHandshake();
      await failPrompt(termId);
      session.setDraft(termId, "My unfinished draft");
      session.setDraftImages(termId, [image]);
      advance(1999);
      expect(starts()).toHaveLength(1);
      advance(1);
      expect(starts()).toHaveLength(2);
      expect(starts().at(-1)?.params).toMatchObject({
        input: [{ type: "text", text: "Please continue the task." }],
      });
      expect(session.get(termId)?.items.at(-1)).toMatchObject({
        kind: "user", text: "Please continue the task.",
      });
      expect(session.getDraft(termId)).toBe("My unfinished draft");
      expect(session.getDraftImages(termId)).toEqual([image]);
      advance(2000);
      expect(starts()).toHaveLength(2);
    });

    test("replies once to duplicate failed-turn notifications", async () => {
      const termId = "capacity-completed";
      session.setCodexCapacityReply({ enabled: true, message: "continue" });
      await session.start(termId, codexLaunch, "H:/project");
      await codexHandshake();
      session.submit(termId, "Do the work");
      feed({ id: starts().at(-1)?.id, result: { turn: { id: "failed-turn" } } });
      await flush();
      const completion = {
        method: "turn/completed",
        params: {
          threadId: session.get(termId)?.sessionId,
          turn: { id: "failed-turn", status: "failed", error: { message: capacityError } },
        },
      };
      feed(completion);
      feed(completion);
      expect(timers.size).toBe(1);
      await new Promise((resolve) => originalSetTimeout(resolve, 850));
      expect(session.get(termId)?.status).toBe("idle");
      advance(2000);
      expect(starts()).toHaveLength(2);
      feed(completion);
      advance(2000);
      expect(starts()).toHaveLength(2);
    });

    test("does not reply to other errors or blank configured messages", async () => {
      const termId = "capacity-filter";
      session.setCodexCapacityReply({ enabled: true, message: "continue" });
      await session.start(termId, codexLaunch, "H:/project");
      await codexHandshake();
      await failPrompt(termId, "Rate limit exceeded");
      advance(2000);
      expect(starts()).toHaveLength(1);
      session.setCodexCapacityReply({ enabled: true, message: "  \n " });
      await failPrompt(termId);
      advance(2000);
      expect(starts()).toHaveLength(2);
    });

    test("cancels pending replies when disabled or edited without replaying the old error", async () => {
      const termId = "capacity-toggle";
      session.setCodexCapacityReply({ enabled: true, message: "continue" });
      await session.start(termId, codexLaunch, "H:/project");
      await codexHandshake();
      await failPrompt(termId);
      advance(1000);
      session.setCodexCapacityReply({ enabled: false, message: "continue" });
      advance(1000);
      expect(starts()).toHaveLength(1);
      session.setCodexCapacityReply({ enabled: true, message: "continue" });
      advance(2000);
      expect(starts()).toHaveLength(1);
      await failPrompt(termId);
      session.setCodexCapacityReply({ enabled: true, message: "Another reply" });
      advance(2000);
      expect(starts()).toHaveLength(2);
    });

    test("cancels after a manual message even if that turn finishes before the timer", async () => {
      const termId = "capacity-manual";
      session.setCodexCapacityReply({ enabled: true, message: "continue" });
      await session.start(termId, codexLaunch, "H:/project");
      await codexHandshake();
      await failPrompt(termId);
      await failPrompt(termId, "A different failure");
      advance(2000);
      expect(starts()).toHaveLength(2);
    });

    test("cancels when interrupted, closed, or replaced by a new chat", async () => {
      const termId = "capacity-lifecycle";
      session.setCodexCapacityReply({ enabled: true, message: "continue" });
      await session.start(termId, codexLaunch, "H:/project");
      await codexHandshake();
      await failPrompt(termId);
      session.interrupt(termId);
      advance(2000);
      expect(starts()).toHaveLength(1);
      await failPrompt(termId);
      sent.length = 0;
      await session.newChat(termId);
      advance(2000);
      expect(starts()).toHaveLength(0);
      await codexHandshake();
      await failPrompt(termId);
      session.stop(termId);
      advance(2000);
      expect(starts()).toHaveLength(1);
    });

    test("replies again when the automatic follow-up receives a new capacity error", async () => {
      const termId = "capacity-repeat";
      session.setCodexCapacityReply({ enabled: true, message: "continue" });
      await session.start(termId, codexLaunch, "H:/project");
      await codexHandshake();
      await failPrompt(termId);
      advance(2000);
      feed({ id: starts().at(-1)?.id, error: { code: -32000, message: capacityError } });
      await flush();
      advance(1999);
      expect(starts()).toHaveLength(2);
      advance(1);
      expect(starts()).toHaveLength(3);
    });
  });

  async function signedOutCodex(termId: string, launch = codexLaunch): Promise<void> {
    await session.start(termId, launch, "H:/project");
    await flush();
    feed({ id: sent.map(rpc).find((message) => message.method === "initialize")?.id, result: {} });
    await flush();
    feed({ id: "duckweed-account-read", result: { account: null, requiresOpenaiAuth: true } });
    await flush();
  }

  async function externalCodexLogin(): Promise<void> {
    feed({ method: "account/updated", params: { authMode: "chatgpt" } });
    feed({ id: "duckweed-account-sync", result: { account: { type: "chatgpt" }, requiresOpenaiAuth: true } });
    await flush();
    const opened = sent.map(rpc).findLast((message) => message.method === "thread/start");
    feed({ id: opened?.id, result: { thread: { id: "signed-in-thread" }, model: "gpt-5" } });
    await flush();
  }

  test("holds an opening prompt while signed out and releases it after CLI login", async () => {
    const termId = "codex-login-queue";
    await signedOutCodex(termId, { ...codexLaunch, prompt: "Inspect the project" });
    expect(session.get(termId)).toMatchObject({ status: "idle", authenticationRequired: true });
    session.flushRecovery();
    expect(workspaceRecovery.get(termId)?.agent?.queued).toHaveLength(1);
    expect(session.readyForScheduledSend(termId)).toBe(false);
    expect(sent.map(rpc).some((message) => message.method === "turn/start")).toBe(false);
    await externalCodexLogin();
    expect(sent.map(rpc).filter((message) => message.method === "turn/start")).toHaveLength(1);
    expect(session.get(termId)?.pending).toHaveLength(0);
  });

  test("keeps a rejected signed-out submission and its image in the composer", async () => {
    const termId = "codex-login-draft";
    await signedOutCodex(termId);
    session.setDraft(termId, "Keep this draft");
    session.setDraftImages(termId, [image]);
    expect(session.submit(termId, "Keep this draft", [image])).toBe(false);
    expect(session.submit(termId, "Keep this draft", [image])).toBe(false);
    expect(session.get(termId)?.items.filter((item) => item.kind === "notice" && item.text.includes("Codex is signed out"))).toHaveLength(1);
    expect(session.getDraft(termId)).toBe("Keep this draft");
    expect(session.getDraftImages(termId)).toEqual([image]);
  });

  test("uses protocol logout without replacing the Codex pane with a terminal", async () => {
    const termId = "codex-protocol-logout";
    const handoffs: session.AgentAuthRequest[] = [];
    const unsubscribe = session.subscribeAuthRequest((request) => handoffs.push(request));
    try {
      await session.start(termId, codexLaunch, "H:/project");
      await codexHandshake();
      expect(session.submit(termId, "/logout")).toBe(true);
      const logout = sent.map(rpc).find((message) => message.method === "account/logout");
      expect(logout).toBeDefined();
      feed({ id: logout?.id, result: {} });
      await flush();
      feed({ id: "duckweed-account-sync", result: { account: null, requiresOpenaiAuth: true } });
      await flush();
      expect(session.get(termId)).toMatchObject({ status: "idle", authenticationRequired: true });
      expect(handoffs).toHaveLength(0);
    } finally { unsubscribe(); }
  });

  test("waits for sign-in before resuming the user's chosen thread", async () => {
    const termId = "codex-resume-after-login";
    await signedOutCodex(termId);
    await session.resume(termId, "stored-thread");
    expect(sent.map(rpc).some((message) => message.method === "thread/resume")).toBe(false);
    await externalCodexLogin();
    expect(sent.map(rpc).find((message) => message.method === "thread/resume")?.params)
      .toMatchObject({ threadId: "stored-thread" });
    expect(sent.map(rpc).some((message) => message.method === "turn/start")).toBe(false);
  });

  test("restores the draft and attachments after a credential service reload", async () => {
    const termId = "codex-auth-reconnect";
    await session.start(termId, codexLaunch, "H:/project");
    await codexHandshake();
    session.submit(termId, "An earlier prompt");
    const turn = sent.map(rpc).find((message) => message.method === "turn/start");
    feed({ id: turn?.id, result: { turn: { id: "saved-turn" } } });
    feed({ method: "turn/completed", params: { threadId: "01900000-0000-7000-8000-000000000001", turn: { id: "saved-turn", status: "completed", items: [] } } });
    await new Promise((resolve) => setTimeout(resolve, 850));
    session.setDraft(termId, "Continue after login");
    session.setDraftImages(termId, [image]);
    const before = sent.map(rpc).filter((message) => message.method === "initialize").length;
    const surfaceStates: Array<boolean> = [];
    const unsubscribe = session.subscribe(termId, () => surfaceStates.push(session.isActive(termId)));
    frameSink?.({ kind: "exit", code: 0, reconnect: true });
    await new Promise((resolve) => setTimeout(resolve, 10));
    for (let count = 0; count < 10; count++) await flush();
    unsubscribe();
    expect(surfaceStates.length).toBeGreaterThan(0);
    expect(surfaceStates.every(Boolean)).toBe(true);
    expect(sent.map(rpc).filter((message) => message.method === "initialize")).toHaveLength(before + 1);
    expect(session.getDraft(termId)).toBe("Continue after login");
    expect(session.getDraftImages(termId)).toEqual([image]);
    expect(session.get(termId)?.status).toBe("starting");
    await codexHandshake("temporary-thread");
    const resume = sent.map(rpc).findLast((message) => message.method === "thread/resume");
    expect(resume?.params).toMatchObject({ threadId: "01900000-0000-7000-8000-000000000001" });
    expect(session.getDraft(termId)).toBe("Continue after login");
  });

  test.each(["steer", "queue"] as const)("preserves Codex background activity after an async question in %s mode", async (mode) => {
    const termId = `codex-async-${mode}`;
    const threadId = "async-thread";
    expect(await session.start(termId, codexLaunch, "H:/project")).toBeNull();
    await codexHandshake(threadId);
    session.setFollowupMode(mode);
    session.submit(termId, "Update the website");
    await flush();
    const start = sent.map(rpc).find((message) => message.method === "turn/start");
    feed({ id: start?.id, result: { turn: { id: "background" } } });
    feed({ method: "turn/started", params: { threadId, turn: { id: "background", status: "inProgress" } } });
    feed({
      method: "item/completed",
      params: { threadId, turnId: "background", item: {
        id: "question", type: "agentMessage", phase: "final_answer", delivery: "async",
        text: "Where are the reference images?", questions: [{ title: "Where are the reference images?" }],
      } },
    });
    // Reproduce a human reply after the production completion quiet window.
    await new Promise((resolve) => setTimeout(resolve, 850));
    expect(session.get(termId)?.status).toBe("working");
    session.submit(termId, "The images are in Assets");
    await flush();
    expect(sent.map(rpc).filter((message) => message.method === "turn/start")).toHaveLength(1);
    if (mode === "steer") {
      const steer = sent.map(rpc).find((message) => message.method === "turn/steer");
      expect(steer).toMatchObject({ params: { threadId, expectedTurnId: "background" } });
      feed({ id: steer?.id, result: { turnId: "background" } });
      await flush();
      expect(session.get(termId)?.pending).toHaveLength(0);
    } else {
      expect(session.get(termId)?.pending).toHaveLength(1);
    }
    feed({ method: "item/started", params: { threadId, turnId: "background", item: {
      id: "inspect", type: "commandExecution", command: "rg --files Assets", status: "inProgress",
    } } });
    feed({ method: "item/agentMessage/delta", params: {
      threadId, turnId: "background", itemId: "progress", delta: "Inspecting the images.",
    } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(session.get(termId)?.status).toBe("working");
    expect(session.get(termId)?.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "tool", command: "rg --files Assets", status: "running" }),
      expect.objectContaining({ kind: "assistant", text: "Inspecting the images." }),
    ]));
    feed({ method: "turn/completed", params: { threadId, turn: { id: "background", status: "completed" } } });
    await new Promise((resolve) => setTimeout(resolve, 850));
    expect(session.get(termId)?.status).toBe(mode === "queue" ? "working" : "idle");
    expect(sent.map(rpc).filter((message) => message.method === "turn/start")).toHaveLength(mode === "queue" ? 2 : 1);
  });

  test.each(["steer", "queue"] as const)(
    "keeps Claude background work active without premature completion in %s mode", async (mode) => {
      const termId = `claude-background-${mode}`;
      const completions: string[] = [];
      const unsubscribe = session.subscribeTurnEnd((id) => completions.push(id));
      try {
        await session.start(termId, { ...grokLaunch, agent: "claude", program: "claude" }, "H:/project");
        await flush();
        session.setFollowupMode(mode);
        session.submit(termId, "Review the repository");
        await flush();
        const startedAt = session.get(termId)?.workStartedAt;
        feed({ type: "assistant", message: { content: [{ type: "tool_use", id: "call-1",
          name: "Agent", input: { description: "Review parser" } }] } });
        feed({ type: "user", toolUseResult: { status: "async_launched", agentId: "agent-1" },
          message: { content: [{ type: "tool_result", tool_use_id: "call-1", content: "Launched" }] } });
        feed({ type: "assistant", message: { stop_reason: "end_turn",
          content: [{ type: "text", text: "I will continue when the agent finishes." }] } });
        feed({ type: "result", is_error: false });
        expect(session.get(termId)?.status).toBe("working");
        expect(session.get(termId)?.workStartedAt).toBe(startedAt);
        expect(completions).toHaveLength(0);

        session.submit(termId, "Also check the tests");
        await flush();
        const userMessages = () => sent.map(rpc).filter((message) => message.type === "user");
        expect(userMessages()).toHaveLength(mode === "steer" ? 2 : 1);
        expect(session.get(termId)?.pending).toHaveLength(mode === "queue" ? 1 : 0);
        feed({ type: "system", subtype: "task_notification", task_id: "agent-1",
          status: "completed", summary: "Parser reviewed" });
        expect(session.get(termId)?.status).toBe("working");
        expect(completions).toHaveLength(0);
        feed({ type: "assistant", message: { stop_reason: "end_turn",
          content: [{ type: "text", text: "The review is complete." }] } });
        await flush();
        expect(session.get(termId)?.status).toBe(mode === "queue" ? "working" : "idle");
        expect(userMessages()).toHaveLength(2);
        expect(session.get(termId)?.pending).toHaveLength(0);
        if (mode === "queue") feed({ type: "result", is_error: false });
        expect(completions).toEqual([termId]);
      } finally {
        unsubscribe();
      }
    },
  );

  test("does not overlay GROK_CONFIG follow_up_behavior when spawning Grok", async () => {
    expect(await session.start("t-grok-env", grokLaunch, "H:/project")).toBeNull();
    expect(spawn?.env?.GROK_CONFIG).toBeUndefined();
  });

  test("steers a working Grok session instead of restoring the follow-up into the local queue", async () => {
    expect(await session.start("t-grok-steer", grokLaunch, "H:/project")).toBeNull();
    await handshake();
    expect(session.get("t-grok-steer")?.status).toBe("idle");
    expect(session.canSteer("t-grok-steer")).toBe(true);

    session.submit("t-grok-steer", "fix the parser");
    await flush();
    expect(session.get("t-grok-steer")?.status).toBe("working");
    const originalPrompts = sent.map(rpc).filter((message) => message.method === "session/prompt");
    expect(originalPrompts).toHaveLength(1);

    session.setFollowupMode("steer");
    session.submit("t-grok-steer", "Focus on the failing test");
    await flush();

    const interject = sent.map(rpc).find((message) => message.method === "_x.ai/interject");
    expect(interject).toMatchObject({
      method: "_x.ai/interject",
      params: { sessionId: "s1", text: "Focus on the failing test" },
    });
    expect(sent.map(rpc).filter((message) => message.method === "session/prompt")).toHaveLength(1);
    expect(sent.map(rpc).some((message) => message.method === "session/cancel")).toBe(false);

    feed({ jsonrpc: "2.0", id: interject?.id, result: { status: "queued" } });
    await flush();

    const state = session.get("t-grok-steer");
    expect(state?.pending).toEqual([]);
    expect(state?.status).toBe("working");
    expect(state?.items.filter((item) => item.kind === "notice")).toEqual([]);
    const users = state?.items.filter((item) => item.kind === "user") ?? [];
    expect(users.at(-1)).toMatchObject({
      text: "Focus on the failing test",
      sameTurn: true,
    });
  });

  test("queues locally when Grok rejects mid-turn interject", async () => {
    expect(await session.start("t-grok-interject-miss", grokLaunch, "H:/project")).toBeNull();
    await handshake();
    session.submit("t-grok-interject-miss", "fix the parser");
    await flush();

    session.setFollowupMode("steer");
    session.submit("t-grok-interject-miss", "Focus on the failing test");
    await flush();
    const interject = sent.map(rpc).find((message) => message.method === "_x.ai/interject");
    feed({
      jsonrpc: "2.0",
      id: interject?.id,
      error: { code: -32601, message: "Method not found" },
    });
    await flush();

    const state = session.get("t-grok-interject-miss");
    expect(state?.pending).toHaveLength(1);
    expect(state?.pending[0].text).toBe("Focus on the failing test");
    expect(state?.status).toBe("working");
    expect(state?.items.some((item) => item.kind === "user" && item.sameTurn)).toBe(false);
    expect(
      state?.items.some(
        (item) =>
          item.kind === "notice" &&
          item.text.includes("The active turn could not be steered"),
      ),
    ).toBe(true);
    expect(sent.map(rpc).filter((message) => message.method === "session/prompt")).toHaveLength(1);
  });

  test("Send now steers a queued Grok follow-up", async () => {
    expect(await session.start("t-grok-send-now", grokLaunch, "H:/project")).toBeNull();
    await handshake();
    session.setFollowupMode("queue");
    session.submit("t-grok-send-now", "first");
    await flush();
    session.submit("t-grok-send-now", "do this now");
    const queued = session.get("t-grok-send-now")?.pending ?? [];
    expect(queued).toHaveLength(1);

    session.sendQueuedNow("t-grok-send-now", queued[0].id);
    await flush();
    const interject = sent.map(rpc).find((message) => message.method === "_x.ai/interject");
    expect(interject).toMatchObject({
      method: "_x.ai/interject",
      params: { sessionId: "s1", text: "do this now" },
    });
    feed({ jsonrpc: "2.0", id: interject?.id, result: { status: "queued" } });
    await flush();

    const state = session.get("t-grok-send-now");
    expect(state?.pending).toEqual([]);
    expect(state?.items.at(-1)).toMatchObject({
      kind: "user",
      text: "do this now",
      sameTurn: true,
    });
    expect(sent.map(rpc).filter((message) => message.method === "session/prompt")).toHaveLength(1);
  });

  test("does not expose same-turn steering for Cursor", async () => {
    expect(await session.start("t-cursor", cursorLaunch, "H:/project")).toBeNull();
    await handshake();
    expect(session.canSteer("t-cursor")).toBe(false);
    expect(spawn?.env?.GROK_CONFIG).toBeUndefined();

    session.submit("t-cursor", "first");
    await flush();
    session.setFollowupMode("steer");
    session.submit("t-cursor", "nudge");
    const state = session.get("t-cursor");
    expect(state?.pending).toHaveLength(1);
    expect(state?.pending[0].text).toBe("nudge");
    expect(
      sent.map(rpc).filter((message) => message.method === "session/prompt"),
    ).toHaveLength(1);
  });

  test("opens an existing OpenCode conversation with its native session flag", async () => {
    const requests: session.AgentAuthRequest[] = [];
    const unsubscribe = session.subscribeAuthRequest((request) => requests.push(request));
    try {
      expect(await session.start("t-opencode-native", openCodeLaunch, "H:/project")).toBeNull();
      await handshake();

      expect(session.handoffToNative("t-opencode-native")).toBe(true);
      expect(requests).toEqual([
        expect.objectContaining({
          termId: "t-opencode-native",
          agent: "opencode",
          action: "native",
          command: 'opencode --session "s1"',
        }),
      ]);
    } finally {
      unsubscribe();
    }
  });

  test("opens bare Codex natively when its provisional empty thread was not saved", async () => {
    const requests: session.AgentAuthRequest[] = [];
    const unsubscribe = session.subscribeAuthRequest((request) => requests.push(request));
    try {
      expect(await session.start("t-codex-native-empty", codexLaunch, "H:/project")).toBeNull();
      await codexHandshake();

      expect(session.handoffToNative("t-codex-native-empty")).toBe(true);
      expect(requests).toEqual([
        expect.objectContaining({
          termId: "t-codex-native-empty",
          agent: "codex",
          action: "native",
          command: "codex",
        }),
      ]);
    } finally {
      unsubscribe();
    }
  });

  test("resumes Codex natively after the conversation has a user turn", async () => {
    const requests: session.AgentAuthRequest[] = [];
    const unsubscribe = session.subscribeAuthRequest((request) => requests.push(request));
    const sessionId = "01900000-0000-7000-8000-000000000002";
    try {
      expect(await session.start("t-codex-native-started", codexLaunch, "H:/project")).toBeNull();
      await codexHandshake(sessionId);
      session.submit("t-codex-native-started", "Fix the parser");
      await flush();

      // Native handoff is gated while the turn is active. Completing it also
      // models the point at which Codex has persisted the rollout for resume.
      const turnStart = sent.map(rpc).find((message) => message.method === "turn/start");
      feed({ jsonrpc: "2.0", id: turnStart?.id, result: { turn: { id: "turn-1" } } });
      feed({
        method: "turn/completed",
        params: { threadId: sessionId, turn: { id: "turn-1", status: "completed", items: [] } },
      });
      await new Promise((resolve) => setTimeout(resolve, 850));

      expect(session.handoffToNative("t-codex-native-started")).toBe(true);
      expect(requests.at(-1)).toEqual(
        expect.objectContaining({
          termId: "t-codex-native-started",
          agent: "codex",
          action: "native",
          command: `codex resume "${sessionId}"`,
        }),
      );
    } finally {
      unsubscribe();
    }
  });

  test("opens a new desktop conversation with the workspace and keeps the draft", async () => {
    await session.start("desktop-empty", codexLaunch, "H:/project");
    await codexHandshake("provisional");
    session.setDraft("desktop-empty", "Use my open Chrome");
    const stops = nativeStops;
    expect(await session.continueInCodexDesktop("desktop-empty")).toBe(true);
    expect(desktopOpens.at(-1)).toEqual({ threadId: null, cwd: "H:/project", prompt: "Use my open Chrome" });
    expect(session.getDraft("desktop-empty")).toBe("Use my open Chrome");
    expect(nativeStops).toBe(stops);
    expect(session.get("desktop-empty")).not.toBeNull();
  });

  test("opens the persisted desktop thread and refuses handoff during work", async () => {
    await session.start("desktop-persisted", codexLaunch, "H:/project");
    await codexHandshake("saved-thread");
    session.submit("desktop-persisted", "Check Chrome");
    await flush();
    const starts = sent.map(rpc).filter(message => message.method === "turn/start");
    const call = starts.at(-1)!;
    feed({ id: call.id, result: { turn: { id: "desktop-turn" } } });
    const opens = desktopOpens.length;
    expect(await session.continueInCodexDesktop("desktop-persisted")).toBe(false);
    expect(desktopOpens).toHaveLength(opens);
    feed({ method: "turn/completed", params: { threadId: "saved-thread", turn: { id: "desktop-turn", status: "completed", items: [] } } });
    await new Promise(resolve => setTimeout(resolve, 850));
    expect(await session.continueInCodexDesktop("desktop-persisted")).toBe(true);
    expect(desktopOpens.at(-1)).toEqual({ threadId: "saved-thread", cwd: "H:/project", prompt: undefined });
  });

  test("desktop launch errors preserve the conversation and draft", async () => {
    await session.start("desktop-failure", codexLaunch, "H:/project");
    await codexHandshake("provisional");
    session.setDraft("desktop-failure", "Keep this");
    desktopFailure = true;
    try {
      expect(await session.continueInCodexDesktop("desktop-failure")).toBe(false);
      expect(session.getDraft("desktop-failure")).toBe("Keep this");
      expect(session.get("desktop-failure")?.items.at(-1)).toMatchObject({ kind: "notice", text: expect.stringContaining("No desktop URL handler") });
    } finally { desktopFailure = false; }
  });

  test.each([
    ["/btw", "queue"],
    ["/side", "queue"],
    ["/btw", "steer"],
    ["/side", "steer"],
  ] as const)("runs Claude %s separately during an active turn in %s mode", async (command, mode) => {
    const termId = `claude-side-${command.slice(1)}-${mode}`;
    await session.start(termId, { ...grokLaunch, agent: "claude", program: "claude" }, "H:/project");
    await flush();
    feed({ type: "system", subtype: "init", session_id: "main-session" });
    session.setFollowupMode(mode);
    session.submit(termId, "Keep working on the main task");
    await flush();
    expect(session.get(termId)?.status).toBe("working");
    const mainItems = session.get(termId)?.items;
    const beforeSide = sent.length;

    expect(session.submit(termId, `${command} Which file was that?`)).toBe(true);
    await flush();
    const sideMessages = sent.slice(beforeSide).map(rpc);
    expect(sideMessages).toEqual([
      expect.objectContaining({
        type: "control_request",
        request: { subtype: "side_question", question: "Which file was that?" },
      }),
    ]);
    expect(session.get(termId)).toMatchObject({
      status: "working",
      pending: [],
      sideQuestion: { command, question: "Which file was that?", status: "asking" },
    });
    expect(session.get(termId)?.items).toEqual(mainItems);

    feed({ type: "control_response", response: {
      subtype: "success",
      request_id: sideMessages[0].request_id,
      response: { response: "src/config.ts" },
    } });
    expect(session.get(termId)).toMatchObject({
      status: "working",
      pending: [],
      sideQuestion: { command, answer: "src/config.ts", status: "answered" },
    });
    expect(session.get(termId)?.items).toEqual(mainItems);
  });

  test("continues the side chat from its panel and starts fresh after closing", async () => {
    const termId = "claude-side-panel";
    await session.start(termId, { ...grokLaunch, agent: "claude", program: "claude" }, "H:/project");
    await flush();
    feed({ type: "system", subtype: "init", session_id: "main-session" });
    session.submit(termId, "Keep working on the main task");
    await flush();
    const mainItems = session.get(termId)?.items;
    const reply = (text: string) => {
      const request = rpc(sent.at(-1)!);
      feed({ type: "control_response", response: {
        subtype: "success",
        request_id: request.request_id,
        response: { response: text },
      } });
    };

    session.submit(termId, "/btw Which file was that?");
    await flush();
    reply("src/config.ts");
    const draftBefore = session.getDraft(termId);
    expect(session.submitSide(termId, "What does it export?")).toBe(true);
    await flush();
    expect((rpc(sent.at(-1)!).request as { question: string }).question).toContain("Assistant: src/config.ts");
    reply("A config object.");
    const conversation = session.get(termId)?.sideConversation;
    expect(conversation).toMatchObject({ command: "/btw" });
    expect(conversation?.turns.map((turn) => turn.answer)).toEqual(["src/config.ts", "A config object."]);
    expect(session.get(termId)?.items).toEqual(mainItems);
    expect(session.getDraft(termId)).toBe(draftBefore);

    session.dismissSideQuestion(termId);
    expect(session.get(termId)?.sideConversation).toBeNull();
    session.submit(termId, "/side Something else");
    await flush();
    expect((rpc(sent.at(-1)!).request as { question: string }).question).toBe("Something else");
    expect(session.get(termId)?.sideConversation?.id).not.toBe(conversation?.id);
    expect(session.get(termId)?.sideConversation?.turns).toHaveLength(1);
  });

  test("routes /side with an image into a fork instead of the main Codex turn", async () => {
    expect(await session.start("t-codex-side-image", codexLaunch, "H:/project")).toBeNull();
    await codexHandshake();
    const beforeSubmit = sent.length;

    session.submit("t-codex-side-image", "/side inspect this", [image]);
    await flush();

    const submitted = sent.slice(beforeSubmit).map(rpc);
    const fork = submitted.find((message) => message.method === "thread/fork");
    expect(fork).toBeDefined();
    expect(submitted.some((message) => message.method === "turn/start")).toBe(false);
    expect(session.get("t-codex-side-image")?.sideQuestion).toMatchObject({
      question: "inspect this",
      images: [image],
    });

    feed({ jsonrpc: "2.0", id: fork?.id, result: { thread: { id: "side_image" } } });
    await flush();

    const sideTurn = sent.map(rpc).find(
      (message) =>
        message.method === "turn/start" &&
        (message.params as Record<string, unknown>)?.threadId === "side_image",
    );
    expect(sideTurn).toMatchObject({
      params: {
        input: [
          { type: "text", text: "inspect this" },
          { type: "image", url: image.dataUrl },
        ],
      },
    });
  });

  test("runs image-backed /side immediately while the main Codex turn is working", async () => {
    expect(await session.start("t-codex-side-image-working", codexLaunch, "H:/project")).toBeNull();
    await codexHandshake();
    session.submit("t-codex-side-image-working", "keep working");
    await flush();
    expect(session.get("t-codex-side-image-working")?.status).toBe("working");
    const beforeSide = sent.length;

    session.submit("t-codex-side-image-working", "/side inspect this", [image]);
    await flush();

    const sideMessages = sent.slice(beforeSide).map(rpc);
    expect(sideMessages.some((message) => message.method === "thread/fork")).toBe(true);
    expect(session.get("t-codex-side-image-working")?.pending).toEqual([]);
    expect(session.get("t-codex-side-image-working")?.sideQuestion).toMatchObject({
      question: "inspect this",
      images: [image],
      status: "asking",
    });
  });

  test("keeps Antigravity working across out-of-order replies to steering prompts", async () => {
    const termId = "antigravity-steering";
    const launch: AgentLaunch = { ...grokLaunch, agent: "antigravity", program: "agy" };
    const completions: string[] = [];
    const unsubscribe = session.subscribeTurnEnd((id) => completions.push(id));
    try {
      await session.start(termId, launch, "H:/project");
      await handshake();
      expect(session.canSteer(termId)).toBe(true);

      session.submit(termId, "Work on the parser");
      session.setFollowupMode("steer");
      session.submit(termId, "Focus on the failing test", [image]);
      session.setFollowupMode("queue");
      session.submit(termId, "Use the smaller fixture");
      const queued = session.get(termId)!.pending[0];
      session.sendQueuedNow(termId, queued.id);
      await flush();

      const prompts = sent.map(rpc).filter((message) => message.method === "session/prompt");
      expect(prompts.map((message) => message.params)).toEqual([
        { sessionId: "s1", prompt: [{ type: "text", text: "Work on the parser" }] },
        {
          sessionId: "s1",
          prompt: [
            { type: "text", text: "Focus on the failing test" },
            { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
          ],
        },
        { sessionId: "s1", prompt: [{ type: "text", text: "Use the smaller fixture" }] },
      ]);
      expect(sent.map(rpc).some((message) => message.method === "session/cancel")).toBe(false);
      expect(session.get(termId)?.pending).toEqual([]);
      const userMessages = session.get(termId)?.items.filter((item) => item.kind === "user");
      expect(userMessages?.slice(1).map(({ text, sameTurn }) => ({ text, sameTurn }))).toEqual([
        { text: "Focus on the failing test", sameTurn: true },
        { text: "Use the smaller fixture", sameTurn: true },
      ]);

      for (const index of [0, 2, 1]) {
        feed({ jsonrpc: "2.0", id: prompts[index].id, result: { stopReason: "end_turn" } });
        await flush();
        expect(session.get(termId)?.status).toBe(index === 1 ? "idle" : "working");
        expect(completions).toEqual(index === 1 ? [termId] : []);
      }
    } finally {
      unsubscribe();
    }
  });

  test("keeps Antigravity busy after an ACP reply and detects autonomous resumption", async () => {
    const termId = "antigravity-native-activity";
    const launch: AgentLaunch = { ...grokLaunch, agent: "antigravity", program: "agy" };
    const prompts = () => sent.map(rpc).filter((message) => message.method === "session/prompt");
    let active = true;
    let onRead: (() => void) | undefined;
    readAntigravityActivity = (id) => {
      expect(id).toBe("s1");
      onRead?.();
      return active;
    };
    const completions: string[] = [];
    const unsubscribe = session.subscribeTurnEnd((id) => completions.push(id));
    const changeActivity = async (value: boolean) => {
      active = value;
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("Antigravity activity was not polled")), 3_000);
        onRead = () => {
          clearTimeout(timeout);
          resolve();
        };
      });
      onRead = undefined;
      await flush();
    };

    try {
      await session.start(termId, launch, "H:/project");
      await handshake();
      session.submit(termId, "Start a render and wait for it");
      session.submit(termId, "Review the finished render");
      await flush();
      const startedAt = session.get(termId)?.workStartedAt;

      feed({ jsonrpc: "2.0", id: prompts()[0].id, result: { stopReason: "end_turn" } });
      await flush();
      feed({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s1",
          update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "The render finished. Checking it now." } },
        },
      });
      expect(session.get(termId)?.status).toBe("working");
      expect(session.get(termId)?.workStartedAt).toBe(startedAt);
      expect(session.get(termId)?.pending.map(({ text }) => text)).toEqual(["Review the finished render"]);
      expect(prompts()).toHaveLength(1);
      expect(completions).toEqual([]);

      await changeActivity(false);
      expect(prompts()).toHaveLength(2);
      feed({ jsonrpc: "2.0", id: prompts()[1].id, result: { stopReason: "end_turn" } });
      await flush();
      expect(workStatusLabel(session.get(termId)!, Date.now())).toMatch(/^Worked for /);
      expect(completions).toEqual([termId]);

      await changeActivity(true);
      expect(workStatusLabel(session.get(termId)!, Date.now())).toMatch(/^Working for /);

      session.interrupt(termId);
      await flush();
      expect(sent.map(rpc)).toContainEqual({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: "s1" },
      });
      await changeActivity(false);
      expect(workStatusLabel(session.get(termId)!, Date.now())).toMatch(/^Worked for /);
      expect(completions).toEqual([termId]);
    } finally {
      unsubscribe();
    }
  });

  test.each([null, "gemini-4-neon"])("runs queued Antigravity turns in order (staged model: %s)", async (model) => {
    const termId = "antigravity-queued-turns";
    const launch: AgentLaunch = { ...grokLaunch, agent: "antigravity", program: "agy-queue-test.exe" };
    const prompts = () => sent.map(rpc).filter((message) => message.method === "session/prompt");

    await session.start(termId, launch, "H:/project");
    await handshake();
    session.submit(termId, "First task");
    if (model) session.configure(termId, "model", model);
    session.submit(termId, "Second task");
    session.submit(termId, "Third task");
    await flush();
    expect(prompts()).toHaveLength(1);

    for (const [index, text] of ["Second task", "Third task"].entries()) {
      feed({ jsonrpc: "2.0", id: prompts()[index].id, result: { stopReason: "end_turn" } });
      await flush();
      if (model && index === 0) {
        const config = sent.map(rpc).find((message) => message.method === "session/set_model");
        expect(config?.params).toEqual({ sessionId: "s1", modelId: model });
        expect(prompts()).toHaveLength(1);
        feed({ jsonrpc: "2.0", id: config?.id, result: {} });
        await flush();
      }
      expect(prompts()).toHaveLength(index + 2);
      expect(prompts().at(-1)?.params).toEqual({ sessionId: "s1", prompt: [{ type: "text", text }] });
      expect(session.get(termId)?.status).toBe("working");
      expect(session.get(termId)?.workStartedAt).not.toBeNull();
      expect(session.get(termId)?.pending.map((prompt) => prompt.text)).toEqual(
        index === 0 ? ["Third task"] : [],
      );
    }

    feed({ jsonrpc: "2.0", id: prompts()[2].id, result: { stopReason: "end_turn" } });
    await flush();
    expect(session.get(termId)?.status).toBe("idle");
  });

  test("restores completed Antigravity history silently and announces the next live turn", async () => {
    const termId = "recover-antigravity";
    const cwd = "H:/project";
    const launch: AgentLaunch = { ...grokLaunch, agent: "antigravity", program: "agy" };
    const update = (sessionUpdate: string, text: string) => feed({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "s1", update: { sessionUpdate, content: { type: "text", text } } },
    });

    await session.start(termId, launch, cwd);
    await handshake({ loadSession: true });
    session.submit(termId, "Earlier task");
    await flush();
    const earlier = sent.map(rpc).findLast((message) => message.method === "session/prompt")!;
    update("agent_message_chunk", "Earlier response");
    feed({ jsonrpc: "2.0", id: earlier.id, result: { stopReason: "end_turn" } });
    await flush();
    expect(session.get(termId)?.status).toBe("idle");
    session.flushRecovery();
    const saved = workspaceRecovery.get(termId)?.agent;
    expect(saved?.sessionId).toBe("s1");
    session.stop(termId);
    sent.length = 0;

    const completions: string[] = [];
    const unsubscribe = session.subscribeTurnEnd((id) => completions.push(id));
    try {
      await session.start(termId, { ...launch, resumeId: saved!.sessionId }, cwd, saved);
      await handshake({ loadSession: true });
      const load = sent.map(rpc).find((message) => message.method === "session/load")!;
      expect(load.params).toMatchObject({ sessionId: "s1" });
      update("user_message_chunk", "Earlier task");
      update("agent_message_chunk", "Earlier response");
      feed({ jsonrpc: "2.0", id: load.id, result: {} });
      await flush();

      expect(session.get(termId)?.status).toBe("idle");
      expect(session.get(termId)?.items).toContainEqual(expect.objectContaining({
        kind: "assistant", text: "Earlier response", streaming: false,
      }));
      expect(completions).toEqual([]);

      session.submit(termId, "New task");
      await flush();
      const prompt = sent.map(rpc).findLast((message) => message.method === "session/prompt")!;
      expect(prompt.params).toMatchObject({
        sessionId: "s1", prompt: [{ type: "text", text: "New task" }],
      });
      update("agent_message_chunk", "New response");
      feed({ jsonrpc: "2.0", id: prompt.id, result: { stopReason: "end_turn" } });
      await flush();

      expect(completions).toEqual([termId]);
    } finally {
      unsubscribe();
    }
  });

  test.each([
    ["antigravity", "agy"],
    ["claude", "claude"],
    ["codex", "codex"],
    ["cursor", "cursor-agent"],
    ["grok", "grok"],
    ["opencode", "opencode"],
  ] as const)("%s requires two Ctrl+C presses to exit", async (agent, program) => {
    const termId = `t-${agent}-exit-confirm`;
    expect(await session.start(termId, { ...grokLaunch, agent, program }, "H:/project")).toBeNull();
    try {
      expect(session.requestExit(termId)).toBe("armed");
      expect(session.get(termId)?.exitArmed).toBe(true);
      expect(session.requestExit(termId)).toBe("close");
    } finally {
      session.stop(termId);
    }
    expect(session.requestExit(termId)).toBe("none");
  });

  test("Ctrl+C confirmation expires and resets when sending a prompt", async () => {
    const termId = "t-codex-exit-timeout";
    const originalNow = Date.now;
    expect(await session.start(termId, codexLaunch, "H:/project")).toBeNull();
    try {
      await codexHandshake();
      expect(session.requestExit(termId)).toBe("armed");
      Date.now = () => originalNow() + 2000;
      expect(session.requestExit(termId)).toBe("armed");

      expect(session.submit(termId, "Keep going")).toBe(true);
      expect(session.get(termId)?.exitArmed).toBe(false);
      expect(session.requestExit(termId)).toBe("armed");
    } finally {
      Date.now = originalNow;
      session.stop(termId);
    }
  });

  test("defers turn completion and scheduled sends until active background subagents finish", async () => {
    const termId = "t-subagent-deferred-completion";
    const completions: string[] = [];
    const unsubscribe = session.subscribeTurnEnd((id) => completions.push(id));
    try {
      expect(await session.start(termId, grokLaunch, "H:/project")).toBeNull();
      await handshake();

      session.submit(termId, "Audit in background");
      await flush();
      const prompt = sent.map(rpc).findLast((message) => message.method === "session/prompt")!;

      feed({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "bg-task-1",
            title: "Task",
            kind: "other",
            status: "in_progress",
            rawInput: {
              description: "Background audit",
              prompt: "Audit routes",
              run_in_background: true,
              task_id: "grok-bg-9",
            },
            _meta: { "x.ai/tool": { name: "Task" } },
          },
        },
      });
      feed({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s1",
          update: {
            sessionUpdate: "task_backgrounded",
            task_id: "grok-bg-9",
            tool_call_id: "bg-task-1",
            description: "Auditing routes",
          },
        },
      });
      // Parent turn ends while the background subagent is still running.
      feed({ jsonrpc: "2.0", id: prompt.id, result: { stopReason: "end_turn" } });
      await flush();

      expect(session.get(termId)?.status).toBe("idle");
      expect(session.readyForScheduledSend(termId)).toBe(false);
      expect(completions).toEqual([]);

      // When the subagent completes, completion fires once and scheduled sends unblock.
      feed({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s1",
          update: {
            sessionUpdate: "task_completed",
            will_wake: false,
            task_snapshot: {
              task_id: "grok-bg-9",
              completed: true,
              exit_code: 0,
              explicitly_killed: false,
              output: "Audit finished",
            },
          },
        },
      });
      await flush();

      expect(session.readyForScheduledSend(termId)).toBe(true);
      expect(completions).toEqual([termId]);
    } finally {
      unsubscribe();
      session.stop(termId);
    }
  });

  test("registers a new session synchronously and reuses cached models while starting", async () => {
    const firstTerm = "instant-start-first";
    const secondTerm = "instant-start-second";
    try {
      const firstStart = session.start(firstTerm, grokLaunch, "H:/project");
      // Available on the exact synchronous call before any await resolves.
      expect(session.get(firstTerm)?.status).toBe("starting");
      await firstStart;
      await flush();
      const init = sent.map(rpc).findLast((message) => message.method === "initialize");
      feed({ jsonrpc: "2.0", id: init?.id, result: { protocolVersion: 1 } });
      await flush();
      const created = sent.map(rpc).findLast((message) => message.method === "session/new");
      feed({
        jsonrpc: "2.0",
        id: created?.id,
        result: {
          sessionId: "s-cache",
          models: {
            currentModelId: "grok-4.6",
            availableModels: [{ modelId: "grok-4.6", name: "Grok 4.6" }],
          },
        },
      });
      await flush();
      expect(session.get(firstTerm)?.models).toEqual([
        expect.objectContaining({ id: "grok-4.6", label: "Grok 4.6" }),
      ]);

      const secondStart = session.start(secondTerm, grokLaunch, "H:/project");
      expect(session.get(secondTerm)?.status).toBe("starting");
      expect(session.get(secondTerm)?.models).toEqual([
        expect.objectContaining({ id: "grok-4.6", label: "Grok 4.6" }),
      ]);
      await secondStart;
    } finally {
      session.stop(firstTerm);
      session.stop(secondTerm);
    }
  });

  let scannedAt = 100_000;
  test("a timed-out Git Bash pair stops holding Claude's reply after a quiet minute", async () => {
    const term = "claude-stalled-shell";
    try {
      await session.start(term, parseAgentLaunch("claude")!, "H:/project");
      feed({ type: "system", subtype: "init", session_id: term });
      session.submit(term, "Find the package");
      await flush();
      const command = 'ls ~/cache; find / -maxdepth 6 -name "playwright-core" | head -5';
      feed({ type: "assistant", message: { content: [{
        type: "tool_use", id: "find", name: "Bash", input: { command },
      }] } });
      feed({ type: "system", subtype: "task_started", task_type: "local_bash", task_id: "search", tool_use_id: "find" });
      feed({ type: "user", tool_use_result: { backgroundTaskId: "search", timedOutAfterMs: 120_000 },
        message: { content: [{ type: "tool_result", tool_use_id: "find", content: "Partial output" }] } });
      feed({ type: "result", is_error: false });
      await flush();

      const root = {
        pid: 11, parent: 10, depth: 0, owner_kind: "agent" as const, owner_id: term,
        owner_started_at: Date.now() - 185_000, started_at: Date.now() - 120_000, name: "bash.exe",
        command: "bash.exe -c \"source snapshot && { eval 'ls ~/cache; find / -maxdepth 6 -name \\\"playw",
        activity: 156253,
      };
      const child = { ...root, pid: 12, depth: 1, parent: 11, activity: 468780 };
      const worker = { ...child, name: "find.exe", pid: 13, parent: 12, depth: 2 };
      const scan = (processes = [root, child]) =>
        session.observeProcesses({ scanned_at: scannedAt += 10_000, processes, ports: [] });
      const waiting = () => waitingForBackgroundWork(session.get(term));
      for (let i = 0; i < 8; i++) scan([root, child, worker]);
      expect(waiting()).toBeTrue();
      for (let i = 0; i < 6; i++) scan();
      expect(waiting()).toBeTrue();
      expect(scan()?.has(root.pid)).toBeTrue();
      expect(waiting()).toBeFalse();
      expect(agentHasCloseBlockingWork(session.get(term)!)).toBeTrue();
      expect(session.canHibernate(term)).toBeFalse();
      scan([root, child, { ...worker, depth: 0, parent: 10 }]);
      expect(waiting()).toBeTrue();
      scan();
      expect(waiting()).toBeFalse();
      child.activity++;
      scan();
      expect(waiting()).toBeTrue();
      scan([]);
      expect(waiting()).toBeTrue();
      scan([]);
      expect(waiting()).toBeFalse();
      expect(session.canHibernate(term)).toBeTrue();
      feed({ type: "system", subtype: "task_notification", task_id: "search", status: "completed" });
      expect(session.get(term)?.runtimeTasks?.[0].status).toBe("done");
    } finally {
      session.stop(term);
      await flush();
    }
  });

  test("Claude can rest after the last job exits even when its search server stays alive", async () => {
    const term = "claude-search-server";
    try {
      await session.start(term, parseAgentLaunch("claude")!, "H:/project");
      feed({ type: "system", subtype: "init", session_id: term });
      session.submit(term, "Render");
      await flush();
      feed({ type: "result", is_error: false });
      await flush();

      const job = {
        pid: 11, parent: 10, depth: 0, owner_kind: "agent" as const, owner_id: term,
        owner_started_at: 500, started_at: 50_000, name: "python.exe", command: "python render.py",
      };
      const helpers = [
        { ...job, pid: 12, name: "mcp-for-blender.exe", command: null },
        { ...job, pid: 13, name: "uvx.exe", command: "uvx windows-mcp serve" },
        { ...job, pid: 14, started_at: 31_500, name: "claude.exe", command: "rg --ant-search-server" },
      ];
      session.observeProcesses({ scanned_at: ++scannedAt, processes: [...helpers, job], ports: [] });
      expect(waitingForBackgroundWork(session.get(term))).toBeTrue();
      expect(session.canHibernate(term)).toBeFalse();
      session.observeProcesses({ scanned_at: ++scannedAt, processes: helpers, ports: [] });
      expect(waitingForBackgroundWork(session.get(term))).toBeFalse();
      expect(session.canHibernate(term)).toBeTrue();
    } finally {
      session.stop(term);
      await flush();
    }
  });

  test.each(AGENT_PROGRAMS)("%s protects a portless job if the provider sends no task events", async program => {
    const launch = parseAgentLaunch(program)!;
    const term = "native-job-" + program;
    try {
      await session.start(term, launch, "H:/project", undefined, { exactSettings: true });
      if (launch.agent === "codex") await codexHandshake();
      else if (launch.agent === "claude") feed({ type: "system", subtype: "init", session_id: term });
      else await handshake({ loadSession: true });
      await flush();
      expect(session.canHibernate(term)).toBe(true);
      const process = {
        pid: 11, parent: 10, depth: 0, owner_kind: "agent" as const, owner_id: term,
        owner_started_at: 500, started_at: 50_000, name: "python.exe", command: "python render.py",
      };
      const helper = { ...process, pid: 20, command: "python mcp-server.py" };
      session.observeProcesses({ scanned_at: ++scannedAt, processes: [process, helper], ports: [] });
      session.observeProcesses({ scanned_at: scannedAt - 1, processes: [], ports: [] });
      expect(waitingForBackgroundWork(session.get(term))).toBeTrue();
      expect(session.canHibernate(term)).toBeFalse();
      expect(session.hibernate(term)).toBeFalse();
      expect(nativeStops).toBe(0);
      session.observeProcesses({ scanned_at: ++scannedAt, processes: [helper, { ...process, depth: 1, parent: 20 }], ports: [] });
      expect(waitingForBackgroundWork(session.get(term))).toBeFalse();
      expect(session.canHibernate(term)).toBeTrue();
    } finally {
      session.stop(term);
      await flush();
    }
  });

  test.each(["cursor-agent", "cursor", "opencode", "opencode-ai", "grok", "grok-build", "agy", "antigravity", "antigravity-cli"])(
    "ACP %s follows a background job through a provider-initiated turn", async program => {
      const launch = parseAgentLaunch(program)!;
      const term = "acp-job-" + launch.agent;
      const completions: string[] = [];
      const off = session.subscribeTurnEnd(id => completions.push(id));
      const update = (event: object) => feed({ method: "session/update", params: { sessionId: "s1", update: event } });
      try {
        await session.start(term, launch, "H:/project", undefined, { exactSettings: true });
        await handshake({ loadSession: true });
        session.submit(term, "Render");
        await flush();
        const prompt = sent.map(rpc).findLast(msg => msg.method === "session/prompt")!;
        update({ sessionUpdate: "task_backgrounded", task_id: "render" });
        feed({ id: prompt.id, result: { stopReason: "end_turn" } });
        await flush();
        expect(completions).toEqual([term]);
        expect(waitingForBackgroundWork(session.get(term))).toBeTrue();
        expect(session.hibernate(term)).toBeFalse();
        update({ sessionUpdate: "task_completed", task_id: "render", will_wake: true });
        expect(session.get(term)?.status).toBe("working");
        expect(waitingForBackgroundWork(session.get(term))).toBeFalse();
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Verified." } });
        update({ sessionUpdate: "turn_completed" });
        expect(completions).toEqual([term, term]);
        expect(session.canHibernate(term)).toBeTrue();
        update({ sessionUpdate: "background_tasks", tasks: [{ task_id: "another", status: "running" }] });
        expect(session.canHibernate(term)).toBeFalse();
        update({ sessionUpdate: "background_tasks", tasks: [] });
        expect(session.canHibernate(term)).toBeTrue();
        expect(completions).toHaveLength(2);
      } finally {
        off();
        session.stop(term);
      }
    },
  );

  test.each(["codex", "omx"])("%s announces the automatic turn after a daemon job exactly once", async program => {
    const term = "wait-" + program;
    const threadId = "01900000-0000-7000-8000-000000000009";
    const completions: string[] = [];
    const off = session.subscribeTurnEnd(id => completions.push(id));
    const terminals = async (data: object[]) => {
      const reading = session.refreshTasks(term);
      await flush();
      const list = sent.map(rpc).findLast(msg => msg.method === "thread/backgroundTerminals/list")!;
      feed({ id: list.id, result: { data } });
      expect(await reading).toBeTrue();
    };
    const complete = async (id: string) => {
      feed({ method: "turn/completed", params: { threadId, turn: { id, status: "completed" } } });
      feed({ method: "thread/status/changed", params: { threadId, status: { type: "idle" } } });
      await new Promise(resolve => setTimeout(resolve, 850));
    };
    try {
      await session.start(term, parseAgentLaunch(program)!, "H:/project", undefined, { exactSettings: true });
      await codexHandshake(threadId);
      session.submit(term, "Render");
      await flush();
      const start = sent.map(rpc).find(msg => msg.method === "turn/start");
      feed({ id: start?.id, result: { turn: { id: "initial" } } });
      await terminals([{ processId: "render" }]);
      await complete("initial");
      expect(completions).toEqual([term]);
      expect(waitingForBackgroundWork(session.get(term))).toBeTrue();
      expect(session.hibernate(term)).toBeFalse();

      await terminals([]);
      feed({ method: "turn/started", params: { threadId, turn: { id: "callback", status: "inProgress" } } });
      expect(session.get(term)?.status).toBe("working");
      expect(waitingForBackgroundWork(session.get(term))).toBeFalse();
      expect(session.hibernate(term)).toBeFalse();
      await complete("callback");
      expect(completions).toEqual([term, term]);
      expect(session.canHibernate(term)).toBeTrue();
      expect(sent.map(rpc).filter(msg => msg.method === "turn/start")).toHaveLength(1);
    } finally {
      off();
      session.stop(term);
    }
  });

  test("Codex checks the daemon again before hibernation and defers on a failed probe", async () => {
    const term = "codex-preflight";
    await session.start(term, codexLaunch, "H:/project");
    await codexHandshake();
    for (const [response, safe] of [
      [{ result: { data: [{ processId: "build" }] } }, false],
      [{ error: { code: -32000, message: "Try again" } }, false],
      [{ result: { data: [] } }, true],
      [{ error: { code: -32601, message: "Unsupported" } }, true],
    ] as const) {
      const ready = session.confirmIdle(term);
      await flush();
      const request = sent.map(rpc).findLast(msg => msg.method === "thread/backgroundTerminals/list")!;
      feed({ id: request.id, ...response });
      expect(await ready).toBe(safe);
    }
  });

  test.each(["claude", "claude-code", "claudex", "omc"])("%s stays live across a background shell wait and announces the automatic reply", async program => {
    const term = "wait-" + program;
    const completions: string[] = [];
    const off = session.subscribeTurnEnd(id => completions.push(id));
    try {
      await session.start(term, { ...grokLaunch, agent: "claude", program }, "H:/project");
      await flush();
      feed({ type: "system", subtype: "init", session_id: term });
      session.submit(term, "Build the video");
      feed({ type: "assistant", message: { content: [
        { type: "tool_use", id: "shell", name: "Bash", input: { command: "render", run_in_background: true } },
      ] } });
      feed({ type: "user", tool_use_result: { backgroundTaskId: "job" },
        message: { content: [{ type: "tool_result", tool_use_id: "shell", content: "Started" }] } });
      feed({ type: "assistant", message: { id: "wait", stop_reason: "end_turn", content: [{ type: "text", text: "Waiting." }] } });
      feed({ type: "result", subtype: "success" });
      await flush();
      expect(session.get(term)?.status).toBe("idle");
      expect(completions).toEqual([term]);
      expect(session.canHibernate(term)).toBe(false);
      expect(session.hibernate(term)).toBe(false);
      session.flushRecovery();
      expect(workspaceRecovery.get(term)?.agent?.activeWork).toBe(true);

      feed({ type: "system", subtype: "task_notification", task_id: "job", status: "completed" });
      feed({ type: "stream_event", event: { type: "message_start" } });
      expect(session.get(term)?.status).toBe("working");
      expect(session.hibernate(term)).toBe(false);
      // Automatic replies may have no second top-level result.
      feed({ type: "assistant", message: { id: "answer", stop_reason: "end_turn", content: [{ type: "text", text: "Done." }] } });
      expect(session.get(term)?.status).toBe("idle");
      expect(session.canHibernate(term)).toBe(true);
      feed({ type: "result", subtype: "success" });
      expect(completions).toEqual([term, term]);
    } finally {
      off();
      session.stop(term);
      workspaceRecovery.remove(term);
    }
  });

  test("hibernates an idle Claude session without losing transcript, draft, or resume id, and wakes with --resume", async () => {
    const termId = "hibernate-claude";
    const claudeLaunch: AgentLaunch = { ...grokLaunch, agent: "claude", program: "claude" };
    try {
      await session.start(termId, claudeLaunch, "H:/project");
      await flush();
      feed({ type: "system", subtype: "init", session_id: "claude-sess-42", model: "claude-sonnet-4-6" });
      session.submit(termId, "Fix the leak");
      feed({
        type: "assistant",
        message: { id: "a1", content: [{ type: "text", text: "Done." }] },
      });
      feed({ type: "result", subtype: "success", session_id: "claude-sess-42" });
      await flush();

      session.setDraft(termId, "Follow-up draft");
      session.setDraftImages(termId, [image]);
      expect(session.canHibernate(termId)).toBe(true);

      const stopsBefore = nativeStops;
      expect(session.hibernate(termId)).toBe(true);
      await flush();

      expect(session.isActive(termId)).toBe(false);
      expect(session.get(termId)).toBeNull();
      expect(session.isHibernated(termId)).toBe(true);
      expect(nativeStops).toBeGreaterThan(stopsBefore);
      expect(session.getDraft(termId)).toBe("Follow-up draft");
      expect(session.getDraftImages(termId)).toEqual([image]);

      const saved = workspaceRecovery.get(termId)?.agent;
      expect(saved?.runtime).toBeUndefined();
      expect(saved?.sessionId).toBe("claude-sess-42");
      expect(saved?.launch.resumeId).toBe("claude-sess-42");
      expect(saved?.items.some((item) => item.kind === "user" && item.text === "Fix the leak")).toBe(true);
      const sleeping = session.hibernatedState(termId);
      expect(sleeping?.sessionId).toBe("claude-sess-42");
      expect(session.hibernatedState(termId)).toBe(sleeping);
      workspaceRecovery.update(termId, { agent: { ...saved!, draft: "Updated" } });
      expect(session.hibernatedState(termId)).not.toBe(sleeping);
      workspaceRecovery.update(termId, { agent: saved });

      // Reopening with the saved snapshot shows history immediately and spawns with --resume.
      await session.start(
        termId,
        { ...saved!.launch, prompt: null, resume: false, resumeId: saved!.sessionId },
        saved!.cwd,
        saved!,
      );
      expect(session.isActive(termId)).toBe(true);
      expect(session.isHibernated(termId)).toBe(false);
      expect(spawn?.args).toContain("--resume");
      expect(spawn?.args).toContain("claude-sess-42");
      expect(session.get(termId)?.items.some((item) => item.kind === "user" && item.text === "Fix the leak")).toBe(true);
      expect(session.getDraft(termId)).toBe("Follow-up draft");
    } finally {
      session.stop(termId);
      workspaceRecovery.remove(termId);
    }
  });

  test("hibernating a blank session drops provisional session ids so waking starts fresh", async () => {
    const termId = "hibernate-blank-codex";
    try {
      await session.start(termId, codexLaunch, "H:/project");
      await codexHandshake("provisional-empty-thread");
      session.setDraft(termId, "Draft before first send");
      expect(session.canHibernate(termId)).toBe(true);

      expect(session.hibernate(termId)).toBe(true);
      await flush();

      const saved = workspaceRecovery.get(termId)?.agent;
      expect(saved?.sessionId).toBeNull();
      expect(saved?.launch.resumeId).toBeNull();
      expect(saved?.draft).toBe("Draft before first send");
      expect(nativeStopModes.at(-1)).toBe(false);
    } finally {
      session.stop(termId);
      workspaceRecovery.remove(termId);
    }
  });

  test("blank Codex schedules survive sleep but cannot follow a different chat in the same pane", async () => {
    const term = "sleeping-schedules";
    await session.start(term, codexLaunch, "H:/project");
    await codexHandshake("temporary");
    const destination = scheduleDestination(session.get(term));
    const completion = { targetTermId: "other", targetLabel: "Other", destination };
    const repeat = { agent: "codex", sessionId: "temporary", remaining: 2, minutes: 5 };
    const timed = { at: 100, text: "Follow up", repeat, destination };

    expect(session.hibernate(term)).toBeTrue();
    const saved = workspaceRecovery.get(term)!.agent!;
    for (const send of [completion, timed]) {
      expect(matchesScheduleDestination(send, session.hibernatedState(term))).toBeTrue();
      expect(matchesScheduleDestination(send, null)).toBeFalse();
    }
    await session.start(term, saved.launch, saved.cwd, saved);
    await codexHandshake("after-sleep");
    for (const send of [completion, timed]) {
      expect(matchesScheduleDestination(send, session.get(term))).toBeTrue();
    }

    await session.newChat(term);
    await codexHandshake("different");
    for (const send of [completion, timed]) {
      expect(matchesScheduleDestination(send, session.get(term))).toBeFalse();
    }
  });

  test("refuses to hibernate busy sessions or non-resumable ACP sessions with history", async () => {
    const busyTerm = "hibernate-busy-claude";
    const nonResumableAcp = "hibernate-nonresumable-acp";
    const resumableAcp = "hibernate-resumable-acp";
    try {
      await session.start(busyTerm, { ...grokLaunch, agent: "claude", program: "claude" }, "H:/project");
      await flush();
      feed({ type: "system", subtype: "init", session_id: "busy-1" });
      session.submit(busyTerm, "Still running");
      await flush();
      expect(session.get(busyTerm)?.status).toBe("working");
      expect(session.canHibernate(busyTerm)).toBe(false);
      expect(session.hibernate(busyTerm)).toBe(false);

      // ACP agent without loadSession: blank can hibernate, but once it has turns it stays awake.
      await session.start(nonResumableAcp, cursorLaunch, "H:/project");
      await handshake({ loadSession: false });
      expect(session.canHibernate(nonResumableAcp)).toBe(true);
      session.submit(nonResumableAcp, "Keep my unresumable context");
      await flush();
      const promptReq = sent.map(rpc).findLast((message) => message.method === "session/prompt");
      feed({ jsonrpc: "2.0", id: promptReq?.id, result: { stopReason: "end_turn" } });
      await flush();
      expect(session.get(nonResumableAcp)?.status).toBe("idle");
      expect(session.canHibernate(nonResumableAcp)).toBe(false);

      // ACP agent with loadSession: idle with history CAN hibernate cleanly.
      await session.start(resumableAcp, openCodeLaunch, "H:/project");
      await handshake({ loadSession: true });
      session.submit(resumableAcp, "Resumable turn");
      await flush();
      const resumableReq = sent.map(rpc).findLast((message) => message.method === "session/prompt");
      feed({ jsonrpc: "2.0", id: resumableReq?.id, result: { stopReason: "end_turn" } });
      await flush();
      expect(session.get(resumableAcp)?.status).toBe("idle");
      expect(session.canHibernate(resumableAcp)).toBe(true);
      expect(session.hibernate(resumableAcp)).toBe(true);
      expect(workspaceRecovery.get(resumableAcp)?.agent?.sessionId).toBe("s1");
    } finally {
      session.stop(busyTerm);
      session.stop(nonResumableAcp);
      session.stop(resumableAcp);
      workspaceRecovery.remove(busyTerm);
      workspaceRecovery.remove(nonResumableAcp);
      workspaceRecovery.remove(resumableAcp);
    }
  });

  test("unpacks batched sequenced frames in exact order", async () => {
    const term = "batched-frames";
    try {
      await session.start(term, { ...grokLaunch, agent: "claude", program: "claude" }, "H:/project");
      await flush();
      frameSink?.({
        kind: "batch",
        frames: [
          {
            kind: "sequenced",
            sequence: 1,
            frame: { kind: "stdout", line: JSON.stringify({ type: "system", subtype: "init", session_id: "batch-s1" }) },
          },
          {
            kind: "sequenced",
            sequence: 2,
            frame: { kind: "stdout", line: JSON.stringify({ type: "stream_event", event: { type: "message_start" } }) },
          },
          {
            kind: "sequenced",
            sequence: 3,
            frame: {
              kind: "stdout",
              line: JSON.stringify({
                type: "stream_event",
                event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
              }),
            },
          },
          {
            kind: "sequenced",
            sequence: 4,
            frame: {
              kind: "stdout",
              line: JSON.stringify({
                type: "stream_event",
                event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello " } },
              }),
            },
          },
          {
            kind: "sequenced",
            sequence: 5,
            frame: {
              kind: "stdout",
              line: JSON.stringify({
                type: "stream_event",
                event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "batch!" } },
              }),
            },
          },
          {
            kind: "sequenced",
            sequence: 6,
            frame: { kind: "stdout", line: JSON.stringify({ type: "stream_event", event: { type: "content_block_stop", index: 0 } }) },
          },
        ],
      });
      await flush();
      const assistant = session.get(term)?.items.find((item) => item.kind === "assistant");
      expect(session.get(term)?.sessionId).toBe("batch-s1");
      expect(assistant?.kind === "assistant" ? assistant.text : "").toBe("Hello batch!");
    } finally {
      session.stop(term);
      workspaceRecovery.remove(term);
    }
  });
});
