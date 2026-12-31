import { describe, expect, test } from "bun:test";

import {
  fitMobileWorkspaceSnapshot,
  MOBILE_WORKSPACE_SNAPSHOT_BUDGET_BYTES,
  mobileAgentActivity,
  mobileInboxMembership,
  mobileInboxReview,
  mobileTerminalStatus,
  mobileRecentMessages,
  mobileSlashCommands,
  truncateUtf8,
  truncateUtf8Tail,
  utf8ByteLength,
} from "./mobileWorkspace";
import type { MobileWorkspaceSnapshot } from "./ipc";

describe("mobile command catalog", () => {
  test("keeps Codex Persistent out of model details and effort choices on Android", () => {
    const session = {
      agent: "codex" as const,
      model: "astra", effort: "high",
      models: [{ id: "astra", label: "astra", efforts: ["low", "high", "persistent"] }],
      commands: [{ name: "/model", description: "Model" }, { name: "/effort", description: "Effort" }],
    };
    const commands = mobileSlashCommands(session);
    expect(commands[0].options?.[0].description).toBe("low, high");
    expect(commands[1].options?.map(row => row.value)).toEqual(["low", "high"]);
    expect(mobileSlashCommands({ ...session, nextEffort: "persistent" }).map(row => row.name)).toEqual(["/model"]);
    const off = mobileSlashCommands({ ...session, effort: "persistent", nextEffort: "high" });
    expect(off[1].options?.find(row => row.current)?.value).toBe("high");
  });

  test("recognizes resolved aliases and exposes new effort tokens on the staged model", () => {
    const commands = mobileSlashCommands({
      commands: [{ name: "/model", description: "Choose model" }],
      models: [
        { id: "old", label: "Old", efforts: ["low"] },
        { id: "next", label: "Next", resolvedModel: "provider-next-v3", efforts: ["turboSpeed", "Deep+"] },
      ],
      model: "old", effort: "low", nextModel: "provider-next-v3", nextEffort: "Deep+",
    });
    expect(commands[0].options?.filter(row => row.current)).toEqual([
      { value: "next", label: "Next", description: "provider-next-v3", current: true },
    ]);
    expect(commands[1].name).toBe("/effort");
    expect(commands[1].options?.map(item => [item.value, item.current])).toEqual([
      ["turboSpeed", false], ["Deep+", true],
    ]);
  });

  test("allows large provider catalogs and protects the chosen model if the relay budget shrinks", () => {
    const commands = mobileSlashCommands({
      commands: [{ name: "/model", description: "Choose model" }],
      models: Array.from({ length: 150 }, (_, i) => ({ id: "model-" + i, label: "Model " + i, efforts: [] })),
      model: "model-149", effort: null,
    });
    expect(commands[0].options).toHaveLength(150);
    const snapshot: MobileWorkspaceSnapshot = {
      projects: [{
        id: "project", name: "Project", path: "C:/project", branch: null,
        terminals: [{
          id: "terminal", title: "Terminal", shell: "PowerShell", agent: "Codex",
          model: "model-149", status: "idle", mode: "conversation", unreadOnDesktop: false,
          completionSeq: 0, commands, activity: [], conversation: [], permission: null,
        }],
      }],
    };
    const bounded = fitMobileWorkspaceSnapshot(snapshot, 2500);
    expect(utf8ByteLength(JSON.stringify(bounded))).toBeLessThanOrEqual(2500);
    expect(bounded.projects[0].terminals[0].commands[0].options?.find(row => row.current)?.value).toBe("model-149");
  });

  test("shares provider model and effort choices with the current selection", () => {
    const commands = mobileSlashCommands({
      commands: [
        { name: "/effort", description: "Reasoning effort" },
        { name: "/model", description: "Choose model" },
        { name: "/new", description: "New conversation" },
      ],
      models: [{ id: "provider/fast", label: "Fast", efforts: ["low", "high"] }],
      model: "fast", effort: "high",
    });
    expect(commands.map((c) => c.name)).toEqual(["/new", "/model", "/effort"]);
    expect(commands[1].options?.[0]).toMatchObject({ value: "provider/fast", label: "Fast", current: true });
    expect(commands[2].options?.map((o) => [o.value, o.current])).toEqual([["low", false], ["high", true]]);
    expect(commands[0].options).toBeUndefined();
    expect(mobileSlashCommands(null)).toEqual([]);
  });
});

