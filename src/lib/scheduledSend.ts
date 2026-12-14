/** A working agent that can be selected as a completion trigger. */
export interface AgentTarget {
  termId: string;
  label: string;
  detail: string;
}

/** One pending message waiting for another terminal to finish its turn. */
export interface ScheduledSend {
  targetTermId: string;
  targetLabel: string;
  /** The target finished; delivery may still be waiting for the source to restore. */
  triggered?: boolean;
}

export const REPEAT_MINUTES = [5, 15, 30, 60, 120, 240, 1440] as const;

/** One independent message, or a legacy live draft, to submit at a local time. */
export interface TimedSend {
  at: number;
  id?: string;
  text?: string;
  images?: import("./agents/types").AgentImageAttachment[];
  source?: "terminal" | "custom";
  /** A finite series belongs to a provider conversation, never its underlying shell. */
  repeat?: { minutes: number; remaining: number; agent: string; sessionId: string };
}

export function validRepeat(send: TimedSend): boolean {
  const repeat = send.repeat;
  return repeat === undefined || Boolean(repeat && typeof send.text === "string" && send.text.trim() &&
    typeof repeat.agent === "string" && repeat.agent && typeof repeat.sessionId === "string" && repeat.sessionId &&
    Number.isInteger(repeat.minutes) && repeat.minutes >= 5 && repeat.minutes <= 1440 &&
    Number.isInteger(repeat.remaining) && repeat.remaining >= 1 && repeat.remaining <= 24);
}

export function matchesRepeatDestination(
  send: TimedSend,
  session: { agent: string; sessionId: string | null } | null,
) {
  return !send.repeat || (validRepeat(send) && session?.agent === send.repeat.agent &&
    session.sessionId === send.repeat.sessionId);
}

export type SubmitDelivery = "default" | "alternate";

/** Keep overdue entries until their restored destination accepts the draft. */
export function deliverDueSends(
  sends: ReadonlyMap<string, TimedSend>,
  now: number,
  deliver: (termId: string) => boolean,
): Map<string, TimedSend> {
  const remaining = new Map(sends);
  for (const [termId, send] of sends) {
    if (send.at <= now && deliver(termId)) remaining.delete(termId);
  }
  return remaining;
}

/** Deliver in time order, retaining failures and blocking later sends to that terminal. */
export function deliverDueMessageQueues(
  queues: ReadonlyMap<string, TimedSend[]>,
  now: number,
  deliver: (termId: string, send: TimedSend) => boolean | "paused",
): Map<string, TimedSend[]> {
  const remaining = new Map(queues);
  for (const [termId, messages] of queues) {
    const ordered = [...messages].sort((a, b) => a.at - b.at);
    const pending: TimedSend[] = [];
    let changed = false;
    let blocked = false;
    for (const send of ordered) {
      const result = !blocked && send.at <= now ? deliver(termId, send) : false;
      if (result !== true) {
        // A repeat tied to another conversation cannot block the current one.
        if (result !== "paused") blocked = true;
        pending.push(send);
        continue;
      }
      changed = true;
      if (send.repeat && validRepeat(send) && send.repeat.remaining > 1) {
        // Skip missed intervals after sleep. Never send a burst to catch up.
        pending.push({
          ...send,
          at: now + send.repeat.minutes * 60_000,
          repeat: { ...send.repeat, remaining: send.repeat.remaining - 1 },
        });
      }
    }
    if (!changed) continue;
    pending.sort((a, b) => a.at - b.at);
    if (pending.length) remaining.set(termId, pending);
    else remaining.delete(termId);
  }
  return remaining;
}
