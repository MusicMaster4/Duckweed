import type { AgentItem, AgentSessionState, AgentSideConversation } from "./agents/types";
import { truncateUtf8, utf8ByteLength } from "./mobileWorkspace";

export type MobileAgentExperience = Pick<AgentSessionState,
  "termId" | "agent" | "program" | "label" | "mark" | "accent" | "status" | "workStartedAt" |
  "lastWorkedForMs" | "cwd" | "model" | "effort" | "nextModel" | "nextEffort" |
  "sessionId" | "goal" | "usage" | "started" | "loadingHistory" | "error" | "serviceTier"
> & {
  items: AgentItem[];
  focused: boolean;
  /** The open `/side` chat, so the phone can read and continue it. */
  sideConversation?: AgentSideConversation | null;
  conversationEpoch: string;
  totalItems?: number;
  startIndex?: number;
};

function compactItem(item: AgentItem, depth = 0, textBudget = 24_000, compactMedia = false): AgentItem {
  if (item.kind === "user") return { ...item, text: truncateUtf8(item.text, Math.min(16_000, textBudget)), images: [] };
  if (item.kind === "assistant" || item.kind === "thinking") return { ...item, text: truncateUtf8(item.text, textBudget) };
  if (item.kind !== "tool") return { ...item };
  const outputBudget = compactMedia ? Math.min(512, textBudget) : Math.min(4_000, textBudget);
  const diffBudget = compactMedia ? Math.min(512, textBudget) : Math.min(4_000, textBudget);
  const beforeAfterBudget = compactMedia ? 0 : Math.min(2_000, textBudget);
  return {
    ...item,
    title: truncateUtf8(item.title, 512),
    output: truncateUtf8(item.output, outputBudget),
    command: item.command ? truncateUtf8(item.command, Math.min(compactMedia ? 512 : 4_000, textBudget)) : null,
    changes: item.changes.slice(compactMedia ? -2 : -4).map(change => ({
      ...change,
      before: change.before === null ? null : beforeAfterBudget > 0 ? truncateUtf8(change.before, beforeAfterBudget) : null,
      after: change.after === null ? null : beforeAfterBudget > 0 ? truncateUtf8(change.after, beforeAfterBudget) : null,
      diff: change.diff === null ? null : truncateUtf8(change.diff, diffBudget),
    })),
    ...(item.subagentMessage ? { subagentMessage: {
      ...item.subagentMessage, text: truncateUtf8(item.subagentMessage.text, outputBudget),
    } } : {}),
    subagent: item.subagent ? { ...item.subagent,
      ...(item.subagent.prompt ? { prompt: truncateUtf8(item.subagent.prompt, outputBudget) } : {}),
      ...(item.subagent.result ? { result: truncateUtf8(item.subagent.result, outputBudget) } : {}),
      items: depth === 0 && !compactMedia ? item.subagent.items?.slice(-8).map(child => compactItem(child, 1, Math.min(textBudget, 1_000), true)) : [],
    } : undefined,
  };
}

const SIDE_TURNS = 8;
const SIDE_BUDGET_BYTES = 32_000;

/**
 * Keep the newest side chat turns readable on the phone, within a fixed
 * budget so a long side chat never crowds out the main transcript. Images
 * stay on the desktop because their data URLs are large.
 */
export function mobileSideConversation(
  conversation: AgentSideConversation | null | undefined,
  budgetBytes = SIDE_BUDGET_BYTES,
): AgentSideConversation | null {
  if (!conversation) return null;
  const turns: AgentSideConversation["turns"] = [];
  let remaining = budgetBytes;
  for (const turn of conversation.turns.slice(-SIDE_TURNS).reverse()) {
    if (remaining <= 0) break;
    const question = truncateUtf8(turn.question, Math.min(4_000, remaining));
    remaining -= utf8ByteLength(question);
    const answer = truncateUtf8(turn.answer, Math.max(0, Math.min(16_000, remaining)));
    remaining -= utf8ByteLength(answer);
    turns.unshift({
      id: turn.id,
      conversationId: turn.conversationId,
      command: turn.command,
      question,
      answer,
      status: turn.status,
    });
  }
  return { id: conversation.id, command: conversation.command, turns };
}