describe("mobile workspace payload bounds", () => {
  test("counts UTF-8 bytes without splitting a multibyte character", () => {
    const value = "🦆".repeat(100);
    const truncated = truncateUtf8(value, 17);

    expect(utf8ByteLength(truncated)).toBeLessThanOrEqual(17);
    expect(truncated).not.toContain("�");
  });

  test("keeps the newest terminal output on a UTF-8 boundary", () => {
    const truncated = truncateUtf8Tail(`old output\n${"\ud83e\udd86".repeat(100)}\nlatest`, 31);

    expect(utf8ByteLength(truncated)).toBeLessThanOrEqual(31);
    expect(truncated).toEndWith("latest");
    expect(truncated).not.toContain("\ufffd");
    expect(truncateUtf8Tail("too long", 1)).toBe("");
  });

  test("preserves truncation output at every mixed Unicode byte boundary", () => {
    const value = "A\u00e9\u6f22\ud83e\udd86Z";
    const prefixes = ["", "A", "A", "A\u00e9", "A\u00e9", "A\u00e9", "A\u00e9\u6f22", "A\u00e9\u6f22", "A\u00e9\u6f22", "A\u00e9\u6f22\u2026", "A\u00e9\u6f22\ud83e\udd86", value];
    const tails = ["", "", "", "", "\u2026\n", "\u2026\nZ", "\u2026\nZ", "\u2026\nZ", "\u2026\nZ", "\u2026\n\ud83e\udd86Z", "\u2026\n\ud83e\udd86Z", value];
    for (let budget = 0; budget < prefixes.length; budget += 1) {
      expect(truncateUtf8(value, budget)).toBe(prefixes[budget]);
      expect(truncateUtf8Tail(value, budget)).toBe(tails[budget]);
    }
  });

  test("keeps the established handling of malformed UTF-16 text", () => {
    expect(truncateUtf8("A\ud800\ud800ZZ", 7)).toBe("A\u2026");
    expect(truncateUtf8Tail("old output \udc00\udc00\udc00\u6f22\ud83e\udd86\u00e9\n\u00e9", 25))
      .toBe("\u2026\n\udc00\udc00\u6f22\ud83e\udd86\u00e9\n\u00e9");
  });

  test("fits the serialized snapshot, including JSON escaping", () => {
    const snapshot: MobileWorkspaceSnapshot = {
      projects: [{
        id: "project",
        name: "Project",
        path: "C:/project",
        branch: null,
        terminals: [{
          id: "terminal",
          title: "Terminal",
          shell: "PowerShell",
          agent: "Codex",
          model: null,
          status: "idle",
          mode: "conversation",
          unreadOnDesktop: false,
          completionSeq: 0,
          commands: [],
          activity: [],
          conversation: [{
            id: "message",
            sentAt: 1,
            role: "assistant",
            text: "\\\"\u0000🦆".repeat(100_000),
          }],
          permission: null,
        }],
      }],
    };

    const bounded = fitMobileWorkspaceSnapshot(snapshot);
    expect(utf8ByteLength(JSON.stringify(bounded))).toBeLessThanOrEqual(
      MOBILE_WORKSPACE_SNAPSHOT_BUDGET_BYTES,
    );
  });

  test("fits many escaped messages in a single workspace pass, including the final array entry", () => {
    const projects: MobileWorkspaceSnapshot["projects"] = [{
      id: "p", name: "Project", path: "/p", branch: null,
      terminals: Array.from({ length: 94 }, (_, i) => ({
        id: String(i), title: "Thread", shell: "sh", agent: "Codex", model: null,
        status: "idle", mode: "conversation", unreadOnDesktop: false,
        completionSeq: 0, commands: [], activity: [], permission: null, conversation: [],
      })),
    }];
    const last = projects[0].terminals.at(-1)!;
    last.conversation.push({ id: "keep", sentAt: 2, role: "assistant", text: "Keep this" });
    const expected = JSON.stringify({ projects });
    for (const terminal of projects[0].terminals) {
      terminal.terminalOutput = "scrollback";
      terminal.conversation.unshift({
        id: "old", sentAt: 1, role: "user", text: "\\\"\u0000\ud83e\udd86".repeat(200),
      });
    }
    let passes = 0;
    const snapshot = { projects, toJSON() { passes++; return { projects }; } };
    fitMobileWorkspaceSnapshot(snapshot, utf8ByteLength(expected));
    expect(passes).toBe(1);
    expect(JSON.stringify({ projects })).toBe(expected);
  });

  test("trims old terminal scrollback before dropping its newest screen", () => {
    const snapshot: MobileWorkspaceSnapshot = {
      projects: [{
        id: "project",
        name: "Project",
        path: "C:/project",
        branch: null,
        terminals: [{
          id: "terminal",
          title: "Terminal",
          shell: "PowerShell",
          agent: "Codex",
          model: null,
          status: "idle",
          mode: "terminal",
          unreadOnDesktop: false,
          completionSeq: 0,
          commands: [],
          activity: [],
          terminalOutput: `${"old output\n".repeat(30_000)}LATEST SCREEN`,
          conversation: [],
          permission: null,
        }],
      }],
    };

    const bounded = fitMobileWorkspaceSnapshot(snapshot);
    expect(utf8ByteLength(JSON.stringify(bounded))).toBeLessThanOrEqual(
      MOBILE_WORKSPACE_SNAPSHOT_BUDGET_BYTES,
    );
    expect(bounded.projects[0].terminals[0].terminalOutput).toEndWith("LATEST SCREEN");
  });

  test("fits verbose permission questions while preserving answer choices", () => {
    const permission = (terminal: string) => ({
      id: `permission-${terminal}`,
      kind: "question" as const,
      title: "Choose an option",
      detail: null,
      command: null,
      options: [],
      questions: Array.from({ length: 3 }, (_, questionIndex) => ({
        id: `question-${terminal}-${questionIndex}`,
        header: `Question ${questionIndex + 1}`,
        question: "Explain the preferred approach ".repeat(40),
        multiSelect: false,
        options: Array.from({ length: 12 }, (_, optionIndex) => ({
          id: `option-${terminal}-${questionIndex}-${optionIndex}`,
          label: `Option ${optionIndex + 1}`,
          description: "Detailed option description ".repeat(40),
          preview: "Large preview payload ".repeat(200),
        })),
      })),
    });
    const snapshot: MobileWorkspaceSnapshot = {
      projects: [{
        id: "project",
        name: "Project",
        path: "C:/project",
        branch: null,
        terminals: ["one", "two"].map((id) => ({
          id,
          title: "Codex",
          shell: "PowerShell",
          agent: "Codex",
          model: null,
          status: "waiting" as const,
          mode: "conversation" as const,
          unreadOnDesktop: false,
          completionSeq: 0,
          commands: [],
          activity: [],
          conversation: [],
          permission: permission(id),
        })),
      }],
    };

    expect(utf8ByteLength(JSON.stringify(snapshot))).toBeGreaterThan(
      MOBILE_WORKSPACE_SNAPSHOT_BUDGET_BYTES,
    );
    const bounded = fitMobileWorkspaceSnapshot(snapshot);
    expect(utf8ByteLength(JSON.stringify(bounded))).toBeLessThanOrEqual(
      MOBILE_WORKSPACE_SNAPSHOT_BUDGET_BYTES,
    );
    for (const terminal of bounded.projects[0].terminals) {
      expect(terminal.permission?.questions).toHaveLength(3);
      expect(
        terminal.permission?.questions.every((question) => question.options.length === 12),
      ).toBe(true);
      expect(terminal.permission?.questions[0].options[0].label).toBe("Option 1");
    }
  });

  test("trims unfocused activity and commands before dropping focused conversation history", () => {
    const snapshot: MobileWorkspaceSnapshot = {
      projects: [{
        id: "project",
        name: "Project",
        path: "C:/project",
        branch: null,
        terminals: [
          {
            id: "bg",
            title: "Background",
            shell: "PowerShell",
            agent: "Codex",
            model: "gpt",
            status: "idle",
            mode: "conversation",
            unreadOnDesktop: false,
            completionSeq: 0,
            commands: Array.from({ length: 40 }, (_, i) => ({
              name: `/cmd-${i}`,
              description: "Long command description ".repeat(20),
            })),
            activity: Array.from({ length: 40 }, (_, i) => ({
              id: `act-${i}`,
              at: i,
              kind: "tool" as const,
              title: "Verbose background tool",
              detail: "x".repeat(5_500),
              command: null,
              changes: [],
              status: "done" as const,
            })),
            conversation: [],
            permission: null,
          },
          {
            id: "focused",
            title: "Focused",
            shell: "PowerShell",
            agent: "Codex",
            model: "gpt",
            status: "idle",
            mode: "conversation",
            unreadOnDesktop: false,
            completionSeq: 0,
            commands: [],
            activity: [],
            conversation: [],
            permission: null,
            experience: {
              termId: "focused",
              agent: "codex",
              program: "codex",
              label: "Codex",
              mark: "CX",
              accent: "#10a37f",
              status: "idle",
              workStartedAt: null,
              lastWorkedForMs: null,
              cwd: "C:/project",
              model: "gpt",
              effort: null,
              sessionId: "s1",
              goal: null,
              usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, contextUsed: 0, contextWindow: 0 },
              started: true,
              error: null,
              focused: true,
              conversationEpoch: "f0",
              items: Array.from({ length: 10 }, (_, i) => ({
                kind: "assistant" as const,
                id: `f${i}`,
                at: i,
                text: "Focused turn ".repeat(120),
                streaming: false,
              })),
            },
          },
        ],
      }],
    };

    const bounded = fitMobileWorkspaceSnapshot(snapshot);
    expect(utf8ByteLength(JSON.stringify(bounded))).toBeLessThanOrEqual(MOBILE_WORKSPACE_SNAPSHOT_BUDGET_BYTES);
    expect(bounded.projects[0].terminals[0].activity).toHaveLength(0);
    expect(bounded.projects[0].terminals[1].experience?.items).toHaveLength(10);

    // Crossing 9 -> 10 costs one byte, so removing only one row cannot fit.
    const focused = bounded.projects[0].terminals[1];
    bounded.projects[0].terminals = [focused];
    const experience = focused.experience!;
    experience.startIndex = 9;
    const oneRow = utf8ByteLength(JSON.stringify(experience.items[0])) + 1;
    const budget = utf8ByteLength(JSON.stringify(bounded)) - oneRow;
    fitMobileWorkspaceSnapshot(bounded, budget);
    expect(experience.startIndex).toBe(11);
    expect(utf8ByteLength(JSON.stringify(bounded))).toBeLessThanOrEqual(budget);
  });
});

