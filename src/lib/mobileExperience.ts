import { agentModes } from "./agentModelMenu";
import { MAX_PROMPT_IMAGES } from "./agentComposer";
import type { AgentImageAttachment, AgentItem, AgentSessionState, AgentSideConversation } from "./agents/types";
import { truncateUtf8, utf8ByteLength } from "./mobileWorkspace";

export type MobileAgentExperience = Pick<AgentSessionState,
  "termId" | "agent" | "program" | "label" | "mark" | "accent" | "status" | "workStartedAt" |
  "lastWorkedForMs" | "cwd" | "model" | "effort" | "nextModel" | "nextEffort" |
  "sessionId" | "goal" | "usage" | "started" | "loadingHistory" | "error" | "serviceTier"
> & {
  modes?: Omit<ReturnType<typeof agentModes>, "previous">;
  items: AgentItem[];
  focused: boolean;
  /** The open `/side` chat, so the phone can read and continue it. */
  sideConversation?: AgentSideConversation | null;
  /** Start of each prompt still waiting for the current turn, for the open thread only. */
  queued?: string[];
  conversationEpoch: string;
  totalItems?: number;
  startIndex?: number;
};

/**
 * Image data URLs are too large for the phone snapshot. Keep each image's
 * identity so the phone can show the copy it sent, or a placeholder.
 */
function imageMetadata(images: AgentImageAttachment[] | undefined): AgentImageAttachment[] {
  return (images ?? []).slice(0, MAX_PROMPT_IMAGES).map(image => ({
    id: image.id,
    name: truncateUtf8(image.name, 120),
    mimeType: image.mimeType,
    dataUrl: "",
    size: image.size,
  }));
}

function compactItem(item: AgentItem, depth = 0, textBudget = 24_000, compactMedia = false): AgentItem {
  if (item.kind === "user") return { ...item, text: truncateUtf8(item.text, Math.min(16_000, textBudget), "always"), images: imageMetadata(item.images) };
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

const QUEUED_PROMPTS = 20;
const QUEUED_TEXT_BYTES = 240;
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

const compactItemCache = new WeakMap<
  AgentItem,
  Map<string, { item: AgentItem; bytes: number }>
>();

function measuredCompactItem(
  item: AgentItem,
  textBudget: number,
  compactMedia: boolean,
): { item: AgentItem; bytes: number } {
  const key = `${textBudget}:${compactMedia ? 1 : 0}`;
  let byKey = compactItemCache.get(item);
  const cached = byKey?.get(key);
  if (cached) return cached;
  const compact = compactItem(item, 0, textBudget, compactMedia);
  const measured = { item: compact, bytes: utf8ByteLength(JSON.stringify(compact)) + 1 };
  if (!byKey) {
    byKey = new Map();
    compactItemCache.set(item, byKey);
  }
  byKey.set(key, measured);
  return measured;
}

const experienceCache = new WeakMap<AgentSessionState, Map<string, MobileAgentExperience>>();

/** Budget entire encoded items, preserving IDs and provider-specific structure. */
export function mobileAgentExperience(
  session: AgentSessionState,
  focused = false,
  budgetOverride?: number,
): MobileAgentExperience {
  const totalBudget = budgetOverride ?? (focused ? 125_000 : 10_000);
  const cacheKey = `${focused ? 1 : 0}:${totalBudget}`;
  const cachedByKey = experienceCache.get(session);
  const cached = cachedByKey?.get(cacheKey);
  if (cached) {
    // Return a shallow copy so `fitMobileWorkspaceSnapshot` can trim `items`
    // in place without mutating the cached projection.
    return { ...cached, items: cached.items.slice() };
  }

  const { termId, agent, program, label, mark, accent, status, workStartedAt, lastWorkedForMs, cwd,
    model, effort, nextModel, nextEffort, sessionId, goal, usage, started, loadingHistory, error, serviceTier } = session;
  const totalItems = session.items.length;
  const { fast, persistent, fastDisabled, persistentDisabled } = agentModes(session);
  const result: MobileAgentExperience = {
    termId, agent, program, label, mark, accent, status, workStartedAt,
    lastWorkedForMs, cwd, model, effort, nextModel, nextEffort, sessionId, goal, usage, started,
    loadingHistory, error, serviceTier, items: [], focused,
    ...(fast !== null || persistent !== null ? { modes: { fast, persistent, fastDisabled, persistentDisabled } } : {}),
    // Only the conversation open on the phone shows the side chat.
    ...(focused && session.sideConversation
      ? { sideConversation: mobileSideConversation(session.sideConversation) }
      : {}),
    ...(focused ? {
      queued: session.pending.slice(-QUEUED_PROMPTS).map(prompt => truncateUtf8(prompt.text, QUEUED_TEXT_BYTES, "always")),
    } : {}),
    conversationEpoch: session.items[0]?.id ?? "empty",
    totalItems,
    startIndex: totalItems,
  };
  let remaining = totalBudget - utf8ByteLength(JSON.stringify(result));
  const windowLimit = focused ? 600 : 24;
  const windowStart = Math.max(0, totalItems - windowLimit);
  let earliestIndex = totalItems;

  for (let index = totalItems - 1; index >= windowStart; index -= 1) {
    const item = session.items[index];
    let textBudget = focused ? 24_000 : 6_000;
    const olderTool = item.kind === "tool" && result.items.length >= 12;
    let { item: compact, bytes } = measuredCompactItem(item, textBudget, olderTool);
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
  let plan: AgentItem | undefined;
  for (let index = totalItems - 1; index >= 0; index -= 1) {
    if (session.items[index].kind === "plan") {
      plan = session.items[index];
      break;
    }
  }
  if (plan && !result.items.some(item => item.id === plan.id)) {
    const { item: compact, bytes } = measuredCompactItem(plan, 24_000, false);
    if (bytes - 1 < remaining) result.items.unshift(compact);
  }

  let map = cachedByKey;
  if (!map) {
    map = new Map();
    experienceCache.set(session, map);
  }
  map.set(cacheKey, result);
  return { ...result, items: result.items.slice() };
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
