import type { AgentImageAttachment } from "./agents/types";

type Conversation = { agent: string; sessionId: string | null; draftThreadId?: string };

export type ScheduleDestination =
  | ({ kind: "agent" } & Conversation)
  | { kind: "cli"; agent: string }
  | { kind: "shell" };

export function scheduleDestination(
  session: (Conversation & { items?: readonly { kind: string }[] }) | null,
  rawAgent?: string | null,
): ScheduleDestination {
  if (!session) return rawAgent ? { kind: "cli", agent: rawAgent } : { kind: "shell" };
  const { agent, sessionId, draftThreadId } = session;
  // Once a turn exists, the provider id is durable and sufficient on its own.
  if (draftThreadId && !session.items?.some(item => item.kind === "user")) {
    return { kind: "agent", agent, sessionId, draftThreadId };
  }
  return { kind: "agent", agent, sessionId };
}

function matchesConversation(target: Conversation, session: Conversation | null) {
  if (!session || session.agent !== target.agent) return false;
  if (target.sessionId !== null && session.sessionId === target.sessionId) return true;
  if (target.draftThreadId) return target.draftThreadId === session.draftThreadId;
  // Older schedules made before the handshake only recorded the provider.
  return target.sessionId === null;
}

/** A working agent that can be selected as a completion trigger. */
export interface AgentTarget {
  termId: string;
  label: string;
  detail: string;
}

interface CompletionTarget {
  targetTermId: string;
  targetLabel: string;
}

/** Keep the original single-agent format. For groups, only unfinished targets remain. */
export type ScheduledSend = (CompletionTarget | { targets: CompletionTarget[] }) & {
  destination?: ScheduleDestination;
  /** Remote schedules own their content. Desktop triggers still use the live draft. */
  payload?: { text: string; images: AgentImageAttachment[] };
  /** All targets finished; delivery may still be waiting for the source to restore. */
  triggered?: boolean;
};

export function completionTargets(send: ScheduledSend): CompletionTarget[] {
  return "targets" in send ? send.targets : [send];
}

export function completionLabel(send: ScheduledSend): string {
  const targets = completionTargets(send);
  return targets.length === 1 ? targets[0].targetLabel : `${targets.length} agents`;
}

export function completionTooltip(send: ScheduledSend): string {
  return completionTargets(send).map(target => target.targetLabel).join("\n");
}

export type RepeatCount = number | "unlimited";

export function validRepeatCount(count: RepeatCount): boolean {
  return count === "unlimited" || (Number.isSafeInteger(count) && count > 0);
}

export function repeatLabel(count: RepeatCount): string {
  return count === "unlimited" ? "Until canceled" : `${count} left`;
}

export const REPEAT_MINUTES = [5, 15, 30, 60, 120, 240, 1440] as const;

/** One independent message, or a legacy live draft, to submit at a local time. */
export interface TimedSend {
  at: number;
  id?: string;
  text?: string;
  images?: AgentImageAttachment[];
  destination?: ScheduleDestination;
  source?: "terminal" | "custom";
  /** A series belongs to a provider conversation, never its underlying shell. */
  repeat?: { minutes: number; remaining: RepeatCount; agent: string; sessionId: string };
}

export function validRepeat(send: TimedSend): boolean {
  const repeat = send.repeat;
  return repeat === undefined || Boolean(repeat && typeof send.text === "string" && send.text.trim() &&
    typeof repeat.agent === "string" && repeat.agent && typeof repeat.sessionId === "string" && repeat.sessionId &&
    Number.isInteger(repeat.minutes) && repeat.minutes >= 5 && repeat.minutes <= 1440 &&
    validRepeatCount(repeat.remaining));
}

export function matchesRepeatDestination(
  send: TimedSend,
  session: Conversation | null,
) {
  const { repeat, destination } = send;
  if (!repeat) return true;
  if (!validRepeat(send)) return false;
  // A series may use the local identity only for its original recipient.
  const target = destination?.kind === "agent" && destination.agent === repeat.agent &&
    destination.sessionId === repeat.sessionId ? destination : repeat;
  return matchesConversation(target, session);
}