describe("mobile terminal activity", () => {
  test("stops reading as soon as the preview is complete", () => {
    const items = [
      { id: "old", at: 1, kind: "user", text: "ignored" },
      { id: "a", at: 2, kind: "user", text: "first" },
      { id: "t", at: 3, kind: "thinking", text: "step", streaming: false },
      { id: "b", at: 4, kind: "assistant", text: "last", streaming: true },
    ] as const;
    Object.defineProperty(items, 0, { get() { throw new Error("read old history"); } });
    expect(mobileRecentMessages(items, 2).map(item => item.id)).toEqual(["a", "b"]);
    expect(mobileRecentMessages(items, 0)).toEqual([]);
    expect(mobileAgentActivity(items, 0)).toEqual([]);
  });

  test("keeps the newest reasoning, plan, and tool progress for the phone", () => {
    const activity = mobileAgentActivity([
      { id: "think", at: 1, kind: "thinking", text: "Inspecting the sync path", streaming: true },
      {
        id: "plan",
        at: 2,
        kind: "plan",
        steps: [
          { text: "Inspect state", status: "done" },
          { text: "Publish progress", status: "running" },
        ],
      },
      {
        id: "tool",
        at: 3,
        kind: "tool",
        callId: "call",
        name: "shell_command",
        tool: "execute",
        title: "Run mobile tests",
        status: "running",
        command: "gradle test",
        output: "Compiling",
        changes: [{
          path: "android/app.kt",
          before: "old",
          after: "new",
          diff: null,
          insertions: 1,
          deletions: 1,
        }],
      },
    ]);

    expect(activity.map((item) => [item.kind, item.title, item.status])).toEqual([
      ["thinking", "Reasoning", "running"],
      ["plan", "Publish progress", "running"],
      ["tool", "Run mobile tests", "running"],
    ]);
    expect(activity[1]).toMatchObject({
      planType: "tasks",
      steps: [
        { text: "Inspect state", status: "done" },
        { text: "Publish progress", status: "running" },
      ],
    });
    expect(activity.at(-1)?.detail).toBe("Compiling");
    expect(activity.at(-1)?.command).toBe("gradle test");
    expect(activity.at(-1)?.changes).toEqual([{
      path: "android/app.kt",
      insertions: 1,
      deletions: 1,
      diff: "@@\n-old\n+new",
    }]);
  });

  test("does not call a bare raw agent launch working", () => {
    expect(mobileTerminalStatus({
      exited: false,
      agent: "codex",
      busy: true,
      pendingAgentTurn: false,
      structuredStatus: null,
    })).toBe("idle");
  });

  test("keeps structured startup distinct from thinking", () => {
    expect(mobileTerminalStatus({
      exited: false,
      agent: null,
      busy: false,
      pendingAgentTurn: false,
      structuredStatus: "starting",
    })).toBe("starting");
  });

  test("reports only a credited raw-agent prompt as working", () => {
    expect(mobileTerminalStatus({
      exited: false,
      agent: "codex",
      busy: true,
      pendingAgentTurn: true,
      structuredStatus: null,
    })).toBe("working");
  });

  test("keeps the active plan tracker when newer tool rows reach the activity limit", () => {
    const tools = Array.from({ length: 24 }, (_, index) => ({
      id: `tool-${index}`,
      at: index + 2,
      kind: "tool" as const,
      callId: `call-${index}`,
      name: "read",
      tool: "read" as const,
      title: `Read file ${index}`,
      status: "done" as const,
      command: null,
      output: "",
      changes: [],
    }));
    const activity = mobileAgentActivity([
      {
        id: "plan",
        at: 1,
        kind: "plan",
        steps: [{ text: "Keep tracking", status: "running" }],
      },
      ...tools,
    ], 20);

    expect(activity).toHaveLength(20);
    expect(activity.some((item) => item.id === "plan" && item.kind === "plan")).toBe(true);
  });
});

