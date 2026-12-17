import type { AgentItem } from "../../../lib/agents/types";
import {
  OfficialTranscriptExperience,
  shortAssistantUpdatesAsThinking,
  type ExperienceProps,
  type OfficialTranscriptConfig,
} from "./OfficialShared";

const ANTIGRAVITY_ASSISTANT_THINKING_LIMIT = 300;
const ANTIGRAVITY_MILESTONE_MIN_CHARS = 450;
const ANTIGRAVITY_MILESTONE_MAX_CHARS = 2_400;
const ANTIGRAVITY_BOILERPLATE_LEAD =
  /^I['’]m thinking through how to approach this\.?(?:\s*\r?\n)+\s*/i;

type AssistantItem = Extract<AgentItem, { kind: "assistant" }>;
type ThinkingItem = Extract<AgentItem, { kind: "thinking" }>;

const promotedThinkingCache = new WeakMap<ThinkingItem, AssistantItem>();

function countCodePointsUpTo(text: string, limit: number): number {
  let count = 0;
  for (const _character of text) {
    count += 1;
    if (count > limit) return count;
  }
  return count;
}

function cleanAntigravityMilestoneText(text: string): string {
  return text.trim().replace(ANTIGRAVITY_BOILERPLATE_LEAD, "").trim();
}

function thinkingAsAssistant(item: ThinkingItem, cleanedText: string): AssistantItem {
  const cached = promotedThinkingCache.get(item);
  if (cached && cached.text === cleanedText) return cached;
  const assistant: AssistantItem = {
    ...item,
    kind: "assistant",
    text: cleanedText,
    streaming: false,
  };
  promotedThinkingCache.set(item, assistant);
  return assistant;
}

/**
 * Project Antigravity's ACP transcript into highlighted milestones and folded
 * thinking traces.
 *
 * Antigravity streams almost all mid-turn narration as `agent_thought_chunk`:
 * brief single-paragraph step updates (<= 450 chars) and deep internal reasoning
 * walls (> 2400 chars) stay inside Thinking, while settled mid-turn milestones
 * followed by further tool work stay pinned as highlighted interim updates.
 * Direct assistant commentary follows Codex's 300-character threshold.
 */
export function antigravityTranscriptItems(
  items: AgentItem[],
  working: boolean,
): AgentItem[] {
  const originalThinkingIds = new Set<string>();
  for (const item of items) {
    if (item.kind === "thinking") originalThinkingIds.add(item.id);
  }
  const base = shortAssistantUpdatesAsThinking(
    items,
    working,
    ANTIGRAVITY_ASSISTANT_THINKING_LIMIT,
  );
  const promoted = [...base];
  let turnStart = 0;

  const promoteTurn = (start: number, end: number) => {
    let lastToolIndex = -1;
    for (let index = end - 1; index >= start; index -= 1) {
      if (base[index].kind === "tool") {
        lastToolIndex = index;
        break;
      }
    }
    if (lastToolIndex <= start) return;

    for (let index = start; index < lastToolIndex; index += 1) {
      const item = base[index];
      if (
        item.kind !== "thinking" ||
        item.streaming ||
        !originalThinkingIds.has(item.id)
      ) {
        continue;
      }
      const cleaned = cleanAntigravityMilestoneText(item.text);
      if (!cleaned) continue;
      const length = countCodePointsUpTo(cleaned, ANTIGRAVITY_MILESTONE_MAX_CHARS);
      if (
        length > ANTIGRAVITY_MILESTONE_MIN_CHARS &&
        length <= ANTIGRAVITY_MILESTONE_MAX_CHARS
      ) {
        promoted[index] = thinkingAsAssistant(item, cleaned);
      }
    }
  };

  for (let index = 1; index < base.length; index += 1) {
    if (base[index].kind !== "user") continue;
    promoteTurn(turnStart, index);
    turnStart = index;
  }
  promoteTurn(turnStart, base.length);
  return promoted;
}

const ANTIGRAVITY_CONFIG: OfficialTranscriptConfig = {
  variant: "antigravity",
  transformItems: antigravityTranscriptItems,
  excludeContinuedFromAnswer: true,
  answerShowStreaming: true,
  errorStopsStillWorking: true,
};

/**
 * Antigravity CLI transcript experience.
 *
 * Groups reasoning traces and tool calls into collapsible activity clusters
 * while pinning substantive mid-turn milestones and framing final answers cleanly.
 */
export function AntigravityExperience(props: ExperienceProps) {
  return <OfficialTranscriptExperience props={props} config={ANTIGRAVITY_CONFIG} />;
}
