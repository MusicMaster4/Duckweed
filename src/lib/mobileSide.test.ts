import { describe, expect, test } from "bun:test";
import { mobileSideView, type MobilePendingSide } from "./mobileSide";
import type { AgentSideConversation } from "./agents/types";

const open: AgentSideConversation = {
  id: "side-1",
  command: "/side",
  turns: [{ id: "t1", conversationId: "side-1", command: "/side", question: "First?", answer: "Yes", status: "answered" }],
};
const pending = (over: Partial<MobilePendingSide> = {}): MobilePendingSide =>
  ({ conversationId: "side-1", baseline: 1, question: "Second?", expiresAt: 1_000, ...over });

describe("mobile side chat view", () => {
  test("shows the desktop side chat as is", () => {
    expect(mobileSideView(open, null, null, 0)).toEqual({ conversation: open, pending: false });
    expect(mobileSideView(null, null, null, 0)).toEqual({ conversation: null, pending: false });
  });

  test("adds a phone message as an answering turn until the desktop reports it", () => {
    const view = mobileSideView(open, pending(), null, 0);
    expect(view.pending).toBeTrue();
    expect(view.conversation?.turns.map(turn => [turn.question, turn.status])).toEqual([
      ["First?", "answered"],
      ["Second?", "asking"],
    ]);
    const reported = { ...open, turns: [...open.turns, { ...open.turns[0], id: "t2", question: "Second?", answer: "", status: "asking" as const }] };
    expect(mobileSideView(reported, pending(), null, 0)).toEqual({ conversation: reported, pending: false });
  });

  test("opens a side chat on the phone before the desktop creates one", () => {
    const view = mobileSideView(null, pending({ conversationId: null, baseline: 0 }), null, 0);
    expect(view.conversation?.command).toBe("/side");
    expect(view.conversation?.turns).toHaveLength(1);
    const created = { ...open, id: "side-2" };
    expect(mobileSideView(created, pending({ conversationId: null, baseline: 0 }), null, 0).pending).toBeFalse();
  });

  test("drops an expired optimistic turn and hides a side chat the phone closed", () => {
    expect(mobileSideView(open, pending(), null, 1_000)).toEqual({ conversation: open, pending: false });
    expect(mobileSideView(open, null, "side-1", 0).conversation).toBeNull();
    expect(mobileSideView({ ...open, id: "side-2" }, null, "side-1", 0).conversation?.id).toBe("side-2");
  });
});