describe("mobile inbox membership", () => {
  const idle = { status: "idle" as const, backgroundWait: false, unread: false, reviewed: false, backgroundWaitInInbox: false };
  test("matches the desktop sidebar for ordinary threads", () => {
    expect(mobileInboxMembership(idle)).toBeFalse();
    expect(mobileInboxMembership({ ...idle, unread: true })).toBeTrue();
    expect(mobileInboxMembership({ ...idle, reviewed: true })).toBeTrue();
    expect(mobileInboxMembership({ ...idle, status: "working", unread: true })).toBeFalse();
    expect(mobileInboxMembership({ ...idle, status: "waiting" })).toBeTrue();
    expect(mobileInboxMembership({ ...idle, status: "error" })).toBeTrue();
  });
  test("keeps background work in Running unless Settings sends it to the Inbox", () => {
    const waiting = { ...idle, backgroundWait: true, unread: true };
    expect(mobileInboxMembership(waiting)).toBeFalse();
    expect(mobileInboxMembership({ ...waiting, backgroundWaitInInbox: true })).toBeTrue();
    expect(mobileInboxMembership({ ...idle, interrupted: true })).toBeTrue();
    expect(mobileInboxMembership({ ...idle, interrupted: true, status: "starting" })).toBeTrue();
    expect(mobileInboxMembership({ ...idle, interrupted: true, status: "working" })).toBeFalse();
    expect(mobileInboxMembership({ ...waiting, unread: false, backgroundWaitInInbox: true })).toBeTrue();
  });

  test("utf8ByteLength matches TextEncoder across ASCII, CJK, emoji, and unpaired surrogates", () => {
    const encoder = new TextEncoder();
    const samples = [
      "",
      "hello world",
      "caf\u00e9",
      "\u4e2d\u6587\u6d4b\u8bd5",
      "rocket \ud83d\ude80 family \ud83d\udc68\u200d\ud83d\udc69\u200d\ud83d\udc67",
      "dangling high \ud83d end",
      "dangling low \ude80 end",
      "\ud83d",
      "\ude80",
    ];
    for (const sample of samples) {
      expect(utf8ByteLength(sample)).toBe(encoder.encode(sample).byteLength);
    }
  });
});

describe("mobile Inbox countdown", () => {
  const read = { inbox: true, status: "idle" as const, backgroundWait: false, unread: false, reviewUntil: 5_000, spanMs: 60_000 };

  test("sends the desktop deadline for a read Inbox thread", () => {
    expect(mobileInboxReview(read)).toEqual({ until: 5_000, spanMs: 60_000 });
  });

  test("keeps the pie full while the desktop still has the thread open", () => {
    expect(mobileInboxReview({ ...read, reviewUntil: Infinity })).toEqual({ until: null, spanMs: 60_000 });
  });

  test("has no countdown for unread, busy, background-wait or non-Inbox threads", () => {
    expect(mobileInboxReview({ ...read, unread: true })).toBeUndefined();
    expect(mobileInboxReview({ ...read, status: "waiting" })).toBeUndefined();
    expect(mobileInboxReview({ ...read, backgroundWait: true })).toBeUndefined();
    expect(mobileInboxReview({ ...read, inbox: false })).toBeUndefined();
    expect(mobileInboxReview({ ...read, reviewUntil: undefined })).toBeUndefined();
  });
});
