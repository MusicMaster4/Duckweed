import { describe, expect, test } from "bun:test";
import { mobileAgentExperience, mobileExperienceOlderItems, mobileSideConversation } from "./mobileExperience";
import { fitMobileWorkspaceSnapshot, MOBILE_WORKSPACE_SNAPSHOT_BUDGET_BYTES, utf8ByteLength } from "./mobileWorkspace";
import { mobileDeliveryNotice, RECEIVED_GRACE_MS, settledMobileSends } from "./mobileConversation";
import { emptyUsage, type AgentSessionState } from "./agents/types";
import type { MobileWorkspaceSnapshot } from "./ipc";

const session: AgentSessionState = { termId: "term", agent: "codex", program: "codex", label: "Codex", mark: "CX", accent: "#aaa",
  status: "working", workStartedAt: 100, lastWorkedForMs: null, cwd: "C:/project", model: "real-model", effort: "high", sessionId: "thread",
  goal: null, items: [], models: [], commands: [], permission: null, pending: [], usage: emptyUsage(), error: null, started: true };
describe("mobile desktop experience", () => {
  test("sends supported modes with the same staged effort and busy state as desktop", () => {
    const model = { id: "real-model", label: "A", efforts: ["high", "persistent"], supportsFastMode: true };
    const result = mobileAgentExperience({ ...session, models: [model], nextEffort: "persistent" });
    expect(result.modes).toEqual({ fast: false, fastDisabled: true });
    expect(result.nextEffort).toBe("persistent");
    expect(mobileAgentExperience({ ...session, models: [{ ...model, supportsFastMode: false }],
      effort: "persistent" }).modes).toBeUndefined();
    expect(mobileAgentExperience(session).modes).toBeUndefined();
  });
  test("keeps normalized provider structure, streaming IDs, and current reasoning defaults", () => {
    const result = mobileAgentExperience({ ...session, nextEffort: "low", items: [
      { kind: "user", id: "user", at: 1, text: "Hello" },
      { kind: "thinking", id: "thought", at: 2, text: "Checking", streaming: true },
      { kind: "assistant", id: "answer", at: 3, text: "Progress", streaming: true },
    ] }, true);
    expect(result.items.map(item => item.id)).toEqual(["user", "thought", "answer"]);
    expect(result.agent).toBe("codex");
    expect(result.nextEffort).toBe("low");
    expect(result.conversationEpoch).toBe("user");
  });
  test("sends image identities without their data so the phone can match its own copy", () => {
    const image = { id: "phone-image", name: "shot.png", mimeType: "image/png" as const,
      dataUrl: `data:image/png;base64,${"A".repeat(50_000)}`, thumbnailDataUrl: "data:image/png;base64,AA", size: 37_000 };
    const items = [{ kind: "user" as const, id: "user", at: 1, text: "", images: [image] }];
    const [user] = mobileAgentExperience({ ...session, items }, true).items;
    expect(user.kind === "user" && user.images).toEqual([{ id: "phone-image", name: "shot.png", mimeType: "image/png", dataUrl: "", size: 37_000 }]);
    expect(items[0].images[0].dataUrl.length).toBeGreaterThan(50_000);
    const full = [{ ...items[0], images: Array.from({ length: 10 }, (_, index) => ({ ...image, id: `image-${index}` })) }];
    const [sent] = mobileAgentExperience({ ...session, items: full }, true).items;
    expect(sent.kind === "user" && sent.images?.length).toBe(10);
  });
  test("reports queued prompts for the open thread only", () => {
    const pending = [{ id: "q1", text: "Next step", images: [] }, { id: "q2", text: "x".repeat(5_000), images: [] }];
    const queued = mobileAgentExperience({ ...session, pending }, true).queued;
    expect(queued?.[0]).toBe("Next step");
    expect(utf8ByteLength(queued![1])).toBeLessThanOrEqual(240);
    expect(mobileAgentExperience({ ...session }, true).queued).toEqual([]);
    expect(mobileAgentExperience({ ...session, pending }).queued).toBeUndefined();
  });
  test("keeps long prompts queued past the grace period until the desktop echoes them", () => {
    for (const text of ["a".repeat(241), "a".repeat(236) + "\ud83e\udd86".repeat(100), "word ".repeat(5_000)]) {
      const pending = [{ id: "q", text, images: [] }];
      const { queued } = mobileAgentExperience({ ...session, pending }, true);
      expect(queued![0]).toEndWith("\u2026");
      expect(utf8ByteLength(queued![0])).toBeLessThanOrEqual(240);
      const message = { id: "local", at: 1, state: "received", text };
      const desktop = { now: RECEIVED_GRACE_MS + 2, online: true, working: true, queued };
      expect(settledMobileSends([], [message], desktop)).toEqual([]);
      expect(mobileDeliveryNotice([message], desktop)?.text).toContain("Queued on desktop");
      const { items } = mobileAgentExperience({ ...session, items: [{ kind: "user", id: "echo", at: 2, text }] }, true);
      expect(settledMobileSends(items, [message], desktop)).toEqual(["local"]);
    }
  });
  test("leaves a complete 240-byte queue entry intact and distinct from longer prompts", () => {
    const text = "a".repeat(240);
    const pending = [{ id: "q", text, images: [] }];
    const { queued } = mobileAgentExperience({ ...session, pending }, true);
    expect(queued).toEqual([text]);
    const message = { id: "local", at: 1, state: "received", text: text + "b" };
    const desktop = { now: RECEIVED_GRACE_MS + 2, online: true, working: true, queued };
    expect(settledMobileSends([], [message], desktop)).toEqual(["local"]);
  });
  test("bounds long UTF-8 transcripts without mutating the desktop", () => {
    const items = Array.from({ length: 90 }, (_, index) => ({ kind: "assistant" as const, id: `a${index}`, at: index, text: "??".repeat(12_000), streaming: index === 89 }));
    const focused = mobileAgentExperience({ ...session, items }, true);
    const background = mobileAgentExperience({ ...session, items });
    expect(utf8ByteLength(JSON.stringify(focused))).toBeLessThan(125_000);
    expect(utf8ByteLength(JSON.stringify(background))).toBeLessThan(10_000);
    expect(focused.items.at(-1)?.id).toBe("a89");
    expect(background.items.at(-1)?.id).toBe("a89");
    expect(items[89].text).toBe("??".repeat(12_000));
    expect(focused.items.length).toBeGreaterThan(background.items.length);
  });
  test("keeps a large live tool readable even before the tab gets focus", () => {
    const result = mobileAgentExperience({ ...session, items: [{ kind: "tool", id: "live", at: 1, callId: "live", name: "edit", tool: "edit", title: "Apply changes", status: "running", command: null,
      output: "x".repeat(10_000), changes: Array.from({ length: 8 }, (_, i) => ({ path: `file-${i}`, before: "old".repeat(2_000), after: "new".repeat(2_000), diff: "diff".repeat(2_000), insertions: 3, deletions: 3 })) }] });
    expect(result.items[0]?.id).toBe("live");
    expect(utf8ByteLength(JSON.stringify(result))).toBeLessThan(10_000);
  });
  test("fits many rich agents inside the relay budget while preserving newest output", () => {
    const snapshot: MobileWorkspaceSnapshot = { projects: [{ id: "p", name: "Project", path: "", branch: null,
      terminals: Array.from({ length: 12 }, (_, i) => ({ id: `t${i}`, title: "Codex", shell: "", agent: "Codex", model: "real-model",
        status: "working", mode: "conversation", completionSeq: 0, unreadOnDesktop: false, commands: [], activity: [], conversation: [], permission: null,
        experience: mobileAgentExperience({ ...session, items: Array.from({ length: 20 }, (_, n) => ({ kind: "assistant", id: `${i}-${n}`, at: n, text: "long\n".repeat(1_000), streaming: n === 19 })) }, i === 0),
      })),
    }] };
    fitMobileWorkspaceSnapshot(snapshot);
    expect(utf8ByteLength(JSON.stringify(snapshot))).toBeLessThanOrEqual(MOBILE_WORKSPACE_SNAPSHOT_BUDGET_BYTES);
    for (const terminal of snapshot.projects[0].terminals) expect(terminal.experience?.items.at(-1)?.id).toEndWith("-19");
  });
  test("exports all earlier items for background history sync and keeps earlier turns past large tools", () => {
    const items = [
      { kind: "user" as const, id: "u0", at: 1, text: "Opening prompt" },
      { kind: "assistant" as const, id: "a0", at: 2, text: "First reply" },
      ...Array.from({ length: 40 }, (_, i) => ({
        kind: "tool" as const, id: `tool-${i}`, at: 10 + i, callId: `c-${i}`, name: "shell", tool: "execute" as const,
        title: `Run step ${i}`, status: "done" as const, command: "cmd", output: "o".repeat(5_000), changes: [],
      })),
      { kind: "assistant" as const, id: "latest", at: 99, text: "Done!" },
    ];
    const focused = mobileAgentExperience({ ...session, items }, true, 12_000);
    expect(focused.totalItems).toBe(items.length);
    expect(focused.startIndex).toBeGreaterThan(0);
    const older = mobileExperienceOlderItems({ ...session, items }, focused.startIndex!);
    expect(older.length).toBe(focused.startIndex);
    expect(older[0]?.id).toBe("u0");
    expect(older[1]?.id).toBe("a0");
    expect(older.length + focused.items.length).toBe(items.length);
  });
});

