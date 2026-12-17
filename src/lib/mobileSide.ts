import type { AgentSideConversation } from "./agents/types";

/** A side chat message the phone sent that the desktop has not reported yet. */
export interface MobilePendingSide {
  /** Side conversation open when the message was sent, if any. */
  conversationId: string | null;
  /**
   * Newest turn that conversation reported at send time. The phone only sees
   * a window of recent turns, so a count cannot tell when a new one arrives.
   */
  lastTurnId: string | null;
  question: string;
  expiresAt: number;
}

export interface MobileSideView {
  conversation: AgentSideConversation | null;
  /** True while the optimistic turn is still shown. */
  pending: boolean;
}

/**
 * What the phone shows for the desktop's side chat. A message sent from the
 * phone appears right away as an answering turn and is replaced by the
 * desktop's own copy once the next workspace update includes it. A side chat
 * the phone just closed stays hidden until the desktop confirms the close.
 */
export function mobileSideView(
  conversation: AgentSideConversation | null,
  pending: MobilePendingSide | null,
  closedId: string | null,
  now: number,
): MobileSideView {
  const visible = conversation && conversation.id !== closedId ? conversation : null;
  const active = pending && pending.expiresAt > now ? pending : null;
  const reported = !!active && !!visible &&
    (visible.id !== active.conversationId || (visible.turns.at(-1)?.id ?? null) !== active.lastTurnId);
  if (!active || reported) return { conversation: visible, pending: false };
  const base = visible ?? { id: "mobile-pending-side", command: "/side" as const, turns: [] };
  return {
    conversation: {
      ...base,
      turns: [...base.turns, {
        id: "mobile-pending-side-turn",
        conversationId: base.id,
        command: base.command,
        question: active.question,
        answer: "",
        status: "asking",
      }],
    },
    pending: true,
  };
}