/** Budget entire encoded items, preserving IDs and provider-specific structure. */
export function mobileAgentExperience(
  session: AgentSessionState,
  focused = false,
  budgetOverride?: number,
): MobileAgentExperience {
  const { termId, agent, program, label, mark, accent, status, workStartedAt, lastWorkedForMs, cwd,
    model, effort, nextModel, nextEffort, sessionId, goal, usage, started, loadingHistory, error, serviceTier } = session;
  const totalItems = session.items.length;
  const result: MobileAgentExperience = {
    termId, agent, program, label, mark, accent, status, workStartedAt,
    lastWorkedForMs, cwd, model, effort, nextModel, nextEffort, sessionId, goal, usage, started,
    loadingHistory, error, serviceTier, items: [], focused,
    // Only the conversation open on the phone shows the side chat.
    ...(focused && session.sideConversation
      ? { sideConversation: mobileSideConversation(session.sideConversation) }
      : {}),
    conversationEpoch: session.items[0]?.id ?? "empty",
    totalItems,
    startIndex: totalItems,
  };
  const totalBudget = budgetOverride ?? (focused ? 125_000 : 10_000);
  let remaining = totalBudget - utf8ByteLength(JSON.stringify(result));
  const windowLimit = focused ? 600 : 24;
  const windowStart = Math.max(0, totalItems - windowLimit);
  let earliestIndex = totalItems;

  for (let index = totalItems - 1; index >= windowStart; index -= 1) {
    const item = session.items[index];
    let textBudget = focused ? 24_000 : 6_000;
    const olderTool = item.kind === "tool" && result.items.length >= 12;
    let compact = compactItem(item, 0, textBudget, olderTool);
    let bytes = utf8ByteLength(JSON.stringify(compact)) + 1;
    // A large tool/subagent must not hide the newest live state or stop earlier
    // user/assistant turns from fitting inside the focused snapshot.
    if (bytes > remaining) {
      if (result.items.length === 0 || (focused && item.kind === "tool")) {
        while (bytes > remaining && textBudget > 128) {
          textBudget = Math.floor(textBudget / 2);
          compact = compactItem(item, 0, textBudget, true);
          bytes = utf8ByteLength(JSON.stringify(compact)) + 1;
        }
      } else if (focused && (item.kind === "user" || item.kind === "assistant") && remaining >= 256) {
        compact = compactItem(item, 0, Math.max(128, remaining - 160), true);
        bytes = utf8ByteLength(JSON.stringify(compact)) + 1;
      }
    }
    if (bytes > remaining) break;
    result.items.unshift(compact);
    earliestIndex = index;
    remaining -= bytes;
  }
  result.startIndex = earliestIndex;
  const plan = [...session.items].reverse().find(item => item.kind === "plan");
  if (plan && !result.items.some(item => item.id === plan.id)) {
    const compact = compactItem(plan);
    if (utf8ByteLength(JSON.stringify(compact)) < remaining) result.items.unshift(compact);
  }
  return result;
}

/** Compact all earlier items not yet in the live workspace tail for background full-history sync. */
export function mobileExperienceOlderItems(
  session: AgentSessionState,
  startIndex: number,
): AgentItem[] {
  if (startIndex <= 0) return [];
  const end = Math.min(startIndex, session.items.length);
  const older: AgentItem[] = [];
  for (let index = 0; index < end; index += 1) {
    const item = session.items[index];
    // Preserve full prose of user/assistant messages while bounding huge old tool outputs/diffs.
    older.push(compactItem(item, 0, item.kind === "tool" ? 2_000 : 16_000, item.kind === "tool"));
  }
  return older;
}