/** An agent prompt must never fall through to the terminal underneath it. */
export function matchesScheduleDestination(
  send: ScheduledSend | TimedSend,
  session: Conversation | null,
  rawAgent?: string | null,
): boolean {
  if ("repeat" in send && send.repeat) return matchesRepeatDestination(send, session);
  const target = send.destination;
  if (target === undefined) {
    // A legacy terminal draft can still be sent to its shell. Standalone
    // messages with no surviving recipient cannot safely become shell commands.
    return !session && !rawAgent && ("at" in send
      ? send.text === undefined && !send.images?.length
      : !send.payload);
  }
  if (target?.kind === "shell") return !session && !rawAgent;
  if (target?.kind === "cli") return !session && !!rawAgent && rawAgent === target.agent;
  return target?.kind === "agent" && matchesConversation(target, session);
}

/**
 * The schedule belongs to a conversation the pane no longer shows, so it
 * waits for that conversation instead of sending soon. Without a known agent
 * state the answer is no: the recipient may still come back on restore.
 */
export function schedulePaused(
  send: ScheduledSend | TimedSend,
  agent: Conversation | null | undefined,
): boolean {
  return !!agent && !matchesScheduleDestination(send, agent);
}

/** The first timed message that can still go to the pane's current recipient. */
export function nextDeliverableAt(
  messages: readonly TimedSend[] | undefined,
  agent: Conversation | null | undefined,
): number | null {
  return messages?.find(send => !schedulePaused(send, agent))?.at ?? null;
}

/** Only a real completion can arm new messages, even when another draft retries. */
export function triggerScheduledSends(sends: Map<string, ScheduledSend>, targetTermId: string) {
  let next = sends;
  for (const [term, send] of sends) {
    if (send.triggered) continue;
    const targets = completionTargets(send);
    const remaining = targets.filter(target => target.targetTermId !== targetTermId);
    if (remaining.length === targets.length) continue;
    if (next === sends) next = new Map(sends);
    next.set(term, remaining.length ? { ...send, targets: remaining } : { ...send, triggered: true });
  }
  return next;
}

/**
 * `true` sent, `false` retry later, `"paused"` wait for the original recipient,
 * `"discard"` nothing left to send, so the entry leaves the schedule.
 */
export type DeliveryResult = boolean | "paused" | "discard";

export function deliverTriggeredSends(
  sends: ReadonlyMap<string, ScheduledSend>,
  locked: boolean,
  deliver: (termId: string, send: ScheduledSend) => DeliveryResult,
  delivered: (termId: string) => void,
): boolean {
  if (locked) return false;
  let retry = false;
  for (const [termId, send] of sends) {
    if (!send.triggered) continue;
    const result = deliver(termId, send);
    if (result === true || result === "discard") delivered(termId);
    // A different conversation can only become eligible on a session change.
    else if (result !== "paused") retry = true;
  }
  return retry;
}

export type SubmitDelivery = "default" | "alternate";

/** Deliver in time order, retaining failures and blocking later sends to that terminal. */
export function deliverDueMessageQueues(
  queues: ReadonlyMap<string, TimedSend[]>,
  now: number,
  deliver: (termId: string, send: TimedSend) => DeliveryResult,
): Map<string, TimedSend[]> {
  const remaining = new Map(queues);
  for (const [termId, messages] of queues) {
    const ordered = [...messages].sort((a, b) => a.at - b.at);
    const pending: TimedSend[] = [];
    let changed = false;
    let blocked = false;
    for (const send of ordered) {
      const result = !blocked && send.at <= now ? deliver(termId, send) : false;
      if (result === "discard") {
        // A live-draft message whose draft is empty when it comes due has
        // nothing to send. Keeping it would block this terminal forever.
        changed = true;
        continue;
      }
      if (result !== true) {
        // A repeat tied to another conversation cannot block the current one.
        if (result !== "paused") blocked = true;
        pending.push(send);
        continue;
      }
      changed = true;
      if (send.repeat && validRepeat(send) && send.repeat.remaining !== 1) {
        // Skip missed intervals after sleep. Never send a burst to catch up.
        pending.push({
          ...send,
          at: now + send.repeat.minutes * 60_000,
          repeat: { ...send.repeat, remaining: send.repeat.remaining === "unlimited" ? "unlimited" : send.repeat.remaining - 1 },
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
