import { describe, expect, test } from "bun:test";
import { mobileSideView, type MobilePendingSide } from "./mobileSide";
import type { AgentSideConversation } from "./agents/types";

const open: AgentSideConversation = {
  id: "side-1",
  command: "/side",
  turns: [{ id: "t1", conversationId: "side-1", command: "/side", question: "First?", answer: "Yes", status: "answered" }],
};
const pending = (over: Partial<MobilePendingSide> = {}): MobilePendingSide =>
  ({ conversationId: "side-1", lastTurnId: "t1", question: "Second?", expiresAt: 1_000, ...over });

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

  test("notices a new turn once the side chat outgrows the phone's window", () => {
    const turn = (id: string) => ({ ...open.turns[0], id });
    const window = { ...open, turns: ["t2", "t3", "t4", "t5", "t6", "t7", "t8", "t9"].map(turn) };
    expect(mobileSideView(window, pending({ lastTurnId: "t9" }), null, 0).pending).toBeTrue();
    const shifted = { ...open, turns: ["t3", "t4", "t5", "t6", "t7", "t8", "t9", "t10"].map(turn) };
    expect(mobileSideView(shifted, pending({ lastTurnId: "t9" }), null, 0)).toEqual({ conversation: shifted, pending: false });
  });

  test("opens a side chat on the phone before the desktop creates one", () => {
    const view = mobileSideView(null, pending({ conversationId: null, lastTurnId: null }), null, 0);
    expect(view.conversation?.command).toBe("/side");
    expect(view.conversation?.turns).toHaveLength(1);
    const created = { ...open, id: "side-2" };
    expect(mobileSideView(created, pending({ conversationId: null, lastTurnId: null }), null, 0).pending).toBeFalse();
  });

  test("drops an expired optimistic turn and hides a side chat the phone closed", () => {
    expect(mobileSideView(open, pending(), null, 1_000)).toEqual({ conversation: open, pending: false });
    expect(mobileSideView(open, null, "side-1", 0).conversation).toBeNull();
    expect(mobileSideView({ ...open, id: "side-2" }, null, "side-1", 0).conversation?.id).toBe("side-2");
  });
});
