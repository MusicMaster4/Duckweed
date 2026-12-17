import {
  continuedAssistantIds,
  OfficialTranscriptExperience,
  type ExperienceProps,
  type OfficialTranscriptConfig,
} from "./OfficialShared";

/** Claude's text blocks are user-visible progress, even when they are brief. */
function interimAssistantIds(items: ExperienceProps["items"], working: boolean): Set<string> {
  const ids = continuedAssistantIds(items);
  let turnStart = 0;
  const markTurn = (end: number, active: boolean) => {
    const assistants = items.slice(turnStart, end).filter((item) => item.kind === "assistant");
    for (const item of assistants.slice(0, active ? undefined : -1)) ids.add(item.id);
  };
  for (let index = 0; index < items.length; index += 1) {
    if (items[index].kind !== "user") continue;
    markTurn(index, false);
    turnStart = index;
  }
  markTurn(items.length, working);
  return ids;
}

function compactUpdate(text: string): boolean {
  let length = 0;
  for (const _character of text) {
    if (++length > 110) return false;
  }
  return true;
}

const CLAUDE_CONFIG: OfficialTranscriptConfig = {
  variant: "claude",
  continuedIds: (items, status) =>
    interimAssistantIds(items, status === "working" || status === "waiting"),
  excludeContinuedFromAnswer: true,
  compactAssistantUpdate: compactUpdate,
};

export function ClaudeExperience(props: ExperienceProps) {
  return <OfficialTranscriptExperience props={props} config={CLAUDE_CONFIG} />;
}