describe("mobile side conversation", () => {
  const side = {
    id: "side", command: "/btw" as const,
    turns: Array.from({ length: 12 }, (_, index) => ({
      id: `t${index}`, conversationId: "side", command: "/btw" as const, question: `Question ${index}`,
      answer: "a".repeat(9_000), status: "answered" as const,
      images: [{ id: "img", name: "shot.png", mimeType: "image/png" as const, dataUrl: "data:image/png;base64,AAAA", size: 3 }],
    })),
  };
  test("only the focused conversation carries the side chat", () => {
    expect(mobileAgentExperience({ ...session, sideConversation: side }, true).sideConversation?.id).toBe("side");
    expect(mobileAgentExperience({ ...session, sideConversation: side }, false).sideConversation).toBeUndefined();
    expect(mobileAgentExperience(session, true).sideConversation).toBeUndefined();
  });
  test("keeps the newest turns inside a fixed budget and leaves images on the desktop", () => {
    const result = mobileSideConversation(side)!;
    expect(result.command).toBe("/btw");
    expect(result.turns.at(-1)?.id).toBe("t11");
    expect(result.turns.length).toBeLessThanOrEqual(8);
    expect(utf8ByteLength(JSON.stringify(result))).toBeLessThan(36_000);
    expect(result.turns.every(turn => !("images" in turn))).toBeTrue();
    expect(side.turns[11].answer).toHaveLength(9_000);
  });
});
